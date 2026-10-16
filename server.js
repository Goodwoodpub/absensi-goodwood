'use strict';
/* Absensi Goodwood Publishing — server Express + PostgreSQL.
   Semua data aplikasi disimpan sebagai dokumen JSON (tabel docs) dengan path seperti
   "absensi/<id>", "absensi/<id>/bulan/2026-10", "gaji/<id>", "pengaturan/umum".
   Surat sakit disimpan di tabel files, PIN admin di tabel meta (di-hash scrypt). */
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL belum diatur. Sambungkan service ini ke database Postgres di Railway.');
  process.exit(1);
}
const useSsl = process.env.PGSSL === '1' || /sslmode=require/.test(process.env.DATABASE_URL);
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: useSsl ? { rejectUnauthorized: false } : false, max: 10 });

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

/* ---------- kata sandi kantor (opsional) ---------- */
const APP_PASSWORD = process.env.APP_PASSWORD || '';
if (APP_PASSWORD) {
  app.use((req, res, next) => {
    /* ikon, manifest, dan service worker tidak rahasia: dibiarkan terbuka agar HP bisa memasang aplikasi */
    if (req.path === '/healthz' || req.path === '/manifest.webmanifest' || req.path === '/sw.js' || req.path.startsWith('/icons/')) return next();
    const h = req.headers.authorization || '';
    const pass = h.startsWith('Basic ') ? Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':') : '';
    const a = Buffer.from(pass), b = Buffer.from(APP_PASSWORD);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
    res.set('WWW-Authenticate', 'Basic realm="Absensi Goodwood", charset="UTF-8"').status(401).send('Masukkan kata sandi kantor.');
  });
}

/* ---------- validasi ---------- */
const PATH_RE = /^(absensi|gaji|pengaturan|akun|daftar)(\/[A-Za-z0-9_-]{1,80}){1,3}$/;
const FILE_RE = /^[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_-]{1,80}$/;
function docPath(req, res) {
  const p = String(req.query.p || '');
  if (!PATH_RE.test(p)) { res.status(400).json({ error: 'path' }); return null; }
  return p;
}
function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function merge(a, b) {
  Object.keys(b).forEach((k) => { if (isObj(b[k]) && isObj(a[k])) merge(a[k], b[k]); else a[k] = b[k]; });
  return a;
}

/* ---------- siaran perubahan (Server-Sent Events) ---------- */
const clients = new Set();
function broadcast(msg) {
  const line = 'data: ' + JSON.stringify(msg) + '\n\n';
  clients.forEach((res) => { try { res.write(line); } catch (e) { /* koneksi putus */ } });
}
app.get('/api/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
});

/* ---------- dokumen ---------- */
const json = express.json({ limit: '4mb' });
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.error(e); if (!res.headersSent) res.status(500).json({ error: 'server' }); });

app.get('/api/docs', wrap(async (req, res) => {
  const r = await pool.query('SELECT path, data FROM docs');
  const out = {};
  r.rows.forEach((x) => { out[x.path] = x.data; });
  res.set('Cache-Control', 'no-store').json(out);
}));
app.get('/api/doc', wrap(async (req, res) => {
  const p = docPath(req, res); if (!p) return;
  const r = await pool.query('SELECT data FROM docs WHERE path=$1', [p]);
  res.set('Cache-Control', 'no-store').json(r.rows.length ? { exists: true, data: r.rows[0].data } : { exists: false });
}));
app.put('/api/doc', json, wrap(async (req, res) => {
  const p = docPath(req, res); if (!p) return;
  const d = req.body && req.body.data;
  if (!isObj(d)) return res.status(400).json({ error: 'data' });
  await pool.query('INSERT INTO docs(path,data,updated_at) VALUES($1,$2,now()) ON CONFLICT(path) DO UPDATE SET data=EXCLUDED.data, updated_at=now()', [p, d]);
  broadcast({ p, d });
  res.json({ ok: true });
}));
app.patch('/api/doc', json, wrap(async (req, res) => {
  const p = docPath(req, res); if (!p) return;
  const d = req.body && req.body.data;
  if (!isObj(d)) return res.status(400).json({ error: 'data' });
  const c = await pool.connect();
  let merged = null;
  try {
    await c.query('BEGIN');
    const r = await c.query('SELECT data FROM docs WHERE path=$1 FOR UPDATE', [p]);
    if (!r.rows.length) { await c.query('ROLLBACK'); return res.status(404).json({ error: 'missing' }); }
    merged = merge(r.rows[0].data, d);
    await c.query('UPDATE docs SET data=$2, updated_at=now() WHERE path=$1', [p, merged]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  broadcast({ p, d: merged });
  res.json({ ok: true, data: merged });
}));
app.delete('/api/doc', wrap(async (req, res) => {
  const p = docPath(req, res); if (!p) return;
  await pool.query('DELETE FROM docs WHERE path=$1', [p]);
  broadcast({ p, d: null });
  res.json({ ok: true });
}));

/* pulihkan cadangan: hanya admin (perlu PIN admin) */
app.post('/api/restore', express.json({ limit: '50mb' }), wrap(async (req, res) => {
  if (!(await adminOk(req, res))) return;
  const docs = req.body && req.body.docs;
  if (!isObj(docs) || !Object.keys(docs).every((k) => PATH_RE.test(k) && isObj(docs[k]))) return res.status(400).json({ error: 'data' });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('DELETE FROM docs');
    for (const k of Object.keys(docs)) await c.query('INSERT INTO docs(path,data) VALUES($1,$2)', [k, docs[k]]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  broadcast({ reload: true });
  res.json({ ok: true });
}));

/* ---------- surat sakit ---------- */
const FILE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
app.put('/api/file', express.raw({ type: '*/*', limit: '6mb' }), wrap(async (req, res) => {
  const k = String(req.query.k || '');
  const tipe = String(req.headers['content-type'] || '').split(';')[0];
  if (!FILE_RE.test(k) || !FILE_TYPES.includes(tipe) || !Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'file' });
  let nama = 'surat-sakit';
  try { nama = decodeURIComponent(String(req.headers['x-nama'] || 'surat-sakit')).slice(0, 120); } catch (e) { /* biarkan default */ }
  await pool.query('INSERT INTO files(k,tipe,nama,data) VALUES($1,$2,$3,$4) ON CONFLICT(k) DO UPDATE SET tipe=EXCLUDED.tipe,nama=EXCLUDED.nama,data=EXCLUDED.data', [k, tipe, nama, req.body]);
  res.json({ ok: true });
}));
app.get('/api/file', wrap(async (req, res) => {
  const k = String(req.query.k || '');
  if (!FILE_RE.test(k)) return res.status(400).end();
  const r = await pool.query('SELECT tipe,nama,data FROM files WHERE k=$1', [k]);
  if (!r.rows.length) return res.status(404).end();
  res.set({ 'Content-Type': r.rows[0].tipe, 'X-Nama': encodeURIComponent(r.rows[0].nama), 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
  res.send(r.rows[0].data);
}));
app.delete('/api/file', wrap(async (req, res) => {
  const k = String(req.query.k || '');
  if (!FILE_RE.test(k)) return res.status(400).end();
  await pool.query('DELETE FROM files WHERE k=$1', [k]);
  res.json({ ok: true });
}));

/* ---------- PIN admin (disimpan di server, sama untuk semua perangkat) ---------- */
function hashPin(pin, salt) { return crypto.scryptSync(String(pin), salt, 32).toString('hex'); }
async function getMeta(k) { const r = await pool.query('SELECT v FROM meta WHERE k=$1', [k]); return r.rows.length ? r.rows[0].v : null; }
const tries = new Map();
function limited(req) {
  const ip = req.ip || 'x', now = Date.now(), t = tries.get(ip) || { n: 0, at: now };
  if (now - t.at > 10 * 60 * 1000) { t.n = 0; t.at = now; }
  t.n++; tries.set(ip, t);
  return t.n > 10;
}
async function checkPin(pin) {
  const v = await getMeta('admin_pin'); if (!v) return false;
  const [salt, h] = v.split(':');
  const a = Buffer.from(hashPin(pin, salt), 'hex'), b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
async function adminOk(req, res) {
  const pin = String(req.headers['x-admin-pin'] || '');
  if (limited(req)) { res.status(429).json({ error: 'rate' }); return false; }
  if (!(await checkPin(pin))) { res.status(403).json({ error: 'pin' }); return false; }
  tries.delete(req.ip || 'x');
  return true;
}
app.get('/api/admin', wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json({ has: !!(await getMeta('admin_pin')) }); }));
app.post('/api/admin/set', json, wrap(async (req, res) => {
  const pin = String((req.body && req.body.pin) || '');
  if (!/^\d{4,12}$/.test(pin)) return res.status(400).json({ error: 'pin' });
  const salt = crypto.randomBytes(16).toString('hex');
  const r = await pool.query("INSERT INTO meta(k,v) VALUES('admin_pin',$1) ON CONFLICT(k) DO NOTHING", [salt + ':' + hashPin(pin, salt)]);
  if (!r.rowCount) return res.status(409).json({ error: 'exists' });
  res.json({ ok: true });
}));
app.post('/api/admin/login', json, wrap(async (req, res) => {
  if (limited(req)) return res.status(429).json({ error: 'rate' });
  const ok = await checkPin(String((req.body && req.body.pin) || ''));
  if (ok) tries.delete(req.ip || 'x');
  res.status(ok ? 200 : 403).json({ ok });
}));

/* ---------- halaman ---------- */
app.get('/healthz', (req, res) => res.send('ok'));
app.get('/sw.js', (req, res) => {
  res.set({ 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' });
  res.sendFile(path.join(__dirname, 'public', 'sw.js'));
});
app.get('/manifest.webmanifest', (req, res) => {
  res.set({ 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.sendFile(path.join(__dirname, 'public', 'manifest.webmanifest'));
});
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html', maxAge: 0 }));

/* ---------- skema & data awal ---------- */
const SEED = ['Dini Eka Prasasti', 'Ahmad Fadhil Bukhori', 'Amrina Yusri', 'Riski Amanah', 'Sagita Putri Faradila', 'Dian Utami', 'Fiqqi Ahludzikri',
  'Dwi Ayu Lestari', 'Azzah Mutia', 'Zaskia Citra Azzahra', 'Indri Wahyuni', 'Vikto Agus Wibowo', 'Ridho Ramadhan', 'Muthia Azzahra', 'Sabila Zakiyah'];
async function init() {
  await pool.query(`CREATE TABLE IF NOT EXISTS docs(path text PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS files(k text PRIMARY KEY, tipe text NOT NULL, nama text NOT NULL, data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS meta(k text PRIMARY KEY, v text NOT NULL);`);
  const seeded = await getMeta('seed_v1');
  if (!seeded) {
    const n = await pool.query('SELECT count(*)::int AS n FROM docs');
    if (!n.rows[0].n) {
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
      for (const nm of SEED) {
        const id = 'm-' + nm.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        await pool.query('INSERT INTO docs(path,data) VALUES($1,$2) ON CONFLICT DO NOTHING',
          ['absensi/' + id, { nama: nm, jabatan: '', mulai: today, manual: true, dibuat: new Date().toISOString() }]);
      }
      console.log('Data awal: ' + SEED.length + ' karyawan ditambahkan.');
    }
    await pool.query("INSERT INTO meta(k,v) VALUES('seed_v1','1') ON CONFLICT DO NOTHING");
  }
}

const PORT = process.env.PORT || 3000;
init().then(() => {
  app.listen(PORT, () => console.log('Absensi Goodwood berjalan di port ' + PORT));
}).catch((e) => { console.error('Gagal menyiapkan database:', e); process.exit(1); });
