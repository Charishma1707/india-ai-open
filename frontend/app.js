// Tomato live dispatch console: drives one order through the real backend.
// Override the backend with ?api=https://your-host
'use strict';

const API = (new URLSearchParams(location.search).get('api') || 'https://43-204-170-29.sslip.io').replace(/\/$/, '');
const BLR = { lat: 12.9600, lng: 77.6100 };            // central Bengaluru
// Each demo runs at its own random spot so concurrent visitors (and their riders) don't meet.
let NEAR = { ...BLR };
const DEMO_SPEED_MPS = 110;                            // ~400 km/h: about 20x real riding speed
const PING_MS = 1000;
const IDLE_PING_MS = 4000;                             // keeps idle riders online (server drops them after 60 s)
const STEPS = ['setup', 'place', 'pay', 'accept', 'ready', 'offer', 'pickup', 'deliver'];

const S = {
  actors: null, customer: null, restaurant: null, riders: [],
  order: null, es: null, offer: null, ourRider: null,
  step: 0, busy: false, auto: false, idleTimer: null, offerTimer: null,
};
const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- api
async function api(method, path, { token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  let res;
  try {
    res = await fetch(API + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.');
  }
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) {
    const e = new Error(json?.error?.message || `Request failed (${res.status})`);
    e.code = json?.error?.code; e.status = res.status;
    throw e;
  }
  return json;
}

// ---------------------------------------------------------------- geo
const R = 6371000, rad = (d) => d * Math.PI / 180;
function dist(a, b) {
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
function stepToward(a, b, m) {
  const d = dist(a, b);
  if (d <= m) return { ...b };
  const f = m / d;
  return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
}
function jitter(c, meters) {
  const r = meters * Math.sqrt(Math.random()), t = Math.random() * 2 * Math.PI;
  return { lat: c.lat + (r * Math.cos(t)) / 111320, lng: c.lng + (r * Math.sin(t)) / (111320 * Math.cos(rad(c.lat))) };
}

// ---------------------------------------------------------------- map
const map = L.map('map', { zoomControl: true, attributionControl: true }).setView([BLR.lat, BLR.lng], 12);
new ResizeObserver(() => map.invalidateSize()).observe(document.getElementById('map'));
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19, className: 'tiles-muted',
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);
const icon = (cls, html = '') => L.divIcon({ className: '', html: `<div class="mk ${cls}">${html}</div>`, iconSize: null });
let kitchenMk = null, homeMk = null, routeLine = null;

function setRiderClass(r, cls) {
  r.cls = cls;
  r.marker.setIcon(icon(`mk-rider ${cls}`));
  r.marker.setZIndexOffset(cls ? 1000 : 0);
}
function drawRoute(from, to) {
  const pts = [[from.lat, from.lng], [to.lat, to.lng]];
  if (!routeLine) routeLine = L.polyline(pts, { color: '#E0432B', weight: 3, dashArray: '6 8', opacity: .9 }).addTo(map);
  else routeLine.setLatLngs(pts);
}

// ---------------------------------------------------------------- ui helpers
let toastTimer;
function toast(msg, err = false) {
  const t = $('toast');
  t.textContent = msg; t.classList.toggle('err', err); t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), err ? 6000 : 3200);
}
const hhmmss = (d = new Date()) => d.toTimeString().slice(0, 8);
function log(text, at) {
  const li = document.createElement('li');
  li.className = 'fresh';
  li.innerHTML = `<time>${hhmmss(at ? new Date(at) : new Date()).slice(0, 5)}</time><span></span>`;
  li.querySelector('span').textContent = text;
  $('r-log').appendChild(li);
  li.scrollIntoView({ block: 'nearest' });
}
const rupees = (n) => `Rs ${Number(n).toFixed(0)}`;
const fmtEta = (s) => s == null ? '--' : s < 60 ? `${Math.max(0, Math.round(s))} s` : `${Math.round(s / 60)} min`;
const fmtDist = (m) => m == null ? '' : m >= 1000 ? `${(m / 1000).toFixed(1)} km to go` : `${Math.round(m)} m to go`;
const PHASE = {
  awaiting_payment_or_restaurant: 'Waiting for payment and the kitchen',
  preparing: 'Kitchen is cooking', finding_rider: 'Finding a rider',
  rider_to_restaurant: 'Rider heading to the kitchen', rider_to_customer: 'Rider on the way to you',
  delivered: 'Delivered', cancelled: 'Cancelled',
};

function renderSteps() {
  document.querySelectorAll('#steps li').forEach((li, i) => {
    li.classList.toggle('done', i < S.step);
    li.classList.toggle('current', i === S.step);
    li.classList.toggle('busy', i === S.step && S.busy);
    const b = li.querySelector('button');
    b.disabled = S.busy || S.auto || (STEPS[i] === 'offer' && !S.offer);
  });
  $('btn-auto').disabled = S.busy || S.auto || S.step >= STEPS.length;
  if (S.order) $('steps').querySelector('[data-action="pay"]').textContent = `Pay ${rupees(S.order.total)}`;
}

function renderTicket(o) {
  const shortId = o.id.slice(0, 8).toUpperCase();
  $('r-meta').textContent = `Order #${shortId}\n${new Date(o.created_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
  const items = (o.items || []).map((it) => {
    const qty = it.quantity ?? it.qty ?? 1, price = it.price ?? it.unit_price ?? 0;
    return `<p class="r-row"><span>${qty} x ${escapeHtml(it.name)}</span><span class="lead"></span><span>${Number(qty * price).toFixed(0)}</span></p>`;
  }).join('');
  $('r-items').innerHTML = items + `<p class="r-row total"><span>Total</span><span class="lead"></span><span>${rupees(o.total)}</span></p>`;
  $('r-stub').hidden = false;
}
function renderEta(t) {
  if (!t) return;
  if (t.phase) $('r-phase').textContent = PHASE[t.phase] || t.phase;
  const done = t.phase === 'delivered';
  $('r-eta').textContent = done ? 'Enjoy' : fmtEta(t.eta_seconds);
  $('r-eta').classList.toggle('done', done);
  $('r-dist').textContent = done ? '' : fmtDist(t.remaining_distance_m);
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// ---------------------------------------------------------------- riders
async function ping(r) {
  try { await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: r.pos.lat, lng: r.pos.lng } }); } catch { /* next ping retries */ }
}
function startIdleRiders() {
  clearInterval(S.idleTimer);
  S.idleTimer = setInterval(() => {
    for (const r of S.riders) {
      if (r.driving) continue;
      if (r !== S.ourRider) { r.pos = stepToward(r.pos, r.wander, 40); if (dist(r.pos, r.wander) < 30) r.wander = jitter(NEAR, 2200); }
      r.marker.setLatLng([r.pos.lat, r.pos.lng]);
      ping(r);
    }
  }, IDLE_PING_MS);
}
async function drive(r, target, onArrive) {
  r.driving = true;
  try {
    while (dist(r.pos, target) > 25) {
      r.pos = stepToward(r.pos, target, DEMO_SPEED_MPS * PING_MS / 1000);
      r.marker.setLatLng([r.pos.lat, r.pos.lng]);
      drawRoute(r.pos, target);
      await ping(r);
      await sleep(PING_MS);
    }
    r.pos = { ...target };
    await ping(r);
  } finally { r.driving = false; }
  if (routeLine) { routeLine.remove(); routeLine = null; }
  return onArrive && onArrive();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Poll every rider's offers until one of ours has the order; shows which rider the dispatcher chose.
function watchOffers() {
  clearInterval(S.offerTimer);
  S.offerTimer = setInterval(async () => {
    if (!S.order || S.ourRider) return clearInterval(S.offerTimer);
    const found = await Promise.all(S.riders.map(async (r) => {
      try { const { offers } = await api('GET', `/api/riders/${r.id}/offers`, { token: r.token }); return { r, f: offers.find((x) => x.order_id === S.order.id) }; } catch { return { r }; }
    }));
    const hit = found.find((x) => x.f);
    for (const { r } of found) if (r.cls === 'offered' && r !== hit?.r) setRiderClass(r, '');
    if (!hit) {
      if (S.offer) { S.offer = null; renderSteps(); }
      const waited = (Date.now() - S.readyAt) / 1000;
      if (waited > 6) $('offer-text').textContent = `The nearest free rider isn't one of yours (another session's rider can be closer). If they don't accept within 30 s the offer moves on. Waiting ${Math.round(waited)} s.`;
      return;
    }
    const isNew = !S.offer || S.offer.offer_id !== hit.f.offer_id;
    S.offer = { ...hit.f, rider: hit.r };
    setRiderClass(hit.r, 'offered');
    const secs = Math.ceil(hit.f.expires_in_ms / 1000);
    $('offer-text').textContent = `Offered to rider ${hit.r.label}, ${Math.round(dist(hit.r.pos, S.order.pickup))} m from the kitchen. ${secs} s left to accept, then it goes to the next rider.`;
    if (isNew) { log(`Offer sent to rider ${hit.r.label}`); renderSteps(); }
  }, 1000);
}

// ---------------------------------------------------------------- live tracking
function openTracking() {
  if (S.es) S.es.close();
  const es = new EventSource(`${API}/api/orders/${S.order.id}/track?token=${encodeURIComponent(S.customer.token)}`);
  S.es = es;
  es.addEventListener('snapshot', (e) => { const v = JSON.parse(e.data); S.order = { ...S.order, ...v }; renderEta(v.tracking); });
  es.addEventListener('status', (e) => {
    const d = JSON.parse(e.data);
    S.order.status = d.status;
    const words = { ACCEPTED: 'Kitchen accepted the order', READY: 'Food is ready, finding a rider', PICKED_UP: 'Rider picked up the food', DELIVERED: 'Delivered', CANCELLED: 'Order cancelled' };
    log(words[d.status] || `Status ${d.status}`, d.at);
    if (d.status === 'DELIVERED') renderEta({ phase: 'delivered' });
  });
  es.addEventListener('payment', (e) => {
    const d = JSON.parse(e.data);
    log(d.outcome === 'paid' ? `Paid ${rupees(S.order.total)} (signed webhook)` : `Payment: ${d.outcome}`, d.at);
    if (d.outcome === 'paid') S.order.payment_status = 'PAID';
  });
  es.addEventListener('assigned', (e) => {
    const d = JSON.parse(e.data);
    const r = S.riders.find((x) => x.id === d.rider_id);
    log(`Rider ${r ? r.label : d.rider_id.slice(0, 4)} assigned, ETA ${fmtEta(d.eta_seconds)}`, d.at);
    renderEta(d);
  });
  es.addEventListener('location', (e) => renderEta(JSON.parse(e.data)));
  es.addEventListener('eta', (e) => renderEta(JSON.parse(e.data)));
  es.onerror = () => { /* EventSource reconnects by itself (retry: 3000) */ };
}

// ---------------------------------------------------------------- steps
const actions = {
  async setup() {
    NEAR = jitter(BLR, 9000);
    const a = await api('POST', '/api/eval/actors', { body: { riders: 6, restaurants: 1, customers: 1, near: NEAR, rider_capacity: 2, seed_locations: true } });
    S.actors = a; S.customer = a.customers[0]; S.restaurant = a.restaurants[0];
    kitchenMk = L.marker([S.restaurant.location.lat, S.restaurant.location.lng], { icon: icon('mk-kitchen', '&#9832;'), title: 'Kitchen' }).addTo(map);
    homeMk = L.marker([S.customer.location.lat, S.customer.location.lng], { icon: icon('mk-home'), title: 'Customer' }).addTo(map);
    S.riders = a.riders.map((r, i) => {
      const pos = r.location || jitter(NEAR, 2200);
      const rider = { ...r, label: `R${i + 1}`, pos, wander: jitter(NEAR, 2200), driving: false, cls: '' };
      rider.marker = L.marker([pos.lat, pos.lng], { icon: icon('mk-rider'), title: `Rider R${i + 1}` }).addTo(map);
      return rider;
    });
    await Promise.all(S.riders.map(ping));
    startIdleRiders();
    map.invalidateSize();
    map.fitBounds(L.latLngBounds([kitchenMk.getLatLng(), homeMk.getLatLng(), ...S.riders.map((r) => r.marker.getLatLng())]).pad(0.15), { maxZoom: 15 });
    toast('City ready: one kitchen, one customer, six riders online.');
  },
  async place() {
    const o = await api('POST', '/api/orders', {
      token: S.customer.token, headers: { 'idempotency-key': `web-${crypto.randomUUID()}` },
      body: { restaurant_id: S.restaurant.id, items: [{ name: 'Masala dosa', quantity: 2, price: 90 }, { name: 'Filter coffee', quantity: 1, price: 40 }] },
    });
    S.order = o;
    renderTicket(o);
    renderEta({ phase: 'awaiting_payment_or_restaurant', eta_seconds: null });
    log('Order placed');
    openTracking();
  },
  async pay() {
    await api('POST', '/api/payments/mock/checkout', { token: S.customer.token, body: { order_id: S.order.id } });
    // the provider calls the webhook ~300 ms later; wait for the order to show as paid
    for (let i = 0; i < 20; i++) {
      await sleep(400);
      const o = await api('GET', `/api/orders/${S.order.id}`, { token: S.customer.token });
      if (o.payment_status === 'PAID' || o.timestamps?.paid_at) { S.order.payment_status = 'PAID'; return; }
    }
    throw new Error('The payment webhook has not arrived yet. Try paying again.');
  },
  async accept() {
    await api('POST', `/api/orders/${S.order.id}/status`, { token: S.restaurant.token, body: { status: 'ACCEPTED' } });
  },
  async ready() {
    await api('POST', `/api/orders/${S.order.id}/status`, { token: S.restaurant.token, body: { status: 'READY' } });
    $('offer-text').textContent = 'The dispatcher is looking for the nearest free rider…';
    S.readyAt = Date.now();
    watchOffers();
  },
  async offer() {
    if (!S.offer) throw new Error('No rider has an offer yet. It appears here within a few seconds.');
    const r = S.offer.rider;
    try {
      await api('POST', `/api/riders/${r.id}/offers/${S.offer.offer_id}/accept`, { token: r.token });
    } catch (e) {
      if (e.code === 'OFFER_EXPIRED') { S.offer = null; renderSteps(); throw new Error('That offer timed out after 30 seconds and moved to the next rider. Accept the new one.'); }
      throw e;
    }
    clearInterval(S.offerTimer);
    S.ourRider = r;
    setRiderClass(r, 'ours');
    $('offer-text').textContent = `Rider ${r.label} accepted. Nobody else can take this order now.`;
  },
  async pickup() {
    const r = S.ourRider;
    await drive(r, S.order.pickup);
    await api('POST', `/api/orders/${S.order.id}/status`, { token: r.token, body: { status: 'PICKED_UP' } });
  },
  async deliver() {
    const r = S.ourRider;
    await drive(r, S.order.dropoff);
    await api('POST', `/api/orders/${S.order.id}/status`, { token: r.token, body: { status: 'DELIVERED' } });
    toast('Delivered. Ask support about the order, or start over.');
  },
};

async function runStep(name) {
  const i = STEPS.indexOf(name);
  if (i !== S.step || S.busy) return;
  S.busy = true; renderSteps();
  try {
    await actions[name]();
    S.step++;
  } catch (e) {
    toast(e.message, true);
    throw e;
  } finally {
    S.busy = false; renderSteps();
  }
}

async function runAll() {
  S.auto = true; renderSteps();
  try {
    while (S.step < STEPS.length) {
      const name = STEPS[S.step];
      if (name === 'offer') { // wait for the dispatcher to choose a rider
        const t0 = Date.now();
        while (!S.offer) { if (Date.now() - t0 > 100000) throw new Error('No rider received an offer within a minute.'); await sleep(300); }
        await sleep(900);
      }
      await runStep(name);
      await sleep(name === 'setup' ? 900 : 600);
    }
  } catch { /* toast already shown */ } finally { S.auto = false; renderSteps(); }
}

function reset() {
  if (S.es) S.es.close();
  clearInterval(S.idleTimer); clearInterval(S.offerTimer);
  [kitchenMk, homeMk, routeLine, ...S.riders.map((r) => r.marker)].forEach((m) => m && m.remove());
  kitchenMk = homeMk = routeLine = null;
  Object.assign(S, { actors: null, customer: null, restaurant: null, riders: [], order: null, es: null, offer: null, ourRider: null, step: 0, busy: false, auto: false });
  $('r-meta').textContent = 'No order yet';
  $('r-items').innerHTML = '<p class="r-empty">Set up the city and place an order to print a ticket.</p>';
  $('r-stub').hidden = true; $('r-log').innerHTML = ''; $('answer').innerHTML = '';
  $('offer-text').textContent = 'Waiting for the food to be ready.';
  $('steps').querySelector('[data-action="pay"]').textContent = 'Pay';
  map.setView([BLR.lat, BLR.lng], 12);
  renderSteps();
}

// ---------------------------------------------------------------- support
async function ask(q) {
  if (!S.customer) { toast('Set up the city and place an order first, then ask about it.', true); return; }
  const out = $('answer');
  out.innerHTML = '<p class="how">Looking up your order…</p>';
  try {
    const a = await api('POST', '/api/support/ask', { token: S.customer.token, body: { question: q, ...(S.order ? { order_id: S.order.id } : {}) } });
    const tools = (a.tool_calls || []).map((t) => t.name || t.tool || t).join(', ');
    out.innerHTML = `<p></p><p class="how"></p>`;
    out.children[0].textContent = a.answer;
    out.children[1].textContent = `${a.mode === 'llm' ? 'Answered by Claude' : 'Answered by the rule-based agent'}${tools ? ` using ${tools}` : ''}${a.delay?.reason ? `. Delay reason: ${a.delay.reason}` : ''}.`;
  } catch (e) { out.innerHTML = ''; toast(e.message, true); }
}

// ---------------------------------------------------------------- wire up
document.querySelectorAll('#steps button').forEach((b) => b.addEventListener('click', () => runStep(b.dataset.action).catch(() => {})));
$('btn-auto').addEventListener('click', runAll);
$('btn-reset').addEventListener('click', reset);
document.querySelectorAll('.chip').forEach((c) => c.addEventListener('click', () => ask(c.dataset.q)));
$('support-form').addEventListener('submit', (e) => { e.preventDefault(); const q = $('support-q').value.trim(); if (q) ask(q); });

(async function health() {
  const el = $('api-status');
  try {
    const r = await fetch(`${API}/health`);
    if (!r.ok) throw new Error();
    el.classList.add('ok'); $('api-text').textContent = `Live backend: ${new URL(API).host}`;
  } catch {
    el.classList.add('bad'); $('api-text').textContent = 'Backend unreachable';
  }
})();
renderSteps();
