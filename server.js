'use strict';
/**
 * Angel's Burger — backend server
 * Zero npm dependencies: Node's built-in http + node:sqlite (Node 22.5+).
 *
 *   node server.js            -> http://localhost:3000
 *
 * Env (all optional):
 *   PORT, DB_FILE, STAFF_KEY, DEV_SHOW_OTP=0 (hide OTP from API response), OTP_COOLDOWN_SEC
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  console.error('This server needs Node.js 22.5 or newer (built-in node:sqlite). Your version: ' + process.version);
  process.exit(1);
}

/* ------------------------------ configuration ------------------------------ */
const PORT = Number(process.env.PORT) || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'angels.db');
const STAFF_KEY = process.env.STAFF_KEY || 'angels-staff-demo';
const DEV_SHOW_OTP = process.env.DEV_SHOW_OTP !== '0';
const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_COOLDOWN_MS = (Number(process.env.OTP_COOLDOWN_SEC) || 15) * 1000;
const OTP_MAX_ATTEMPTS = 5;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 100 * 1024;
const DELIVERY_FEE_CENTS = 3500;
const PROMO_DISCOUNT_CENTS = 1000;
const PROMO_MIN_SUBTOTAL_CENTS = 5000;
const ORDER_FLOW = ['Received', 'On the Grill', 'Ready for Pickup', 'Completed'];
const PAYMENTS = ['Cash', 'GCash', 'Maya', 'Card'];
const FULFILLMENT = ['pickup', 'delivery'];
const OTP_SECRET = crypto.randomBytes(16).toString('hex'); // per-process pepper for OTP hashes

/* --------------------------------- database -------------------------------- */
const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,            -- menu | addon | bundle
    price_cents INTEGER NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0,
    data TEXT NOT NULL             -- full JSON record sent to the frontend
  );
  CREATE TABLE IF NOT EXISTS branches (
    id TEXT PRIMARY KEY,
    sort INTEGER NOT NULL DEFAULT 0,
    data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    phone TEXT PRIMARY KEY,        -- normalized +639XXXXXXXXX
    name TEXT NOT NULL,
    city TEXT,
    address TEXT,
    points INTEGER NOT NULL DEFAULT 150,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS otps (
    phone TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_sent INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    phone TEXT NOT NULL REFERENCES users(phone),
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orders (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT UNIQUE,
    user_phone TEXT REFERENCES users(phone),
    kiosk_id TEXT NOT NULL REFERENCES branches(id),
    kiosk_name TEXT NOT NULL,
    customer_name TEXT NOT NULL,
    customer_phone TEXT NOT NULL,
    landmark TEXT,
    fulfillment TEXT NOT NULL,
    payment TEXT NOT NULL,
    instructions TEXT,
    subtotal_cents INTEGER NOT NULL,
    delivery_cents INTEGER NOT NULL,
    discount_cents INTEGER NOT NULL,
    total_cents INTEGER NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    items TEXT NOT NULL            -- JSON snapshot of what was bought, at the price paid
  );
  CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_phone, seq DESC);
`);

const toCents = (n) => Math.round(Number(n) * 100);

function seedIfEmpty() {
  const count = db.prepare('SELECT COUNT(*) AS c FROM products').get().c;
  if (count > 0) return;
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed.json'), 'utf8'));
  const insProduct = db.prepare('INSERT INTO products (id, kind, price_cents, sort, data) VALUES (?, ?, ?, ?, ?)');
  const insBranch = db.prepare('INSERT INTO branches (id, sort, data) VALUES (?, ?, ?)');
  db.exec('BEGIN');
  try {
    seed.menu.forEach((p, i) => insProduct.run(p.id, 'menu', toCents(p.price), i, JSON.stringify(p)));
    seed.addons.forEach((p, i) => insProduct.run(p.id, 'addon', toCents(p.price), i, JSON.stringify(p)));
    const bundle = {
      id: 'barkada-bundle', name: '10-Pc Barkada Sizzle Bundle', price: 190.0, emoji: '🍔🎉',
      subtitle: 'PARTY PACK • Includes Free Extra Chili & Sweet Dressing'
    };
    insProduct.run(bundle.id, 'bundle', toCents(bundle.price), 0, JSON.stringify(bundle));
    seed.branches.forEach((b, i) => insBranch.run(b.id, i, JSON.stringify(b)));
    db.exec('COMMIT');
    console.log(`Seeded database: ${seed.menu.length} menu items, ${seed.addons.length} add-ons, ${seed.branches.length} branches.`);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
seedIfEmpty();

/* --------------------------------- helpers --------------------------------- */
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(new HttpError(413, 'Request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

// Accepts 917 123 4567 / 0917 123 4567 / +63 917 123 4567 -> '+639171234567'
function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('63')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (!/^9\d{9}$/.test(d)) return null;
  return '+63' + d;
}
const formatPhone = (p) => `${p.slice(0, 3)} ${p.slice(3, 6)} ${p.slice(6, 9)} ${p.slice(9)}`;

const cleanText = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

const hashOtp = (phone, code) => crypto.createHash('sha256').update(`${OTP_SECRET}:${phone}:${code}`).digest('hex');
const safeEqual = (a, b) => {
  const A = Buffer.from(a), B = Buffer.from(b);
  return A.length === B.length && crypto.timingSafeEqual(A, B);
};

// tiny in-memory rate limiter (per key)
const hits = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); throw new HttpError(429, 'Too many requests. Please slow down.'); }
  arr.push(now);
  hits.set(key, arr);
}
setInterval(() => { // keep the maps small
  const now = Date.now();
  for (const [k, arr] of hits) { const f = arr.filter((t) => now - t < 3600e3); f.length ? hits.set(k, f) : hits.delete(k); }
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  db.prepare('DELETE FROM otps WHERE expires_at < ?').run(now - 3600e3);
}, 10 * 60 * 1000).unref();

const clientIp = (req) => req.socket.remoteAddress || 'unknown';

function userView(u) {
  return { name: u.name, phone: formatPhone(u.phone), city: u.city || '', address: u.address || '', points: u.points };
}

function orderView(r) {
  return {
    orderId: r.order_id,
    createdAt: new Date(r.created_at).toLocaleTimeString('en-PH', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit' }),
    createdAtIso: r.created_at,
    status: r.status,
    kioskId: r.kiosk_id,
    kioskName: r.kiosk_name,
    customerName: r.customer_name,
    customerPhone: r.customer_phone,
    landmark: r.landmark,
    fulfillmentMode: r.fulfillment,
    paymentMethod: r.payment,
    instructions: r.instructions,
    items: JSON.parse(r.items),
    subtotal: r.subtotal_cents / 100,
    deliveryFee: r.delivery_cents / 100,
    discount: r.discount_cents / 100,
    grandTotal: r.total_cents / 100
  };
}

function getSessionUser(req) {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const s = db.prepare('SELECT phone, expires_at FROM sessions WHERE token = ?').get(m[1]);
  if (!s || s.expires_at < Date.now()) return null;
  return db.prepare('SELECT * FROM users WHERE phone = ?').get(s.phone) || null;
}
const requireUser = (req) => {
  const u = getSessionUser(req);
  if (!u) throw new HttpError(401, 'Please sign in first.');
  return u;
};
const requireStaff = (req) => {
  const k = String(req.headers['x-staff-key'] || '');
  if (!k || !safeEqual(k, STAFF_KEY)) throw new HttpError(403, 'Staff key required.');
};

const ordersForUser = (phone) =>
  db.prepare('SELECT * FROM orders WHERE user_phone = ? ORDER BY seq DESC LIMIT 50').all(phone).map(orderView);

/* --------------------------------- handlers -------------------------------- */
const routes = [];
const route = (method, pattern, fn) => routes.push({ method, pattern, fn });

route('GET', /^\/api\/health$/, () => ({ ok: true, time: new Date().toISOString() }));

route('GET', /^\/api\/menu$/, () => {
  const rows = db.prepare("SELECT kind, data FROM products WHERE kind IN ('menu','addon') ORDER BY kind, sort").all();
  return {
    items: rows.filter((r) => r.kind === 'menu').map((r) => JSON.parse(r.data)),
    addons: rows.filter((r) => r.kind === 'addon').map((r) => JSON.parse(r.data))
  };
});

route('GET', /^\/api\/branches$/, () => ({
  branches: db.prepare('SELECT data FROM branches ORDER BY sort').all().map((r) => JSON.parse(r.data))
}));

route('POST', /^\/api\/auth\/request-otp$/, async (req, res) => {
  rateLimit('otp-ip:' + clientIp(req), 20, 10 * 60 * 1000);
  const body = await readJsonBody(req);
  const phone = normalizePhone(body.phone);
  if (!phone) throw new HttpError(400, 'Enter a valid Philippine mobile number (e.g. 917 123 4567).');

  const existing = db.prepare('SELECT last_sent FROM otps WHERE phone = ?').get(phone);
  if (existing && Date.now() - existing.last_sent < OTP_COOLDOWN_MS) {
    const wait = Math.ceil((OTP_COOLDOWN_MS - (Date.now() - existing.last_sent)) / 1000);
    throw new HttpError(429, `Please wait ${wait}s before requesting another code.`);
  }
  const code = String(crypto.randomInt(100000, 1000000));
  db.prepare(`INSERT INTO otps (phone, code_hash, expires_at, attempts, last_sent) VALUES (?, ?, ?, 0, ?)
              ON CONFLICT(phone) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at,
              attempts = 0, last_sent = excluded.last_sent`)
    .run(phone, hashOtp(phone, code), Date.now() + OTP_TTL_MS, Date.now());

  // Stand-in for an SMS gateway (Semaphore / Twilio): the "SMS" is printed on the server console.
  console.log(`[SMS gateway simulated] To ${phone}: Your Angel's Burger OTP is ${code} (valid 5 min)`);
  const out = { sent: true, expiresInSec: OTP_TTL_MS / 1000 };
  if (DEV_SHOW_OTP) out.devOtp = code; // demo only; disable with DEV_SHOW_OTP=0
  return out;
});

route('POST', /^\/api\/auth\/verify-otp$/, async (req) => {
  rateLimit('verify-ip:' + clientIp(req), 40, 10 * 60 * 1000);
  const body = await readJsonBody(req);
  const phone = normalizePhone(body.phone);
  const code = String(body.code || '');
  if (!phone) throw new HttpError(400, 'Enter a valid Philippine mobile number.');
  if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'The OTP must be 6 digits.');

  const row = db.prepare('SELECT * FROM otps WHERE phone = ?').get(phone);
  if (!row) throw new HttpError(400, 'No OTP requested for this number. Request a new code.');
  if (row.expires_at < Date.now()) {
    db.prepare('DELETE FROM otps WHERE phone = ?').run(phone);
    throw new HttpError(400, 'This OTP has expired. Request a new code.');
  }
  if (row.attempts >= OTP_MAX_ATTEMPTS) {
    db.prepare('DELETE FROM otps WHERE phone = ?').run(phone);
    throw new HttpError(429, 'Too many wrong attempts. Request a new code.');
  }
  if (!safeEqual(row.code_hash, hashOtp(phone, code))) {
    db.prepare('UPDATE otps SET attempts = attempts + 1 WHERE phone = ?').run(phone);
    throw new HttpError(400, 'Wrong OTP. Please check the code and try again.');
  }
  db.prepare('DELETE FROM otps WHERE phone = ?').run(phone); // single use

  const name = cleanText(body.name, 80);
  const city = cleanText(body.city, 60);
  const address = cleanText(body.address, 200);
  let user = db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);
  if (!user) {
    db.prepare('INSERT INTO users (phone, name, city, address, points, created_at) VALUES (?, ?, ?, ?, 150, ?)')
      .run(phone, name || 'Ka-Burger', city, address, new Date().toISOString());
  } else {
    db.prepare('UPDATE users SET name = ?, city = ?, address = ? WHERE phone = ?')
      .run(name || user.name, city || user.city, address || user.address, phone);
  }
  user = db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);

  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, phone, expires_at) VALUES (?, ?, ?)').run(token, phone, Date.now() + SESSION_TTL_MS);
  return { token, user: userView(user), orders: ordersForUser(phone) };
});

route('POST', /^\/api\/auth\/logout$/, (req) => {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '');
  if (m) db.prepare('DELETE FROM sessions WHERE token = ?').run(m[1]);
  return { ok: true };
});

route('GET', /^\/api\/me$/, (req) => {
  const user = requireUser(req);
  return { user: userView(user), orders: ordersForUser(user.phone) };
});

route('POST', /^\/api\/orders$/, async (req) => {
  rateLimit('order-ip:' + clientIp(req), 30, 10 * 60 * 1000);
  const body = await readJsonBody(req);
  const user = getSessionUser(req); // optional: guests may order too

  const branchRow = db.prepare('SELECT data FROM branches WHERE id = ?').get(String(body.kioskId || ''));
  if (!branchRow) throw new HttpError(400, 'Unknown kiosk branch.');
  const branch = JSON.parse(branchRow.data);

  const customerName = cleanText(body.customerName, 80);
  if (!customerName) throw new HttpError(400, 'Customer name is required.');
  const customerPhone = normalizePhone(body.customerPhone);
  if (!customerPhone) throw new HttpError(400, 'Enter a valid Philippine mobile number for the order.');
  const fulfillment = String(body.fulfillmentMode || '');
  if (!FULFILLMENT.includes(fulfillment)) throw new HttpError(400, 'Fulfillment must be pickup or delivery.');
  const payment = String(body.paymentMethod || '');
  if (!PAYMENTS.includes(payment)) throw new HttpError(400, 'Unsupported payment method.');

  if (!Array.isArray(body.items) || body.items.length === 0) throw new HttpError(400, 'Your tray is empty.');
  if (body.items.length > 30) throw new HttpError(400, 'Too many different items in one order.');

  // Prices ALWAYS come from the database — the client only sends ids and quantities.
  const qtyById = new Map();
  for (const line of body.items) {
    const id = String(line && line.id || '');
    const qty = Number(line && line.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 50) throw new HttpError(400, 'Invalid quantity for ' + (id || 'an item') + '.');
    qtyById.set(id, (qtyById.get(id) || 0) + qty);
  }
  const getProduct = db.prepare('SELECT kind, price_cents, data FROM products WHERE id = ?');
  const items = [];
  let subtotal = 0;
  for (const [id, qty] of qtyById) {
    const p = getProduct.get(id);
    if (!p) throw new HttpError(400, 'Unknown menu item: ' + id);
    if (qty > 50) throw new HttpError(400, 'Quantity too large for ' + id);
    const d = JSON.parse(p.data);
    const subtitle = p.kind === 'menu' ? `${d.badge} • Freshly Sizzled` : p.kind === 'addon' ? `GRILL ADD-ON • ${d.desc}` : d.subtitle;
    items.push({ id, name: d.name, subtitle, price: p.price_cents / 100, qty, emoji: d.emoji });
    subtotal += p.price_cents * qty;
  }
  const delivery = fulfillment === 'delivery' ? DELIVERY_FEE_CENTS : 0;
  const discount = body.promo === true && subtotal >= PROMO_MIN_SUBTOTAL_CENTS ? PROMO_DISCOUNT_CENTS : 0;
  const total = Math.max(0, subtotal + delivery - discount);

  const createdAt = new Date().toISOString();
  let orderRow;
  db.exec('BEGIN');
  try {
    const info = db.prepare(`INSERT INTO orders
      (user_phone, kiosk_id, kiosk_name, customer_name, customer_phone, landmark, fulfillment, payment, instructions,
       subtotal_cents, delivery_cents, discount_cents, total_cents, status, created_at, items)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Received', ?, ?)`)
      .run(user ? user.phone : null, branch.id, branch.name, customerName, formatPhone(customerPhone),
        cleanText(body.landmark, 120), fulfillment, payment, cleanText(body.instructions, 300),
        subtotal, delivery, discount, total, createdAt, JSON.stringify(items));
    const seq = Number(info.lastInsertRowid);
    const orderId = `AB-${new Date().getFullYear()}-${1000 + seq}`;
    db.prepare('UPDATE orders SET order_id = ? WHERE seq = ?').run(orderId, seq);
    if (user) db.prepare('UPDATE users SET points = points + ? WHERE phone = ?').run(Math.round(total / 100 / 5), user.phone);
    db.exec('COMMIT');
    orderRow = db.prepare('SELECT * FROM orders WHERE seq = ?').get(seq);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  const out = { order: orderView(orderRow) };
  if (user) out.points = db.prepare('SELECT points FROM users WHERE phone = ?').get(user.phone).points;
  return [201, out];
});

route('GET', /^\/api\/orders$/, (req) => {
  const user = requireUser(req);
  return { orders: ordersForUser(user.phone) };
});

/* ---- staff endpoints (header: X-Staff-Key) ---- */
route('GET', /^\/api\/admin\/orders$/, (req) => {
  requireStaff(req);
  const status = new URL(req.url, 'http://x').searchParams.get('status');
  const rows = status
    ? db.prepare('SELECT * FROM orders WHERE status = ? ORDER BY seq DESC LIMIT 200').all(status)
    : db.prepare('SELECT * FROM orders ORDER BY seq DESC LIMIT 200').all();
  return { orders: rows.map(orderView) };
});

route('PATCH', /^\/api\/admin\/orders\/(AB-\d{4}-\d+)\/status$/, async (req, res, m) => {
  requireStaff(req);
  const body = await readJsonBody(req);
  const row = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(m[1]);
  if (!row) throw new HttpError(404, 'Order not found.');
  const cur = ORDER_FLOW.indexOf(row.status);
  let next = body.status ? String(body.status) : ORDER_FLOW[Math.min(cur + 1, ORDER_FLOW.length - 1)];
  const nextIdx = ORDER_FLOW.indexOf(next);
  if (nextIdx === -1) throw new HttpError(400, 'Status must be one of: ' + ORDER_FLOW.join(', '));
  if (nextIdx < cur) throw new HttpError(400, 'An order status cannot move backwards.');
  db.prepare('UPDATE orders SET status = ? WHERE order_id = ?').run(next, m[1]);
  return { order: orderView(db.prepare('SELECT * FROM orders WHERE order_id = ?').get(m[1])) };
});

/* --------------------------------- server ---------------------------------- */
const INDEX_FILE = path.join(__dirname, 'public', 'index.html');
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Staff-Key'
};
const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://x').pathname;
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }

    if (pathname.startsWith('/api/')) {
      for (const r of routes) {
        const m = r.pattern.exec(pathname);
        if (m && r.method === req.method) {
          let result = await r.fn(req, res, m);
          let status = 200;
          if (Array.isArray(result)) [status, result] = result;
          return sendJson(res, status, result, { ...CORS, ...SECURITY });
        }
      }
      const known = routes.some((r) => r.pattern.test(pathname));
      throw new HttpError(known ? 405 : 404, known ? 'Method not allowed' : 'Not found');
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(INDEX_FILE);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': html.length, ...SECURITY });
      return res.end(html);
    }
    throw new HttpError(404, 'Not found');
  } catch (err) {
    if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message }, { ...CORS, ...SECURITY });
    console.error('Unhandled error:', err);
    return sendJson(res, 500, { error: 'Something went wrong on our side.' }, { ...CORS, ...SECURITY });
  }
});

server.listen(PORT, () => {
  console.log(`Angel's Burger server running:  http://localhost:${PORT}`);
  console.log(`Database file: ${DB_FILE}`);
  console.log(`Staff key (for /api/admin/*): ${STAFF_KEY === 'angels-staff-demo' ? 'angels-staff-demo (default, change with STAFF_KEY)' : '[set via STAFF_KEY]'}`);
});
