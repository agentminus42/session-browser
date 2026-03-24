import { spawn, exec } from 'child_process';
import { promisify } from 'util';
import { writeFile } from 'fs/promises';
import { chromium } from 'playwright-core';

const execAsync = promisify(exec);

const DISPLAY_NUM = 20;
const VNC_PORT = 5920;
const WS_PORT = 7920;
const SESSION_DIR = process.env.SESSION_DIR || '/data';
const SESSION_NAME = process.env.SESSION_NAME || 'default';

export class SessionManager {
  constructor() {
    this.session = null;
  }

  async start({ width = 1920, height = 1080 } = {}) {
    if (this.session) {
      throw new Error('Session already running');
    }

    const session = {
      status: 'starting',
      width,
      height,
      pids: {},
      createdAt: new Date()
    };
    this.session = session;

    try {
      // 1. Xvfb
      console.log(`Starting Xvfb on :${DISPLAY_NUM}`);
      const xvfb = spawn('Xvfb', [
        `:${DISPLAY_NUM}`,
        '-screen', '0', `${width}x${height}x24`,
        '-nolisten', 'tcp'
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      session.pids.xvfb = xvfb.pid;
      this._log(xvfb, 'Xvfb');
      await this._waitForDisplay();

      // 2. Openbox
      const openbox = spawn('openbox', [], {
        env: { ...process.env, DISPLAY: `:${DISPLAY_NUM}` },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      session.pids.openbox = openbox.pid;
      this._log(openbox, 'openbox');
      await this._sleep(500);

      // 3. x11vnc
      const x11vnc = spawn('x11vnc', [
        '-display', `:${DISPLAY_NUM}`,
        '-rfbport', `${VNC_PORT}`,
        '-listen', '0.0.0.0',
        '-forever', '-shared', '-nopw', '-noxdamage'
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      session.pids.x11vnc = x11vnc.pid;
      this._log(x11vnc, 'x11vnc');
      await this._sleep(500);

      // 4. Websockify
      const websockify = spawn('websockify', [
        '0.0.0.0:' + WS_PORT,
        'localhost:' + VNC_PORT
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      session.pids.websockify = websockify.pid;
      this._log(websockify, 'websockify');
      await this._sleep(300);

      // 5. Chrome with remote debugging
      const chromePath = await this._findChrome();
      console.log(`Launching Chrome: ${chromePath}`);
      const chrome = spawn(chromePath, [
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--start-maximized',
        '--remote-debugging-port=9222',
        '--remote-debugging-address=127.0.0.1',
        'about:blank'
      ], {
        env: { ...process.env, DISPLAY: `:${DISPLAY_NUM}` },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true
      });
      session.pids.chrome = chrome.pid;
      chrome.unref();
      this._log(chrome, 'chrome');

      session.status = 'running';
      console.log('Session started successfully');
      return this.getStatus();
    } catch (err) {
      await this.stop().catch(() => {});
      throw err;
    }
  }

  async stop() {
    if (!this.session) {
      throw new Error('No session running');
    }

    console.log('Stopping session...');
    const killOrder = ['chrome', 'websockify', 'x11vnc', 'openbox', 'xvfb'];
    for (const name of killOrder) {
      const pid = this.session.pids[name];
      if (pid) {
        try { process.kill(pid, 'SIGTERM'); } catch {}
      }
    }
    this.session = null;
    console.log('Session stopped');
  }

  getStatus() {
    if (!this.session) {
      return { running: false };
    }
    return {
      running: true,
      status: this.session.status,
      createdAt: this.session.createdAt.toISOString()
    };
  }

  async saveSession(name) {
    if (!this.session || this.session.status !== 'running') {
      throw new Error('No running session');
    }

    // Sanitize name: alphanumeric, hyphens, underscores only
    const sessionName = (name || SESSION_NAME).replace(/[^a-zA-Z0-9_-]/g, '');
    if (!sessionName) throw new Error('Invalid session name');

    console.log(`Connecting to Chrome via CDP to save session '${sessionName}'...`);
    const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');

    try {
      const contexts = browser.contexts();
      if (contexts.length === 0) {
        throw new Error('No browser contexts found');
      }

      const context = contexts[0];
      const storageState = await context.storageState();

      // Save all cookies and origins — no domain filtering
      const filtered = {
        cookies: storageState.cookies,
        origins: storageState.origins,
        savedAt: new Date().toISOString(),
        savedBy: name || 'manual'
      };

      const { mkdir } = await import('fs/promises');
      await mkdir(SESSION_DIR, { recursive: true });

      const json = JSON.stringify(filtered, null, 2);
      const sessionFile = `${SESSION_DIR}/session-${sessionName}.json`;
      await writeFile(sessionFile, json, 'utf-8');
      console.log(`Session saved to ${sessionFile} (${filtered.cookies.length} cookies, ${filtered.origins.length} origins)`);

      return { ...filtered, sessionName, sessionFile };
    } finally {
      browser.close().catch(() => {});
    }
  }

  async _findChrome() {
    // Playwright's chromium location
    try {
      const { stdout } = await execAsync('find /root/.cache/ms-playwright -name chrome -type f 2>/dev/null || find /home/*/.cache/ms-playwright -name chrome -type f 2>/dev/null');
      const paths = stdout.trim().split('\n').filter(Boolean);
      if (paths.length > 0) return paths[0];
    } catch {}

    // Fallback
    for (const p of ['/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome']) {
      try {
        await execAsync(`test -f ${p}`);
        return p;
      } catch {}
    }
    throw new Error('Chrome not found');
  }

  async _waitForDisplay(timeout = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try {
        await execAsync(`xdpyinfo -display :${DISPLAY_NUM} 2>/dev/null`);
        return;
      } catch {
        await this._sleep(100);
      }
    }
    throw new Error(`Timeout waiting for display :${DISPLAY_NUM}`);
  }

  _sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  _log(proc, name) {
    proc.stdout?.on('data', d => console.log(`[${name}] ${d.toString().trim()}`));
    proc.stderr?.on('data', d => console.error(`[${name}] ${d.toString().trim()}`));
    proc.on('exit', code => console.log(`[${name}] exited (${code})`));
    proc.on('error', err => console.error(`[${name}] error:`, err));
  }
}
