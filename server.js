const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { transformExperimentJs } = require('./lib/transform');

const PORT = 3000;
const STUDIES_DIR = path.join(__dirname, 'studies');
const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html',
  '.js':   'text/javascript',
  '.css':  'text/css',
  '.json': 'application/json',
  '.csv':  'text/csv',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.wav':  'audio/wav',
  '.mp3':  'audio/mpeg',
  '.ogg':  'audio/ogg',
  '.svg':  'image/svg+xml',
  '.ttf':  'font/ttf',
  '.woff': 'font/woff',
  '.woff2':'font/woff2',
};

function mimeFor(filePath) {
  return MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function safeSegment(str) {
  return path.basename(String(str)).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function generateParticipantId() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

function getCookie(header, name) {
  if (!header) return null;
  const entry = (header + '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='));
  return entry ? decodeURIComponent(entry.slice(name.length + 1)) : null;
}

function listStudies() {
  return fs.existsSync(STUDIES_DIR)
    ? fs.readdirSync(STUDIES_DIR).filter(n => fs.statSync(path.join(STUDIES_DIR, n)).isDirectory())
    : [];
}

function studyDataDir(studyId) {
  const d = path.join(DATA_DIR, safeSegment(studyId));
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  return d;
}

function checkpointPath(studyId, participantId) {
  return path.join(studyDataDir(studyId), `checkpoint_${safeSegment(participantId)}.json`);
}

function loadCheckpoint(studyId, participantId) {
  const p = checkpointPath(studyId, participantId);
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { return null; }
}

const server = http.createServer((req, res) => {
  const url  = new URL(req.url, `http://localhost:${PORT}`);
  const path_ = url.pathname;
  const method = req.method;

  // Participant ID via cookie — create one if missing
  let participantId = getCookie(req.headers.cookie, '_pp_pid');
  let setCookie = null;
  if (!participantId) {
    participantId = generateParticipantId();
    setCookie = `_pp_pid=${participantId}; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 365 * 5}`;
    console.log(`[${method}] ${path_} — new participant: ${participantId}`);
  } else {
    console.log(`[${method}] ${path_} — returning participant: ${participantId}`);
  }

  function send(status, type, body, extra = {}) {
    const headers = { 'Content-Type': type, ...extra };
    if (setCookie) headers['Set-Cookie'] = setCookie;
    res.writeHead(status, headers);
    typeof body === 'string' ? res.end(body) : res.end(body);
  }

  function json(status, obj) { send(status, 'application/json', JSON.stringify(obj)); }

  function collectBody(cb) {
    const chunks = [];
    req.on('data', c => { chunks.push(c); if (Buffer.concat(chunks).length > 50 * 1024 * 1024) req.socket.destroy(); });
    req.on('end', () => cb(Buffer.concat(chunks).toString('utf-8')));
  }

  // ── /api/checkpoint  POST=save  GET=load ─────────────────────
  if (path_ === '/api/checkpoint') {
    if (method === 'POST') {
      collectBody(body => {
        try {
          const { studyId, state } = JSON.parse(body);
          if (!studyId) throw new Error('missing studyId');
          const loops = Object.entries(state || {}).map(([k,v]) => `${k}:${v.completedCount}`).join(', ');
          console.log(`[POST] /api/checkpoint — pid:${participantId} state:[${loops}]`);
          fs.writeFileSync(checkpointPath(studyId, participantId),
            JSON.stringify({ studyId, participantId, state, savedAt: new Date().toISOString() }));
          json(200, { ok: true });
        } catch (e) { json(400, { ok: false, error: e.message }); }
      });
    } else {
      const studyId = url.searchParams.get('studyId');
      const pid     = url.searchParams.get('participantId') || participantId;
      const cp = studyId ? loadCheckpoint(studyId, pid) : null;
      json(200, cp || { state: null });
    }
    return;
  }

  // ── /api/data — final experiment results ─────────────────────
  if (path_ === '/api/data' && method === 'POST') {
    collectBody(body => {
      try {
        const { studyId, filename, data } = JSON.parse(body);
        if (!studyId || !filename || data == null) throw new Error('invalid payload');
        const dir = studyDataDir(studyId);
        const safe = path.basename(filename).replace(/[^a-zA-Z0-9_.\-]/g, '_');
        // Save individual session file for reference.
        // _master.csv is built trial-by-trial via /api/trial — no action needed here.
        fs.writeFileSync(path.join(dir, safe), data);
        json(200, { ok: true });
      } catch (e) { json(400, { ok: false, error: e.message }); }
    });
    return;
  }

  // ── /api/complete — mark experiment done, delete checkpoint ─────
  if (path_ === '/api/complete' && method === 'POST') {
    collectBody(body => {
      try {
        const { studyId } = JSON.parse(body);
        if (!studyId) throw new Error('missing studyId');
        const cp = checkpointPath(studyId, participantId);
        fs.writeFileSync(cp, JSON.stringify({ studyId, participantId, completed: true, completedAt: new Date().toISOString() }));
        console.log(`[POST] /api/complete — pid:${participantId} study:${studyId}`);
        json(200, { ok: true });
      } catch (e) { json(400, { ok: false, error: e.message }); }
    });
    return;
  }

  // ── /api/trial — per-trial save, appended directly to _master.csv ──────
  if (path_ === '/api/trial' && method === 'POST') {
    collectBody(body => {
      try {
        const trial = JSON.parse(body);
        const { studyId } = trial;
        if (!studyId) throw new Error('missing studyId');
        const dir = studyDataDir(studyId);
        const masterPath = path.join(dir, '_master.csv');

        function csvEscape(v) {
          const s = v == null ? '' : String(v);
          return (s.includes(',') || s.includes('"') || s.includes('\n'))
            ? '"' + s.replace(/"/g, '""') + '"' : s;
        }

        // Parse one CSV line, respecting quoted fields with embedded commas.
        function parseCsvLine(line) {
          const out = [];
          let i = 0;
          while (i <= line.length) {
            if (line[i] === '"') {
              let val = ''; i++;
              while (i < line.length) {
                if (line[i] === '"' && line[i + 1] === '"') { val += '"'; i += 2; }
                else if (line[i] === '"') { i++; break; }
                else { val += line[i++]; }
              }
              if (line[i] === ',') i++;
              out.push(val);
            } else {
              const end = line.indexOf(',', i);
              if (end === -1) { out.push(line.slice(i)); break; }
              out.push(line.slice(i, end)); i = end + 1;
            }
          }
          return out;
        }

        const newFields = Object.keys(trial).filter(k => k !== 'studyId');

        if (!fs.existsSync(masterPath)) {
          // First row: write header + row together.
          fs.writeFileSync(masterPath,
            newFields.join(',') + '\n' +
            newFields.map(k => csvEscape(trial[k])).join(',') + '\n');
        } else {
          const existing  = fs.readFileSync(masterPath, 'utf-8');
          const lines     = existing.split('\n');
          const curFields = parseCsvLine(lines[0]);
          const curSet    = new Set(curFields);
          const addedCols = newFields.filter(k => !curSet.has(k));

          if (addedCols.length === 0) {
            // Fast path: column set unchanged — just append.
            fs.appendFileSync(masterPath,
              curFields.map(k => csvEscape(trial[k])).join(',') + '\n');
          } else {
            // New columns discovered: expand header and backfill all existing rows.
            const allFields = [...curFields, ...addedCols];
            const dataLines = lines.slice(1).filter(l => l.trim() !== '');
            const rewritten = dataLines.map(line => {
              const vals   = parseCsvLine(line);
              const rowObj = Object.fromEntries(curFields.map((f, i) => [f, vals[i] ?? '']));
              return allFields.map(k => csvEscape(rowObj[k])).join(',');
            });
            rewritten.push(allFields.map(k => csvEscape(trial[k])).join(','));
            fs.writeFileSync(masterPath,
              allFields.join(',') + '\n' + rewritten.join('\n') + '\n');
          }
        }

        json(200, { ok: true });
      } catch (e) { json(400, { ok: false, error: e.message }); }
    });
    return;
  }

  if (method !== 'GET') { send(405, 'text/plain', 'Method Not Allowed'); return; }

  // ── /done — completion screen ────────────────────────────────
  if (path_ === '/done') {
    const study = url.searchParams.get('study') || '';
    send(200, 'text/html', `<!DOCTYPE html>
<html><head><title>Complete</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { background: #1a1a2e; color: #eee; font-family: sans-serif;
         height: 100vh; display: flex; align-items: center; justify-content: center; }
  .card { text-align: center; max-width: 480px; padding: 2.5em; }
  h1 { font-size: 2em; margin-bottom: 0.4em; color: #a8d8a8; }
  p  { font-size: 1.1em; line-height: 1.6; color: #ccc; margin-bottom: 1.2em; }
  a  { color: #7eb8f7; text-decoration: none; font-size: 0.95em; }
  a:hover { text-decoration: underline; }
</style>
</head><body>
<div class="card">
  <h1>Thank you!</h1>
  <p>Your responses have been saved.<br>You may now close this window.</p>
  <a href="/">Back to study list</a>
</div>
</body></html>`);
    return;
  }

  // ── / — study listing ─────────────────────────────────────────
  if (path_ === '/' || path_ === '/index.html') {
    const studies = listStudies();
    const items = studies.map(s =>
      `<li><a href="/study/${encodeURIComponent(s)}/">${s}</a></li>`).join('') || '<li>No studies yet.</li>';
    send(200, 'text/html', `<!DOCTYPE html>
<html><head><title>Studies</title>
<style>body{font-family:sans-serif;max-width:600px;margin:2em auto}li{margin:.5em 0}</style>
</head><body><h1>Available Studies</h1><ul>${items}</ul></body></html>`);
    return;
  }

  // ── /public/* — checkpoint.js and other shared assets ────────
  if (path_.startsWith('/public/')) {
    const file = path.join(PUBLIC_DIR, path_.slice('/public/'.length));
    if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file)) { send(404, 'text/plain', 'Not found'); return; }
    send(200, mimeFor(file), fs.readFileSync(file));
    return;
  }

  // ── /study/:studyId/* ─────────────────────────────────────────
  const studyMatch = path_.match(/^\/study\/([^/]+)(\/.*)?$/);
  if (studyMatch) {
    const studyId  = decodeURIComponent(studyMatch[1]);
    const rest     = studyMatch[2] || '/';
    const studyDir = path.join(STUDIES_DIR, studyId);

    if (!fs.existsSync(studyDir)) { send(404, 'text/plain', 'Study not found'); return; }

    // Serve the study's index.html with participant context injected
    if (rest === '/' || rest === '/index.html') {
      const htmlPath = path.join(studyDir, 'index.html');
      if (!fs.existsSync(htmlPath)) { send(404, 'text/plain', 'Study has no index.html'); return; }

      // Redirect participants who already completed this study
      const existing = loadCheckpoint(studyId, participantId);
      if (existing && existing.completed) {
        res.writeHead(302, { 'Location': `/done?study=${encodeURIComponent(studyId)}` });
        res.end();
        return;
      }

      let html = fs.readFileSync(htmlPath, 'utf-8');
      const checkpoint = loadCheckpoint(studyId, participantId);

      const injection = `<script>
window._pp = {
  studyId:       ${JSON.stringify(studyId)},
  participantId: ${JSON.stringify(participantId)},
  checkpoint:    ${JSON.stringify(checkpoint ? checkpoint.state : null)}
};
</script>
<script src="/public/checkpoint.js"></script>`;

      // Inject right before </head> (more reliable than after <head>)
      html = html.includes('</head>')
        ? html.replace('</head>', injection + '\n</head>')
        : injection + '\n' + html;

      send(200, 'text/html', html);
      return;
    }

    // Serve experiment JS with checkpoint instrumentation injected
    const jsMatch = rest.match(/^\/(.+\.js)$/);
    if (jsMatch) {
      const jsFile = path.join(studyDir, jsMatch[1]);
      // Path traversal guard
      if (!jsFile.startsWith(studyDir)) { send(403, 'text/plain', 'Forbidden'); return; }
      if (!fs.existsSync(jsFile)) { send(404, 'text/plain', 'Not found'); return; }

      const src = fs.readFileSync(jsFile, 'utf-8');
      const transformed = transformExperimentJs(src);
      send(200, 'text/javascript', transformed);
      return;
    }

    // All other study assets (audio, images, CSV, lib/, etc.)
    const assetPath = path.join(studyDir, rest.slice(1));
    if (!assetPath.startsWith(studyDir)) { send(403, 'text/plain', 'Forbidden'); return; }
    if (!fs.existsSync(assetPath) || fs.statSync(assetPath).isDirectory()) {
      send(404, 'text/plain', 'Not found');
      return;
    }
    // Stream large files (audio) rather than buffering them
    const stat = fs.statSync(assetPath);
    const type = mimeFor(assetPath);
    const headers = { 'Content-Type': type, 'Content-Length': stat.size };
    if (setCookie) headers['Set-Cookie'] = setCookie;
    res.writeHead(200, headers);
    fs.createReadStream(assetPath).pipe(res);
    return;
  }

  send(404, 'text/plain', 'Not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`PsychoPy server running on http://localhost:${PORT}`);
  console.log(`Studies directory: ${STUDIES_DIR}`);
  console.log(`Data directory:    ${DATA_DIR}`);
});
