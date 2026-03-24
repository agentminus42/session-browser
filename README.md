# Session Browser

Remote browser session capture with VNC access. Runs Chrome in a virtual display and provides a web-based VNC viewer for remote control.

## Features

- 🖥️ Remote Chrome browser via VNC
- 💾 Save and restore browser sessions (cookies, localStorage)
- 🔐 Token-based authentication
- 📦 Docker-ready deployment

## Running with Docker

```bash
docker build -t session-browser .
docker run -p 8080:8080 -v /path/to/sessions:/data session-browser
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | 8080 | HTTP server port |
| `API_TOKEN` | (none) | Auth token for API and UI access |
| `SESSION_NAME` | default | Default session name |
| `SESSION_DIR` | /data | Directory for saved sessions |

## Usage

1. Open `http://localhost:8080` in your browser
2. Click **Start Browser** to launch Chrome
3. Log into your target site
4. Click **Save Session** to capture cookies/state

## API Endpoints

- `GET /api/status` - Current session status
- `POST /api/start` - Start browser session
- `POST /api/stop` - Stop session
- `GET /api/sessions` - List saved sessions
- `GET /api/session/:name` - Get specific session data
- `POST /api/save-session` - Save current session
- `DELETE /api/session/:name` - Delete saved session
