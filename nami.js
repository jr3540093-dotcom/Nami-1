#!/usr/bin/env node
/*
  NAMI - chat privado con memoria, voz, imágenes, login y tope de gasto.
  Uso:   NAMI_PASS="tu-contraseña" node nami.js   (Node 18+)
  Abre:  http://localhost:8787
  Variables: NAMI_PASS (obligatoria), NAMI_DAILY_USD (tope diario, por defecto 2), PORT (por defecto 8787)
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEYFILE = path.join(__dirname, 'nami-key.txt');
const USAGEFILE = path.join(__dirname, 'nami-usage.json');
const PORT = process.env.PORT || 8787;
const UP = 'https://api.venice.ai/api/v1';
const PASS = process.env.NAMI_PASS;
if (!PASS) { console.error('Define la variable NAMI_PASS antes de iniciar.'); process.exit(1); }
const CAP = parseFloat(process.env.NAMI_DAILY_USD || '2');
const TOKENS = new Map();
const FAILS = new Map();
const WEEK = 7 * 24 * 60 * 60 * 1000;

let KEY = process.env.VENICE_API_KEY || '';
if (!KEY) { try { KEY = fs.readFileSync(KEYFILE, 'utf8').trim(); } catch (e) {} }

const HTML = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

const today = () => new Date().toISOString().slice(0, 10);
let usage = { date: today(), usd: 0 };
try { usage = JSON.parse(fs.readFileSync(USAGEFILE, 'utf8')); } catch (e) {}
function rollDay() { if (usage.date !== today()) { usage = { date: today(), usd: 0 }; saveUsage(); } }
function saveUsage() { try { fs.writeFileSync(USAGEFILE, JSON.stringify(usage), 'utf8'); } catch (e) {} }
function addCost(usd) { if (!usd || isNaN(usd)) return; rollDay(); usage.usd += usd; saveUsage(); }
function authed(req) {
  const t = req.headers['x-nami-token'];
  const exp = TOKENS.get(t);
  if (!exp) return false;
  if (exp < Date.now()) { TOKENS.delete(t); return false; }
  return true;
}

const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/api/health') return json(res, 200, { ok: true });

  if (url.pathname === '/api/login' && req.method === 'POST') {
    const ip = req.socket.remoteAddress || 'x';
    const f = FAILS.get(ip) || { n: 0, until: 0 };
    if (f.n >= 10 && Date.now() < f.until)
      return json(res, 429, { error: 'demasiados intentos, espera 10 minutos' });
    const chunks = []; for await (const c of req) chunks.push(c);
    let pass = '';
    try { pass = (JSON.parse(Buffer.concat(chunks).toString()).pass || ''); } catch (e) {}
    if (pass === PASS) {
      FAILS.delete(ip);
      const tok = crypto.randomBytes(24).toString('hex');
      TOKENS.set(tok, Date.now() + WEEK);
      return json(res, 200, { token: tok });
    }
    FAILS.set(ip, { n: f.n + 1, until: Date.now() + 10 * 60 * 1000 });
    return json(res, 401, { error: 'contraseña incorrecta' });
  }

  if (url.pathname.startsWith('/api/')) {
    if (!authed(req)) return json(res, 401, { error: 'sesión no válida' });
    rollDay();

    if (url.pathname === '/api/usage')
      return json(res, 200, { date: usage.date, usd: usage.usd, cap: CAP });

    if (url.pathname === '/api/setkey' && req.method === 'POST') {
      const chunks = []; for await (const c of req) chunks.push(c);
      let k = '';
      try { k = (JSON.parse(Buffer.concat(chunks).toString()).key || '').trim(); } catch (e) {}
      if (!k) return json(res, 400, { error: 'clave vacía' });
      KEY = k;
      try { fs.writeFileSync(KEYFILE, k, 'utf8'); } catch (e) {}
      return json(res, 200, { ok: true });
    }

    if (!KEY) return json(res, 400, { error: 'falta la API key' });
    if (usage.usd >= CAP)
      return json(res, 429, { error: 'tope diario alcanzado (' + CAP + ' USD). Vuelve mañana o súbelo.' });

    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);

    try {
      const up = await fetch(UP + url.pathname.slice(4) + url.search, {
        method: req.method,
        headers: {
          'Authorization': 'Bearer ' + KEY,
          'Content-Type': req.headers['content-type'] || 'application/json'
        },
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : body
      });

      const ct = up.headers.get('content-type') || 'application/json';

      if (ct.includes('application/json')) {
        const text = await up.text();
        try { const j = JSON.parse(text); if (j.cost && j.cost.usd) addCost(j.cost.usd); } catch (e) {}
        res.writeHead(up.status, { 'Content-Type': ct });
        return res.end(text);
      }

      if (ct.includes('text/event-stream')) {
        res.writeHead(up.status, { 'Content-Type': ct, 'Cache-Control': 'no-cache' });
        let tail = '';
        for await (const chunk of up.body) {
          res.write(chunk);
          tail += chunk.toString('utf8');
          if (tail.length > 200000) tail = tail.slice(-200000);
        }
        const m = [...tail.matchAll(/"usd"\s*:\s*([0-9.]+)/g)];
        if (m.length) addCost(parseFloat(m[m.length - 1][1]));
        return res.end();
      }

      res.writeHead(up.status, { 'Content-Type': ct });
      if (up.body) for await (const chunk of up.body) res.write(chunk);
      return res.end();
    } catch (e) { return json(res, 502, { error: 'proxy: ' + e.message }); }
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(HTML);
  }
  res.writeHead(404); res.end('no encontrado');
});

server.listen(PORT, () => {
  console.log('\n  Nami en http://localhost:' + PORT);
  console.log('  Contraseña: la que definiste en NAMI_PASS');
  console.log('  Tope diario: ' + CAP + ' USD');
  console.log(KEY ? '  Clave API: cargada.\n' : '  Clave API: pégala en la web.\n');
});
