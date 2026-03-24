import express from 'express';
import { createServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { SessionManager } from './session-manager.js';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import net from 'net';

const __dirname = dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 8080;
const API_TOKEN = process.env.API_TOKEN || '';
const WS_PORT_INTERNAL = 7920;

const sessionManager = new SessionManager();

// Auth check - validates token from query param, header, or cookie
function checkToken(token) {
  if (!API_TOKEN) return true; // No token configured = no auth
  return token === API_TOKEN;
}

function getToken(req) {
  return req.query?.token ||
    req.headers['x-api-token'] ||
    req.headers.authorization?.replace('Bearer ', '') ||
    req.cookies?.sb_token;
}

// Cookie parser (simple)
app.use((req, res, next) => {
  req.cookies = {};
  const cookieHeader = req.headers.cookie;
  if (cookieHeader) {
    cookieHeader.split(';').forEach(c => {
      const [name, ...rest] = c.trim().split('=');
      req.cookies[name] = rest.join('=');
    });
  }
  next();
});

// Auth middleware for API routes
function auth(req, res, next) {
  if (!API_TOKEN) return next();
  if (checkToken(getToken(req))) return next();
  return res.status(401).json({ error: 'Unauthorized' });
}

// Auth gate for static files - if token in query, set cookie and redirect
app.use((req, res, next) => {
  if (!API_TOKEN) return next();
  // If token in query param, set cookie and redirect — preserve other params
  if (req.query.token === API_TOKEN) {
    res.cookie('sb_token', API_TOKEN, { httpOnly: true, sameSite: 'strict', maxAge: 86400000 });
    const url = new URL(req.originalUrl, `http://${req.headers.host}`);
    url.searchParams.delete('token');
    const cleanUrl = url.pathname + (url.searchParams.toString() ? '?' + url.searchParams.toString() : '');
    return res.redirect(cleanUrl);
  }
  // If valid cookie, allow through
  if (req.cookies?.sb_token === API_TOKEN) return next();
  // If it's an API route, let the API auth middleware handle it
  if (req.path.startsWith('/api/') || req.path === '/health') return next();
  // Block everything else
  return res.status(401).send('<html><body style="background:#0d1117;color:#e6edf3;display:flex;align-items:center;justify-content:center;height:100vh;font-family:sans-serif"><div style="text-align:center"><h1>🔒 Unauthorized</h1><p>Access token required.</p></div></body></html>');
});

// Static files
app.use(express.static(join(__dirname, '..', 'public')));

// API routes
app.get('/api/status', auth, (req, res) => {
  res.json({ ...sessionManager.getStatus(), sessionName: process.env.SESSION_NAME || 'default' });
});

app.post('/api/start', auth, async (req, res) => {
  try {
    const { width, height } = req.body || {};
    const status = await sessionManager.start({ width, height });
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/stop', auth, async (req, res) => {
  try {
    await sessionManager.stop();
    res.json({ status: 'stopped' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get saved session by name (for backend to fetch via HTTP)
app.get('/api/session/:name', auth, async (req, res) => {
  try {
    const { name } = req.params;
    const fs = await import('fs/promises');
    const sessionDir = process.env.SESSION_DIR || '/data';
    const sessionFile = `${sessionDir}/session-${name}.json`;
    
    try {
      const data = await fs.readFile(sessionFile, 'utf-8');
      const parsed = JSON.parse(data);
      res.json({ success: true, name, data: parsed });
    } catch (err) {
      if (err.code === 'ENOENT') {
        res.status(404).json({ error: `No saved session for '${name}'` });
      } else {
        throw err;
      }
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List available sessions
app.get('/api/sessions', auth, async (req, res) => {
  try {
    const fs = await import('fs/promises');
    const path = await import('path');
    const sessionDir = process.env.SESSION_DIR || '/data';
    
    try {
      const files = await fs.readdir(sessionDir);
      const sessions = files
        .filter(f => f.startsWith('session-') && f.endsWith('.json'))
        .map(f => {
          const name = f.replace('session-', '').replace('.json', '');
          return { name, file: f };
        });
      res.json({ sessions });
    } catch {
      res.json({ sessions: [] });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/save-session', auth, async (req, res) => {
  try {
    const { name } = req.body || {};
    const data = await sessionManager.saveSession(name);
    res.json({ success: true, sessionName: data.sessionName, cookies: data.cookies.length, origins: data.origins.length, sessionFile: data.sessionFile });
  } catch (err) {
    console.error('Save session error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Delete a saved session
app.delete('/api/session/:name', auth, async (req, res) => {
  try {
    const fs = await import('fs/promises');
    const { name } = req.params;
    const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!sanitized) return res.status(400).json({ error: 'Invalid session name' });
    const sessionDir = process.env.SESSION_DIR || '/data';
    const sessionFile = `${sessionDir}/session-${sanitized}.json`;
    await fs.unlink(sessionFile);
    console.log(`Deleted session: ${sessionFile}`);
    res.json({ success: true, deleted: sanitized });
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).json({ error: 'Session not found' });
    res.status(500).json({ error: err.message });
  }
});

// Health
app.get('/health', (req, res) => res.json({ status: 'ok' }));

// HTTP + WebSocket server
const server = createServer(app);

// WebSocket proxy: client <-> websockify (VNC)
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (clientWs, req) => {
  // WebSocket auth: check token in query param or cookie
  if (API_TOKEN) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const token = url.searchParams.get('token');
    // Parse cookies from upgrade request
    const cookies = {};
    (req.headers.cookie || '').split(';').forEach(c => {
      const [name, ...rest] = c.trim().split('=');
      cookies[name] = rest.join('=');
    });
    if (token !== API_TOKEN && cookies.sb_token !== API_TOKEN) {
      console.log('WebSocket auth rejected');
      clientWs.close(4401, 'Unauthorized');
      return;
    }
  }
  console.log('noVNC client connected');

  // Connect to internal websockify
  const vncWs = new WebSocket(`ws://127.0.0.1:${WS_PORT_INTERNAL}`, ['binary'], {
    perMessageDeflate: false
  });

  vncWs.on('open', () => {
    console.log('Connected to websockify');
  });

  vncWs.on('message', (data) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(data);
    }
  });

  vncWs.on('close', () => {
    clientWs.close();
  });

  vncWs.on('error', (err) => {
    console.error('VNC WS error:', err.message);
    clientWs.close();
  });

  clientWs.on('message', (data) => {
    if (vncWs.readyState === WebSocket.OPEN) {
      vncWs.send(data);
    }
  });

  clientWs.on('close', () => {
    vncWs.close();
  });

  clientWs.on('error', (err) => {
    console.error('Client WS error:', err.message);
    vncWs.close();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Session Browser running on port ${PORT}`);
  if (API_TOKEN) console.log(`API auth enabled (token: ${API_TOKEN.slice(0, 4)}...)`);
  else console.log('⚠️ No API_TOKEN set - auth disabled');
});

// Graceful shutdown
const shutdown = async () => {
  console.log('Shutting down...');
  try { await sessionManager.stop(); } catch {}
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
