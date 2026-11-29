import { Pool } from '@neondatabase/serverless';
import { Buffer } from 'node:buffer';

/* ---------- utilitários ---------- */
const enc = new TextEncoder();
const hex = (u) => [...u].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
const sha = async (s) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))));
const ITER = 100000; // limite do WebCrypto nos Workers
const kdf = async (pw, salt, it) => {
  const k = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: it }, k, 256));
};
const hashPw = async (pw) => { const s = crypto.getRandomValues(new Uint8Array(16)); return `pbkdf2$${ITER}$${hex(s)}$${hex(await kdf(pw, s, ITER))}`; };
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; };
const verify = async (pw, st) => { const [, it, s, h] = st.split('$'); return same(await kdf(pw, unhex(s), +it), unhex(h)); };
const DUMMY = 'pbkdf2$100000$00000000000000000000000000000000$' + '0'.repeat(64);

class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
const bad = (m, s = 400) => { throw new HttpError(s, m); };
const str = (v, n, min = 1, max = 120) => { if (typeof v !== 'string') bad(n + ' inválido'); v = v.trim(); if (v.length < min || v.length > max) bad(n + ' inválido'); return v; };
const opt = (v, n, max) => (v == null || v === '' ? '' : str(v, n, 0, max));
const num = (v, n, min, max) => { v = Number(v); if (!Number.isFinite(v) || v < min || v > max) bad(n + ' inválido'); return v; };
const int = (v, n, min, max) => { v = num(v, n, min, max); if (!Number.isInteger(v)) bad(n + ' inválido'); return v; };
const pass = (v) => { if (typeof v !== 'string' || v.length < 8 || v.length > 200) bad('A senha deve ter entre 8 e 200 caracteres'); return v; };
const r2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
const json = (d, s = 200, h = {}) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', ...h } });
const body = async (req) => { const t = await req.text(); if (t.length > 20000) bad('Pedido demasiado grande', 413); try { return JSON.parse(t || '{}'); } catch { bad('JSON inválido'); } };
const getCookie = (req, n) => { const c = (req.headers.get('cookie') || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(n + '=')); return c ? c.slice(n.length + 1) : null; };
const cookie = (v, url, age) => `sid=${v}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${url.protocol === 'https:' ? '; Secure' : ''}`;

function withSec(res, url, isApi) {
  const r = new Response(res.body, res);
  const h = r.headers;
  h.set('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('X-Frame-Options', 'DENY');
  h.set('Referrer-Policy', 'no-referrer');
  h.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (url.protocol === 'https:') h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (isApi && !h.has('cache-control')) h.set('Cache-Control', 'no-store');
  return r;
}

async function tx(pool, fn) {
  const cl = await pool.connect();
  try {
    await cl.query('BEGIN');
    const r = await fn((t, a = []) => cl.query(t, a).then((x) => x.rows));
    await cl.query('COMMIT');
    return r;
  } catch (e) { try { await cl.query('ROLLBACK'); } catch {} throw e; } finally { cl.release(); }
}

/* ---------- regras de negócio (sempre no servidor) ---------- */
const BAL = `select (coalesce((select sum(s.bonus - coalesce(rb.v,0) - s.used) from sales s
  left join (select sale_id, sum(bonus_reversed) v from sale_returns group by sale_id) rb on rb.sale_id = s.id
  where s.status = 'ativa' and s.client_id = $1),0) + coalesce((select sum(amount) from bonus_events where client_id = $1),0))::float8 bal`;
async function periodStart(t, mode) {
  if (mode === 'venda') return null;
  return (await t("select (date_trunc($1, now() at time zone 'Africa/Maputo') at time zone 'Africa/Maputo') as t", [mode === 'mes' ? 'month' : 'year']))[0].t;
}
async function accMap(t, start, cid) {
  const a = await t(`select s.client_id cid, sum(si.qty)::int n from sales s join sale_items si on si.sale_id = s.id
    where s.status = 'ativa' and s.client_id is not null and s.created_at >= $1 and ($2::int is null or s.client_id = $2) group by 1`, [start, cid || null]);
  const b = await t(`select s.client_id cid, sum(ri.qty)::int n from sale_return_items ri join sale_items si on si.id = ri.sale_item_id join sales s on s.id = si.sale_id
    where s.status = 'ativa' and s.client_id is not null and s.created_at >= $1 and ($2::int is null or s.client_id = $2) group by 1`, [start, cid || null]);
  const m = new Map(a.map((x) => [x.cid, x.n]));
  b.forEach((x) => m.set(x.cid, (m.get(x.cid) || 0) - x.n));
  return m;
}
const audit = (c, text) => c.q('insert into audit_log(user_id,text) values($1,$2)', [c.user ? c.user.id : null, String(text).slice(0, 300)]);
const uniq = (e, m) => { if (e && e.code === '23505') bad(m, 409); throw e; };
const PERMS = ['produtos', 'devolucoes', 'relatorios', 'bonus', 'empresa'];
const can = (u, p) => u.role === 'dono' || (u.role === 'vendedor' && (u.perms || []).includes(p));
const permList = (v) => { if (v == null) return []; if (!Array.isArray(v) || v.some((x) => !PERMS.includes(x))) bad('Permissões inválidas'); return [...new Set(v)]; };
const CODE = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const genPass = () => Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => CODE[b % 32]).join('');
async function accessUser(t, cid) {
  const c = (await t('select id, code from clients where id = $1', [cid]))[0];
  const alt = 'c' + String(c.id).padStart(5, '0');
  let u = c.code.toLowerCase().replace(/[^a-z0-9._-]/g, '');
  if (u.length < 3 || u.length > 32 || (await t('select 1 as x from users where username = $1', [u]))[0]) u = alt;
  return u;
}
const refCode = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => CODE[b % 32]).join('');
const parseItems = (arr) => {
  if (!Array.isArray(arr) || !arr.length || arr.length > 100) bad('Itens inválidos');
  const items = arr.map((i) => ({ pid: int(i.pid, 'Produto', 1, 2147483647), qty: int(i.qty, 'Quantidade', 1, 100000) }));
  if (new Set(items.map((i) => i.pid)).size !== items.length) bad('Produto repetido');
  return items;
};
async function priceLines(t, items) {
  const prods = await t('select id, name, price::float8 price from products where id = any($1::int[]) and active', [items.map((i) => i.pid)]);
  if (prods.length !== items.length) bad('Produto não encontrado', 404);
  return items.map((i) => { const p = prods.find((x) => x.id === i.pid); return { ...i, name: p.name, price: p.price }; });
}
async function makeSale(t, user, cid, items, useCredit) {
  const st = (await t('select bonus_mode m, ref_pct::float8 rp, ref_first::float8 rf from settings'))[0];
  let cl = null;
  if (cid) { cl = (await t('select id, referrer_id rid from clients where id = $1 for update', [cid]))[0]; if (!cl) bad('Cliente não encontrado', 404); }
  const lines = await priceLines(t, items);
  const sub = r2(lines.reduce((a, l) => a + r2(l.qty * l.price), 0));
  const boxes = lines.reduce((a, l) => a + l.qty, 0);
  let pct = 0, used = 0;
  if (cid) {
    const start = await periodStart(t, st.m);
    const acc = start ? (await accMap(t, start, cid)).get(cid) || 0 : 0;
    const tr = (await t('select pct::float8 pct from bonus_tiers where min_qty <= $1 order by min_qty desc limit 1', [acc + boxes]))[0];
    pct = tr ? tr.pct : 0;
    if (useCredit) used = Math.max(0, Math.min(r2((await t(BAL, [cid]))[0].bal), sub));
  }
  const bonus = cid ? r2(sub * pct / 100) : 0;
  const sid = (await t('insert into sales(user_id,client_id,pct,sub,bonus,used,total) values($1,$2,$3,$4,$5,$6,$7) returning id', [user.id, cid, pct, sub, bonus, used, r2(sub - used)]))[0].id;
  for (const l of lines) await t('insert into sale_items(sale_id,product_id,name,qty,price) values($1,$2,$3,$4,$5)', [sid, l.pid, l.name, l.qty, l.price]);
  if (cl && cl.rid) {
    const amt = r2(sub * st.rp / 100);
    if (amt > 0) await t("insert into bonus_events(client_id,sale_id,kind,amount) values($1,$2,'indicacao',$3)", [cl.rid, sid, amt]);
    if (st.rf > 0 && !(await t("select 1 as x from sales where client_id = $1 and status = 'ativa' and id <> $2 limit 1", [cid, sid]))[0])
      await t("insert into bonus_events(client_id,sale_id,kind,amount) values($1,$2,'primeira',$3)", [cl.rid, sid, st.rf]);
  }
  await t('insert into audit_log(user_id,text) values($1,$2)', [user.id, `Venda n.º ${sid} de ${r2(sub - used)} MT`]);
  return sid;
}
async function getOrder(t, c, id) {
  const o = (await t('select id, client_id cid, status from orders where id = $1 for update', [id]))[0];
  if (!o || (c.user.role === 'cliente' && o.cid !== c.user.cid)) bad('Pedido não encontrado', 404);
  if (o.status !== 'pendente') bad('O pedido já foi tratado', 409);
  return o;
}


/* ---------- sessões ---------- */
async function startSession(q, uid, url) {
  const tok = hex(crypto.getRandomValues(new Uint8Array(32)));
  await q("insert into sessions(token_hash,user_id,expires_at) values($1,$2,now() + interval '12 hours')", [await sha(tok), uid]);
  return cookie(tok, url, 43200);
}
async function sessionUser(req, q) {
  const t = getCookie(req, 'sid');
  if (!t || !/^[0-9a-f]{64}$/.test(t)) return null;
  const h = await sha(t);
  const r = await q('select u.id, u.name, u.username as "user", u.role, u.permissions as perms, u.client_id as cid from sessions s join users u on u.id = s.user_id where s.token_hash = $1 and s.expires_at > now() and u.active', [h]);
  if (!r[0]) return null;
  await q("update sessions set expires_at = now() + interval '12 hours' where token_hash = $1", [h]);
  return { ...r[0], h };
}

/* ---------- rotas ---------- */
const routes = [];
const route = (m, p, auth, fn) => routes.push({ m, auth, fn, re: new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$') });

route('GET', '/api/session', null, async (c) => {
  const n = (await c.q('select count(*)::int n from users'))[0].n;
  const st = (await c.q('select company from settings'))[0];
  const user = await sessionUser(c.req, c.q);
  return json({ setup: n === 0, co: st ? st.company : '', user: user ? { id: user.id, name: user.name, user: user.user, role: user.role, perms: user.perms, cid: user.cid } : null });
});

route('POST', '/api/setup', null, async (c) => {
  const b = await body(c.req);
  const co = str(b.co, 'Empresa'), ph = opt(b.ph, 'Telefone', 40), ad = opt(b.ad, 'Morada', 160), nuit = opt(b.nuit, 'NUIT', 30);
  const name = str(b.name, 'Nome', 1, 80), user = str(b.user, 'Utilizador', 3, 32).toLowerCase();
  if (!/^[a-z0-9._-]{3,32}$/.test(user)) bad('Utilizador: use 3 a 32 letras minúsculas, números, ponto, hífen ou _');
  const pw = pass(b.pass);
  const hash = await hashPw(pw);
  const id = await tx(c.pool, async (t) => {
    await t('select pg_advisory_xact_lock(42)');
    if ((await t('select count(*)::int n from users'))[0].n) bad('Sistema já configurado', 409);
    await t('insert into settings(company,phone,address,nuit) values($1,$2,$3,$4)', [co, ph, ad, nuit]);
    const r = await t("insert into users(name,username,pass_hash,role) values($1,$2,$3,'dono') returning id", [name, user, hash]);
    await t('insert into audit_log(user_id,text) values($1,$2)', [r[0].id, 'Sistema configurado']);
    return r[0].id;
  });
  return json({ ok: true }, 200, { 'set-cookie': await startSession(c.q, id, c.url) });
});

route('POST', '/api/login', null, async (c) => {
  const b = await body(c.req);
  const user = str(b.user, 'Utilizador', 1, 40).toLowerCase();
  if (typeof b.pass !== 'string' || b.pass.length > 200) bad('Dados inválidos');
  const ip = c.req.headers.get('cf-connecting-ip') || 'local';
  const n = (await c.q("select count(*) filter (where username = $1)::int a, count(*) filter (where ip = $2)::int b from login_attempts where created_at > now() - interval '15 minutes'", [user, ip]))[0];
  if (n.a >= 5 || n.b >= 30) bad('Demasiadas tentativas. Tente novamente em 15 minutos.', 429);
  const u = (await c.q('select id, pass_hash, active from users where username = $1', [user]))[0];
  const ok = await verify(b.pass, u ? u.pass_hash : DUMMY);
  if (!u || !u.active || !ok) {
    await c.q('insert into login_attempts(username, ip) values($1,$2)', [user, ip]);
    bad('Utilizador ou senha incorretos', 401);
  }
  await c.q('delete from login_attempts where username = $1 or created_at < now() - interval \'1 day\'', [user]);
  await c.q('delete from sessions where expires_at < now()');
  return json({ ok: true }, 200, { 'set-cookie': await startSession(c.q, u.id, c.url) });
});

route('POST', '/api/logout', 'any', async (c) => {
  await c.q('delete from sessions where token_hash = $1', [c.user.h]);
  return json({ ok: true }, 200, { 'set-cookie': cookie('', c.url, 0) });
});

route('POST', '/api/password', 'any', async (c) => {
  const b = await body(c.req);
  const u = (await c.q('select pass_hash from users where id = $1', [c.user.id]))[0];
  if (typeof b.old !== 'string' || !(await verify(b.old, u.pass_hash))) bad('Senha atual incorreta', 403);
  await c.q('update users set pass_hash = $2 where id = $1', [c.user.id, await hashPw(pass(b.pass))]);
  await c.q('delete from sessions where user_id = $1 and token_hash <> $2', [c.user.id, c.user.h]);
  await audit(c, 'Mudou a própria senha');
  return json({ ok: true });
});

route('GET', '/api/state', 'any', async (c) => {
  const u = c.user, isCli = u.role === 'cliente', owner = u.role === 'dono', all = can(u, 'relatorios'), cid = u.cid || 0;
  const st = (await c.q('select company co, phone ph, address ad, nuit, bonus_mode mode, ref_pct::float8 rp, ref_first::float8 rf, email em, map_url mp from settings'))[0];
  const users = (await c.q("select id, name, username, role, active \"on\", permissions perms from users where role <> 'cliente' order by id"))
    .map((x) => ({ id: x.id, name: x.name, user: owner ? x.username : '', role: x.role, on: x.on, perms: owner ? x.perms : [] }));
  const products = await c.q('select id, code, name, price::float8 price from products where active order by name');
  const tiers = await c.q('select min_qty "min", pct::float8 pct from bonus_tiers order by min_qty');
  const start = await periodStart(c.q, st.mode);
  const acc = start ? await accMap(c.q, start, isCli ? cid : null) : new Map();
  const clients = await c.q(`select c.id, c.code, c.name, c.phone, c.nuit, c.address, c.ref_code rc, c.referrer_id rid,
      (select username from users x where x.client_id = c.id) acu, (coalesce(b.bal,0) + coalesce(e.v,0))::float8 bal from clients c
    left join (select s.client_id, sum(s.bonus - coalesce(rb.v,0) - s.used) bal from sales s
      left join (select sale_id, sum(bonus_reversed) v from sale_returns group by sale_id) rb on rb.sale_id = s.id
      where s.status = 'ativa' and s.client_id is not null group by s.client_id) b on b.client_id = c.id
    left join (select client_id, sum(amount) v from bonus_events group by client_id) e on e.client_id = c.id
    where ($1::boolean is false or c.id = $2) order by c.name`, [isCli, cid]);
  clients.forEach((x) => { x.acc = acc.get(x.id) || 0; });
  const refs = isCli ? await c.q(`select c.id, c.name, (extract(epoch from c.created_at)*1000)::float8 d,
      coalesce((select sum(s.total) from sales s where s.client_id = c.id and s.status = 'ativa'),0)::float8 bought,
      coalesce((select sum(e.amount) from bonus_events e join sales s on s.id = e.sale_id where e.client_id = $1 and s.client_id = c.id),0)::float8 earned
      from clients c where c.referrer_id = $1 order by c.id`, [cid]) : [];
  const sales = await c.q(`select * from (select s.id "no", (extract(epoch from s.created_at)*1000)::float8 d, s.user_id uid, coalesce(s.client_id,0) cid,
      s.pct::float8 pct, s.sub::float8 sub, s.bonus::float8 bonus, s.used::float8 used, s.total::float8 total, (s.status = 'ativa') ok,
      (extract(epoch from s.cancelled_at)*1000)::float8 cd from sales s
      where (case when $4::boolean then s.client_id = $3 when $1::boolean then true else s.user_id = $2 end) order by s.id desc limit 3000) x order by "no"`, [all, u.id, cid, isCli]);
  const ids = sales.map((s) => s.no);
  const items = await c.q('select sale_id, product_id pid, name, qty, price::float8 price from sale_items where sale_id = any($1::int[]) order by id', [ids]);
  const rets = await c.q('select r.id, r.sale_id, r.user_id u, (extract(epoch from r.created_at)*1000)::float8 d from sale_returns r where r.sale_id = any($1::int[]) order by r.id', [ids]);
  const ritems = await c.q('select ri.return_id, si.product_id pid, ri.qty from sale_return_items ri join sale_items si on si.id = ri.sale_item_id where ri.return_id = any($1::int[])', [rets.map((r) => r.id)]);
  const bySale = new Map(sales.map((s) => [s.no, s]));
  sales.forEach((s) => { s.items = []; s.returns = []; });
  items.forEach((i) => bySale.get(i.sale_id).items.push({ pid: i.pid, name: i.name, qty: i.qty, price: i.price }));
  const byRet = new Map(rets.map((r) => [r.id, { d: r.d, u: r.u, items: [] }]));
  rets.forEach((r) => bySale.get(r.sale_id).returns.push(byRet.get(r.id)));
  ritems.forEach((i) => byRet.get(i.return_id).items.push({ pid: i.pid, qty: i.qty }));
  const bev = await c.q("select (extract(epoch from created_at)*1000)::float8 d, client_id c, sale_id sn, amount::float8 v, kind k from bonus_events where ($1::boolean is false or client_id = $2) order by id", [isCli, cid]);
  const orders = await c.q(`select o.id, o.client_id cid, o.status st, o.address ad, o.note nt, (extract(epoch from o.created_at)*1000)::float8 d, o.sale_id sn, o.use_bonus ub
    from orders o where ($1::boolean is false or o.client_id = $2) order by o.id desc limit 300`, [isCli, cid]);
  const oi = await c.q('select order_id, product_id pid, name, qty, price::float8 price from order_items where order_id = any($1::int[]) order by id', [orders.map((o) => o.id)]);
  const byO = new Map(orders.map((o) => [o.id, o]));
  orders.forEach((o) => { o.items = []; });
  oi.forEach((i) => byO.get(i.order_id).items.push({ pid: i.pid, name: i.name, qty: i.qty, price: i.price }));
  const log = owner ? (await c.q('select (extract(epoch from created_at)*1000)::float8 d, user_id u, text t from audit_log order by id desc limit 500')).reverse() : [];
  const imgs = {};
  (await c.q('select kind || ref_id::text k, extract(epoch from updated_at)::int v from images')).forEach((i) => { imgs[i.k] = i.v; });
  return json({ ...st, users, products, clients, refs, tiers, sales, bev, orders, entries: [], log, imgs });
});

route('POST', '/api/users', 'dono', async (c) => {
  const b = await body(c.req);
  const name = str(b.name, 'Nome', 1, 80), user = str(b.user, 'Utilizador', 3, 32).toLowerCase();
  if (!/^[a-z0-9._-]{3,32}$/.test(user)) bad('Utilizador: use 3 a 32 letras minúsculas, números, ponto, hífen ou _');
  const hash = await hashPw(pass(b.pass)), perms = permList(b.perms);
  try {
    const r = await c.q("insert into users(name,username,pass_hash,role,permissions) values($1,$2,$3,'vendedor',$4) returning id", [name, user, hash, perms]);
    await audit(c, 'Criou o membro ' + name);
    return json({ id: r[0].id });
  } catch (e) { uniq(e, 'Utilizador já existe'); }
});
route('PUT', '/api/users/:id', 'dono', async (c) => {
  const id = int(c.params.id, 'Utilizador', 1, 2147483647), b = await body(c.req);
  const name = str(b.name, 'Nome', 1, 80), perms = permList(b.perms);
  const r = await c.q("update users set name = $2, permissions = $3 where id = $1 and role = 'vendedor' returning name", [id, name, perms]);
  if (!r[0]) bad('Membro não encontrado', 404);
  await audit(c, 'Alterou os dados e permissões de ' + name);
  return json({ ok: true });
});
route('PUT', '/api/users/:id/password', 'dono', async (c) => {
  const id = int(c.params.id, 'Utilizador', 1, 2147483647), b = await body(c.req);
  const r = await c.q('update users set pass_hash = $2 where id = $1 returning name', [id, await hashPw(pass(b.pass))]);
  if (!r[0]) bad('Utilizador não encontrado', 404);
  await c.q('delete from sessions where user_id = $1', [id]);
  await audit(c, 'Redefiniu a senha de ' + r[0].name);
  return json({ ok: true });
});
route('PUT', '/api/users/:id/active', 'dono', async (c) => {
  const id = int(c.params.id, 'Utilizador', 1, 2147483647), b = await body(c.req);
  const r = await c.q("update users set active = $2 where id = $1 and role <> 'dono' returning name", [id, b.on === true]);
  if (!r[0]) bad('Utilizador não encontrado', 404);
  if (b.on !== true) await c.q('delete from sessions where user_id = $1', [id]);
  await audit(c, (b.on === true ? 'Ativou ' : 'Desativou ') + r[0].name);
  return json({ ok: true });
});

route('POST', '/api/products', 'p:produtos', async (c) => {
  const b = await body(c.req);
  const code = str(b.code, 'Código', 1, 40), name = str(b.name, 'Nome'), price = r2(num(b.price, 'Preço', 0, 1e9));
  try {
    const r = await c.q('insert into products(code,name,price) values($1,$2,$3) returning id', [code, name, price]);
    await audit(c, `Cadastrou o produto ${name} (${price} MT por caixa)`);
    return json({ id: r[0].id });
  } catch (e) { uniq(e, 'Código já existe'); }
});
route('PUT', '/api/products/:id', 'p:produtos', async (c) => {
  const id = int(c.params.id, 'Produto', 1, 2147483647), b = await body(c.req);
  const code = str(b.code, 'Código', 1, 40), name = str(b.name, 'Nome'), price = r2(num(b.price, 'Preço', 0, 1e9)), fix = b.mode === 'fix';
  try {
    await tx(c.pool, async (t) => {
      const old = (await t('select price::float8 p from products where id = $1 for update', [id]))[0];
      if (!old) bad('Produto não encontrado', 404);
      await t('update products set code = $2, name = $3, price = $4 where id = $1', [id, code, name, price]);
      if (fix) {
        await t('update sale_items set price = $2 where product_id = $1', [id, price]);
        await t(`update sales s set sub = x.sub, bonus = round(x.sub * s.pct / 100, 2), used = least(s.used, x.sub), total = x.sub - least(s.used, x.sub)
          from (select sale_id, sum(qty * price) sub from sale_items where sale_id in (select sale_id from sale_items where product_id = $1) group by sale_id) x
          where x.sale_id = s.id`, [id]);
      }
      await t('insert into audit_log(user_id,text) values($1,$2)', [c.user.id, `${fix ? 'Corrigiu' : 'Alterou'} ${name}: ${old.p} para ${price} MT`]);
    });
  } catch (e) { uniq(e, 'Código já existe'); }
  return json({ id });
});

route('GET', '/api/ref/:code', null, async (c) => {
  const r = (await c.q('select c.name, s.company co from clients c, settings s where c.ref_code = $1', [String(c.params.code).toUpperCase().slice(0, 12)]))[0];
  if (!r) bad('Convite inválido', 404);
  return json({ from: r.name.split(' ')[0], co: r.co });
});
route('POST', '/api/register', null, async (c) => {
  const b = await body(c.req);
  const ip = c.req.headers.get('cf-connecting-ip') || 'local';
  if ((await c.q("select count(*)::int n from login_attempts where username = 'register' and ip = $1 and created_at > now() - interval '1 hour'", [ip]))[0].n >= 10) bad('Demasiadas tentativas. Tente mais tarde.', 429);
  await c.q("insert into login_attempts(username, ip) values('register', $1)", [ip]);
  const ref = str(b.ref, 'Convite', 4, 12).toUpperCase(), name = str(b.name, 'Nome'), phone = opt(b.phone, 'Telefone', 40), address = opt(b.address, 'Morada', 200);
  const pw = genPass(), hash = await hashPw(pw);
  const r = await tx(c.pool, async (t) => {
    const rf = (await t('select id from clients where ref_code = $1', [ref]))[0];
    if (!rf) bad('Convite inválido', 404);
    const cid = (await t('insert into clients(code,name,phone,address,referrer_id,ref_code) values($1,$2,$3,$4,$5,$6) returning id', ['tmp' + refCode(), name, phone, address, rf.id, refCode()]))[0].id;
    await t("update clients set code = 'R' || lpad(id::text, 4, '0') where id = $1", [cid]);
    const un = await accessUser(t, cid);
    const id = (await t("insert into users(name,username,pass_hash,role,client_id) values($1,$2,$3,'cliente',$4) returning id", [name, un, hash, cid]))[0].id;
    await t('insert into audit_log(user_id,text) values($1,$2)', [id, 'Novo cliente por convite: ' + name]);
    return { id, un };
  });
  return json({ ok: true, access: { user: r.un.toUpperCase(), pass: pw } }, 200, { 'set-cookie': await startSession(c.q, r.id, c.url) });
});

route('POST', '/api/clients', 'staff', async (c) => {
  const b = await body(c.req);
  const code = str(b.code, 'Código', 1, 40), name = str(b.name, 'Nome'), phone = opt(b.phone, 'Telefone', 40), nuit = opt(b.nuit, 'NUIT', 30), address = opt(b.address, 'Morada', 200);
  const rid = b.referrerId ? int(b.referrerId, 'Indicador', 1, 2147483647) : null;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await c.q('insert into clients(code,name,phone,nuit,address,referrer_id,ref_code) values($1,$2,$3,$4,$5,$6,$7) returning id', [code, name, phone, nuit, address, rid, refCode()]);
      await audit(c, 'Cadastrou o cliente ' + name);
      return json({ id: r[0].id });
    } catch (e) { if (e.code === '23505' && /ref_code/.test(e.constraint || '')) continue; uniq(e, 'Código de cliente já existe'); }
  }
  bad('Tente novamente', 500);
});
route('PUT', '/api/clients/:id', 'staff', async (c) => {
  const id = int(c.params.id, 'Cliente', 1, 2147483647), b = await body(c.req);
  const name = str(b.name, 'Nome'), phone = opt(b.phone, 'Telefone', 40), nuit = opt(b.nuit, 'NUIT', 30), address = opt(b.address, 'Morada', 200);
  const rid = b.referrerId ? int(b.referrerId, 'Indicador', 1, 2147483647) : null;
  if (rid === id) bad('Um cliente não pode indicar-se a si mesmo');
  const r = await c.q('update clients set name = $2, phone = $3, nuit = $4, address = $5, referrer_id = $6 where id = $1 returning id', [id, name, phone, nuit, address, rid]);
  if (!r[0]) bad('Cliente não encontrado', 404);
  await audit(c, 'Atualizou o cliente ' + name);
  return json({ id });
});
route('POST', '/api/clients/:id/access', 'staff', async (c) => {
  const id = int(c.params.id, 'Cliente', 1, 2147483647), pw = genPass(), hash = await hashPw(pw);
  let un;
  try {
    un = await tx(c.pool, async (t) => {
      const cl = (await t('select name from clients where id = $1', [id]))[0];
      if (!cl) bad('Cliente não encontrado', 404);
      const u = await accessUser(t, id);
      await t("insert into users(name,username,pass_hash,role,client_id) values($1,$2,$3,'cliente',$4)", [cl.name, u, hash, id]);
      return u;
    });
  } catch (e) { uniq(e, 'O cliente já tem acesso'); }
  await audit(c, 'Criou o acesso do cliente n.º ' + id);
  return json({ user: un.toUpperCase(), pass: pw });
});
route('POST', '/api/clients/:id/password', 'staff', async (c) => {
  const id = int(c.params.id, 'Cliente', 1, 2147483647), pw = genPass();
  const r = await c.q('update users set pass_hash = $2 where client_id = $1 returning id, username', [id, await hashPw(pw)]);
  if (!r[0]) bad('O cliente ainda não tem acesso', 404);
  await c.q('delete from sessions where user_id = $1', [r[0].id]);
  await audit(c, 'Gerou novo código de acesso do cliente n.º ' + id);
  return json({ user: r[0].username.toUpperCase(), pass: pw });
});

route('PUT', '/api/tiers', 'p:bonus', async (c) => {
  const b = await body(c.req);
  if (!Array.isArray(b.tiers) || b.tiers.length > 50) bad('Escalões inválidos');
  const L = b.tiers.map((t) => ({ min: int(t.min, 'Quantidade', 1, 1000000), pct: r2(num(t.pct, 'Percentagem', 0, 100)) }));
  if (new Set(L.map((t) => t.min)).size !== L.length) bad('Quantidades repetidas');
  await tx(c.pool, async (t) => {
    await t('delete from bonus_tiers');
    for (const x of L) await t('insert into bonus_tiers(min_qty,pct) values($1,$2)', [x.min, x.pct]);
    await t('insert into audit_log(user_id,text) values($1,$2)', [c.user.id, 'Atualizou os escalões de bónus']);
  });
  return json({ ok: true });
});
route('PUT', '/api/settings', 'staff', async (c) => {
  const ce = can(c.user, 'empresa'), cb = can(c.user, 'bonus');
  if (!ce && !cb) bad('Sem permissão', 403);
  const b = await body(c.req);
  const v = (await c.q('select company co, phone ph, address ad, nuit, bonus_mode mode, ref_pct::float8 rp, ref_first::float8 rf, email em, map_url mp from settings'))[0];
  if (ce) { v.co = str(b.co, 'Empresa'); v.ph = opt(b.ph, 'Telefone', 40); v.ad = opt(b.ad, 'Morada', 160); v.nuit = opt(b.nuit, 'NUIT', 30); v.em = opt(b.em, 'Email', 120); v.mp = opt(b.mp, 'Link do mapa', 500); if (v.mp && !/^https?:\/\//i.test(v.mp)) bad('O link do mapa deve começar por https://'); }
  if (cb) {
    if (!['venda', 'mes', 'ano'].includes(b.mode)) bad('Modo inválido');
    v.mode = b.mode; v.rp = r2(num(b.rp, 'Percentagem', 0, 100)); v.rf = r2(num(b.rf, 'Bónus', 0, 10000000));
  }
  await c.q('update settings set company = $1, phone = $2, address = $3, nuit = $4, bonus_mode = $5, ref_pct = $6, ref_first = $7, email = $8, map_url = $9', [v.co, v.ph, v.ad, v.nuit, v.mode, v.rp, v.rf, v.em, v.mp]);
  await audit(c, 'Atualizou as definições');
  return json({ ok: true });
});

route('POST', '/api/sales', 'staff', async (c) => {
  const b = await body(c.req);
  const cid = b.cid ? int(b.cid, 'Cliente', 1, 2147483647) : null, items = parseItems(b.items);
  const no = await tx(c.pool, (t) => makeSale(t, c.user, cid, items, b.useCredit === true));
  return json({ no });
});

route('POST', '/api/orders', 'any', async (c) => {
  const b = await body(c.req), isCli = c.user.role === 'cliente';
  const cid = isCli ? c.user.cid : int(b.cid, 'Cliente', 1, 2147483647), items = parseItems(b.items);
  const address = opt(b.address, 'Endereço', 200), note = opt(b.note, 'Nota', 300);
  const id = await tx(c.pool, async (t) => {
    if (!(await t('select id from clients where id = $1', [cid]))[0]) bad('Cliente não encontrado', 404);
    const lines = await priceLines(t, items);
    const o = (await t('insert into orders(client_id,created_by,address,note,use_bonus) values($1,$2,$3,$4,$5) returning id', [cid, c.user.id, address, note, b.useBonus === true]))[0].id;
    for (const l of lines) await t('insert into order_items(order_id,product_id,name,qty,price) values($1,$2,$3,$4,$5)', [o, l.pid, l.name, l.qty, l.price]);
    await t('insert into audit_log(user_id,text) values($1,$2)', [c.user.id, `Pedido n.º ${o} registado`]);
    return o;
  });
  return json({ id });
});
route('PUT', '/api/orders/:id', 'any', async (c) => {
  const id = int(c.params.id, 'Pedido', 1, 2147483647), b = await body(c.req), items = parseItems(b.items);
  const address = opt(b.address, 'Endereço', 200), note = opt(b.note, 'Nota', 300);
  await tx(c.pool, async (t) => {
    await getOrder(t, c, id);
    const lines = await priceLines(t, items);
    await t('update orders set address = $2, note = $3, use_bonus = $4 where id = $1', [id, address, note, b.useBonus === true]);
    await t('delete from order_items where order_id = $1', [id]);
    for (const l of lines) await t('insert into order_items(order_id,product_id,name,qty,price) values($1,$2,$3,$4,$5)', [id, l.pid, l.name, l.qty, l.price]);
    await t('insert into audit_log(user_id,text) values($1,$2)', [c.user.id, `Pedido n.º ${id} alterado`]);
  });
  return json({ id });
});
route('POST', '/api/orders/:id/cancel', 'any', async (c) => {
  const id = int(c.params.id, 'Pedido', 1, 2147483647);
  await tx(c.pool, async (t) => {
    await getOrder(t, c, id);
    await t("update orders set status = 'cancelado' where id = $1", [id]);
    await t('insert into audit_log(user_id,text) values($1,$2)', [c.user.id, `Pedido n.º ${id} cancelado`]);
  });
  return json({ ok: true });
});
route('POST', '/api/orders/:id/sale', 'staff', async (c) => {
  const id = int(c.params.id, 'Pedido', 1, 2147483647), b = await body(c.req);
  const no = await tx(c.pool, async (t) => {
    const o = await getOrder(t, c, id);
    const items = (await t('select product_id pid, qty from order_items where order_id = $1', [id])).map((i) => ({ pid: i.pid, qty: i.qty }));
    const s = await makeSale(t, c.user, o.cid, items, b.useCredit === true);
    await t("update orders set status = 'concluido', sale_id = $2 where id = $1", [id, s]);
    return s;
  });
  return json({ no });
});

route('POST', '/api/sales/:no/cancel', 'p:devolucoes', async (c) => {
  const no = int(c.params.no, 'Venda', 1, 2147483647);
  await tx(c.pool, async (t) => {
    const r = await t("update sales set status = 'anulada', cancelled_at = now() where id = $1 and status = 'ativa' returning id", [no]);
    if (!r[0]) bad('Venda não encontrada ou já anulada', 409);
    const ev = await t('select client_id, sum(amount)::float8 v from bonus_events where sale_id = $1 group by client_id having sum(amount) <> 0', [no]);
    for (const e of ev) await t("insert into bonus_events(client_id,sale_id,kind,amount) values($1,$2,'ajuste',$3)", [e.client_id, no, -e.v]);
    await t('insert into audit_log(user_id,text) values($1,$2)', [c.user.id, 'Anulou a venda n.º ' + no]);
  });
  return json({ ok: true });
});

route('POST', '/api/sales/:no/returns', 'p:devolucoes', async (c) => {
  const no = int(c.params.no, 'Venda', 1, 2147483647), b = await body(c.req);
  const L = parseItems(b.items);
  await tx(c.pool, async (t) => {
    const s = (await t('select pct::float8 pct, sub::float8 sub, status from sales where id = $1 for update', [no]))[0];
    if (!s) bad('Venda não encontrada', 404);
    if (s.status !== 'ativa') bad('Venda anulada', 409);
    const si = await t(`select si.id, si.product_id pid, si.qty, si.price::float8 price,
      coalesce((select sum(ri.qty) from sale_return_items ri where ri.sale_item_id = si.id),0)::int ret from sale_items si where si.sale_id = $1`, [no]);
    let value = 0;
    const rows = L.map((i) => {
      const l = si.find((x) => x.pid === i.pid);
      if (!l || i.qty > l.qty - l.ret) bad('Quantidade acima do vendido');
      value += r2(i.qty * l.price);
      return { id: l.id, qty: i.qty };
    });
    value = r2(value);
    const r = (await t('insert into sale_returns(sale_id,user_id,value,bonus_reversed) values($1,$2,$3,$4) returning id', [no, c.user.id, value, r2(value * s.pct / 100)]))[0].id;
    for (const x of rows) await t('insert into sale_return_items(return_id,sale_item_id,qty) values($1,$2,$3)', [r, x.id, x.qty]);
    const ev = (await t("select coalesce(sum(amount),0)::float8 v, max(client_id) cid from bonus_events where sale_id = $1 and kind = 'indicacao'", [no]))[0];
    if (ev.v > 0 && s.sub > 0) {
      const amt = r2(ev.v * value / s.sub);
      if (amt > 0) await t("insert into bonus_events(client_id,sale_id,kind,amount) values($1,$2,'ajuste',$3)", [ev.cid, no, -amt]);
    }
    await t('insert into audit_log(user_id,text) values($1,$2)', [c.user.id, `Devolução na venda n.º ${no}: ${value} MT`]);
  });
  return json({ ok: true });
});

/* ---------- imagens em binário (bytea) ---------- */
const sniff = (u) => {
  const s = (...b) => b.every((x, i) => u[i] === x);
  if (s(0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (s(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (s(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (s(0x42, 0x4d)) return 'image/bmp';
  if (s(0x52, 0x49, 0x46, 0x46) && u[8] === 0x57 && u[9] === 0x45 && u[10] === 0x42 && u[11] === 0x50) return 'image/webp';
  return null;
};
route('PUT', '/api/img/:kind/:id', 'staff', async (c) => {
  const kind = c.params.kind;
  if (!['p', 'c', 'u', 'l'].includes(kind)) bad('Tipo inválido');
  if ((kind === 'u' && c.user.role !== 'dono') || (kind === 'p' && !can(c.user, 'produtos')) || (kind === 'l' && !can(c.user, 'empresa'))) bad('Sem permissão', 403);
  const id = int(c.params.id, 'Id', 1, 2147483647);
  const buf = new Uint8Array(await c.req.arrayBuffer());
  if (buf.length === 0 || buf.length > 1500000) bad('Imagem inválida ou acima de 1,5 MB', 413);
  const mime = sniff(buf);
  if (!mime) bad('Formato não suportado (use PNG, JPG, GIF, WEBP ou BMP)', 415);
  await c.q(`insert into images(kind,ref_id,mime,data) values($1,$2,$3,$4)
    on conflict (kind,ref_id) do update set mime = excluded.mime, data = excluded.data, updated_at = now()`, [kind, id, mime, Buffer.from(buf)]);
  return json({ ok: true });
});
route('GET', '/api/img/:kind/:id', 'any', async (c) => {
  const kind = c.params.kind, id = int(c.params.id, 'Id', 1, 2147483647);
  if (!['p', 'c', 'u', 'l'].includes(kind)) bad('Tipo inválido');
  const r = (await c.q('select mime, data from images where kind = $1 and ref_id = $2', [kind, id]))[0];
  if (!r) bad('Sem imagem', 404);
  return new Response(r.data, { headers: { 'content-type': r.mime, 'cache-control': 'private, max-age=3600' } });
});

/* ---------- entrada ---------- */
async function handle(req, url, pool) {
  const m = req.method;
  if (m !== 'GET' && m !== 'HEAD') {
    if (req.headers.get('x-requested-with') !== 'sell') bad('Pedido inválido', 403);
    const o = req.headers.get('origin');
    if (o && new URL(o).host !== url.host) bad('Origem inválida', 403);
  }
  const rt = routes.find((r) => r.m === m && r.re.test(url.pathname));
  if (!rt) bad('Não encontrado', 404);
  const q = async (t, a = []) => (await pool.query(t, a)).rows;
  let user = null;
  if (rt.auth) {
    user = await sessionUser(req, q);
    if (!user) bad('Sessão expirada', 401);
    const a = rt.auth;
    if ((a === 'dono' && user.role !== 'dono') || (a === 'staff' && user.role === 'cliente') || (a.startsWith('p:') && !can(user, a.slice(2)))) bad('Sem permissão', 403);
  }
  return rt.fn({ req, url, pool, q, user, params: url.pathname.match(rt.re).groups || {} });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return withSec(await env.ASSETS.fetch(req), url, false);
    const pool = new Pool({ connectionString: env.DATABASE_URL });
    try {
      return withSec(await handle(req, url, pool), url, true);
    } catch (e) {
      if (e instanceof HttpError) return withSec(json({ error: e.message }, e.status), url, true);
      console.error(e);
      return withSec(json({ error: 'Erro interno' }, 500), url, true);
    } finally {
      ctx.waitUntil(pool.end());
    }
  },
};
