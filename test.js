'use strict';
// Run with:  node test.js      (starts its own server on a temp port + temp database)
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 3900 + Math.floor(Math.random() * 90);
const DB = path.join(os.tmpdir(), `angels-test-${process.pid}.db`);
const BASE = `http://localhost:${PORT}`;
let pass = 0, fail = 0;

const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✔', name); }
  else { fail++; console.log('  ✘', name, extra); }
};
async function call(method, url, body, headers = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: typeof body === 'string' ? body : body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const server = spawn(process.execPath, ['--no-warnings', 'server.js'], {
    cwd: __dirname,
    env: { ...process.env, PORT: String(PORT), DB_FILE: DB, OTP_COOLDOWN_SEC: '1', DEV_SHOW_OTP: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  for (let i = 0; i < 40; i++) {
    try { if ((await call('GET', '/api/health')).status === 200) break; } catch {}
    await sleep(100);
  }

  try {
    console.log('\nPublic data');
    let r = await call('GET', '/api/health');
    ok('health ok', r.status === 200 && r.data.ok === true);
    r = await call('GET', '/api/menu');
    ok('menu has 6 items + 4 add-ons', r.data.items.length === 6 && r.data.addons.length === 4);
    r = await call('GET', '/api/branches');
    ok('24 branches', r.data.branches.length === 24);

    console.log('\nOTP login');
    r = await call('POST', '/api/auth/request-otp', { phone: '123' });
    ok('rejects invalid phone', r.status === 400);
    r = await call('POST', '/api/auth/request-otp', { phone: '917 123 4567' });
    ok('issues OTP', r.status === 200 && /^\d{6}$/.test(r.data.devOtp));
    const code = r.data.devOtp;
    r = await call('POST', '/api/auth/request-otp', { phone: '0917 123 4567' });
    ok('resend cooldown (429)', r.status === 429);
    r = await call('POST', '/api/auth/verify-otp', { phone: '917 123 4567', code: code === '000000' ? '111111' : '000000' });
    ok('wrong OTP rejected', r.status === 400);
    r = await call('POST', '/api/auth/verify-otp', { phone: '+63 917 123 4567', code, name: 'Juan Dela Cruz', city: 'Quezon City', address: 'Morato, QC' });
    ok('correct OTP logs in + returns token', r.status === 200 && /^[a-f0-9]{64}$/.test(r.data.token) && r.data.user.points === 150);
    const token = r.data.token;
    const auth = { Authorization: 'Bearer ' + token };
    r = await call('POST', '/api/auth/verify-otp', { phone: '917 123 4567', code });
    ok('OTP is single-use', r.status === 400);

    // lock-out after too many wrong guesses
    await sleep(1100);
    r = await call('POST', '/api/auth/request-otp', { phone: '918 000 2222' });
    const code2 = r.data.devOtp;
    const wrong = code2 === '123456' ? '654321' : '123456';
    let last;
    for (let i = 0; i < 6; i++) last = await call('POST', '/api/auth/verify-otp', { phone: '918 000 2222', code: wrong });
    ok('locked after 5 wrong attempts', last.status === 429 || /Request a new code|No OTP/.test(last.data.error || ''));
    r = await call('POST', '/api/auth/verify-otp', { phone: '918 000 2222', code: code2 });
    ok('even the right code fails after lock-out', r.status >= 400);

    console.log('\nSessions');
    r = await call('GET', '/api/me', null, auth);
    ok('/api/me with token', r.status === 200 && r.data.user.name === 'Juan Dela Cruz');
    r = await call('GET', '/api/me');
    ok('/api/me without token = 401', r.status === 401);

    console.log('\nOrders (server-side pricing)');
    const base = { kioskId: 'qc-cubao', customerName: 'Juan', customerPhone: '0917 555 2643', fulfillmentMode: 'pickup', paymentMethod: 'Cash' };
    r = await call('POST', '/api/orders', { ...base, fulfillmentMode: 'delivery', paymentMethod: 'GCash', promo: true,
      items: [{ id: 'classic-burger', qty: 2 }, { id: 'cheesy-supreme-dog', qty: 1 }, { id: 'addon-cheese', qty: 1 }] }, auth);
    // 2*40 + 50 + 15 = 145 ; +35 delivery ; -10 promo = 170
    ok('creates order, total computed by server = 170', r.status === 201 && r.data.order.grandTotal === 170, JSON.stringify(r.data));
    ok('order id format AB-YYYY-NNNN, status Received', /^AB-\d{4}-\d{4}$/.test(r.data.order.orderId) && r.data.order.status === 'Received');
    ok('points awarded to logged-in user (150 + 34)', r.data.points === 184, String(r.data.points));
    const firstId = r.data.order.orderId;

    r = await call('POST', '/api/orders', { ...base, items: [{ id: 'classic-burger', qty: 1, price: 0.01 }] });
    ok('client-sent price is ignored (₱40, not ₱0.01)', r.status === 201 && r.data.order.grandTotal === 40);
    r = await call('POST', '/api/orders', { ...base, items: [{ id: 'free-burger', qty: 1 }] });
    ok('unknown item rejected', r.status === 400);
    r = await call('POST', '/api/orders', { ...base, items: [{ id: 'classic-burger', qty: -5 }] });
    ok('negative quantity rejected', r.status === 400);
    r = await call('POST', '/api/orders', { ...base, items: [{ id: 'classic-burger', qty: 9999 }] });
    ok('absurd quantity rejected', r.status === 400);
    r = await call('POST', '/api/orders', { ...base, items: [] });
    ok('empty tray rejected', r.status === 400);
    r = await call('POST', '/api/orders', { ...base, kioskId: 'nope', items: [{ id: 'classic-burger', qty: 1 }] });
    ok('unknown kiosk rejected', r.status === 400);
    r = await call('POST', '/api/orders', { ...base, paymentMethod: 'Bitcoin', items: [{ id: 'classic-burger', qty: 1 }] });
    ok('unsupported payment rejected', r.status === 400);
    r = await call('POST', '/api/orders', { ...base, customerPhone: 'abc', items: [{ id: 'classic-burger', qty: 1 }] });
    ok('invalid customer phone rejected', r.status === 400);
    r = await call('POST', '/api/orders', '{oops');
    ok('malformed JSON = 400 (not a crash)', r.status === 400);
    r = await call('POST', '/api/orders', { ...base, items: [{ id: 'barkada-bundle', qty: 1 }] });
    ok('guest can order the bundle (₱190)', r.status === 201 && r.data.order.grandTotal === 190);
    r = await call('POST', '/api/orders', { ...base, promo: true, items: [{ id: 'classic-burger', qty: 1 }] });
    ok('promo needs subtotal ≥ ₱50 (₱40 gets no discount)', r.data.order.discount === 0);

    r = await call('GET', '/api/me', null, auth);
    ok('order history only contains this user\'s orders (1)', r.data.orders.length === 1 && r.data.orders[0].orderId === firstId);

    console.log('\nStaff');
    r = await call('PATCH', `/api/admin/orders/${firstId}/status`, {});
    ok('staff endpoint without key = 403', r.status === 403);
    r = await call('PATCH', `/api/admin/orders/${firstId}/status`, {}, { 'X-Staff-Key': 'angels-staff-demo' });
    ok('advance Received → On the Grill', r.status === 200 && r.data.order.status === 'On the Grill');
    r = await call('PATCH', `/api/admin/orders/${firstId}/status`, { status: 'Received' }, { 'X-Staff-Key': 'angels-staff-demo' });
    ok('cannot move status backwards', r.status === 400);
    r = await call('GET', '/api/admin/orders', null, { 'X-Staff-Key': 'angels-staff-demo' });
    ok('staff can list all orders', r.status === 200 && r.data.orders.length >= 4);

    console.log('\nLogout & misc');
    await call('POST', '/api/auth/logout', null, auth);
    r = await call('GET', '/api/me', null, auth);
    ok('token is dead after logout', r.status === 401);
    r = await call('GET', '/api/nothing');
    ok('unknown route = 404 JSON', r.status === 404 && r.data.error);
    r = await call('DELETE', '/api/menu');
    ok('wrong method = 405', r.status === 405);
  } finally {
    server.kill();
    for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch {} }
  }
  console.log(`\n${pass} passed, ${fail} failed\n`);
  if (fail) { console.log('--- server log ---\n' + log); process.exit(1); }
}
main().catch((e) => { console.error(e); process.exit(1); });
