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
const BAL = `select coalesce(sum(s.bonus - coalesce(rb.v,0) - s.used),0)::float8 bal
  from sales s left join (select sale_id, sum(bonus_reversed) v from sale_returns group by sale_id) rb on rb.sale_id = s.id
  where s.status = 'ativa' and s.client_id = $1`;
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
  const r = await q('select u.id, u.name, u.username as "user", u.role from sessions s join users u on u.id = s.user_id where s.token_hash = $1 and s.expires_at > now() and u.active', [h]);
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
  return json({ setup: n === 0, co: st ? st.company : '', user: user ? { id: user.id, name: user.name, user: user.user, role: user.role } : null });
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
  const owner = c.user.role === 'dono';
  const st = (await c.q('select company co, phone ph, address ad, nuit, bonus_mode mode from settings'))[0];
  const users = (await c.q('select id, name, username, role, active "on" from users order by id')).map((u) => ({ id: u.id, name: u.name, user: owner ? u.username : '', role: u.role, on: u.on }));
  const products = await c.q('select id, code, name, price::float8 price from products where active order by name');
  const tiers = await c.q('select min_qty "min", pct::float8 pct from bonus_tiers order by min_qty');
  const start = await periodStart(c.q, st.mode);
  const acc = start ? await accMap(c.q, start, null) : new Map();
  const clients = await c.q(`select c.id, c.code, c.name, c.phone, c.nuit, coalesce(b.bal,0)::float8 bal from clients c
    left join (select s.client_id, sum(s.bonus - coalesce(rb.v,0) - s.used) bal from sales s
      left join (select sale_id, sum(bonus_reversed) v from sale_returns group by sale_id) rb on rb.sale_id = s.id
      where s.status = 'ativa' and s.client_id is not null group by s.client_id) b on b.client_id = c.id order by c.name`);
  clients.forEach((x) => { x.acc = acc.get(x.id) || 0; });
  const sales = await c.q(`select * from (select s.id "no", (extract(epoch from s.created_at)*1000)::float8 d, s.user_id uid, coalesce(s.client_id,0) cid,
      s.pct::float8 pct, s.sub::float8 sub, s.bonus::float8 bonus, s.used::float8 used, s.total::float8 total, (s.status = 'ativa') ok,
      (extract(epoch from s.cancelled_at)*1000)::float8 cd from sales s where ($1::boolean or s.user_id = $2) order by s.id desc limit 3000) x order by "no"`, [owner, c.user.id]);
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
  const log = owner ? (await c.q('select (extract(epoch from created_at)*1000)::float8 d, user_id u, text t from audit_log order by id desc limit 500')).reverse() : [];
  const imgs = {};
  (await c.q("select kind || ref_id::text k, extract(epoch from updated_at)::int v from images")).forEach((i) => { imgs[i.k] = i.v; });
  return json({ ...st, users, products, clients, tiers, sales, entries: [], log, imgs });
});

route('POST', '/api/users', 'dono', async (c) => {
  const b = await body(c.req);
  const name = str(b.name, 'Nome', 1, 80), user = str(b.user, 'Utilizador', 3, 32).toLowerCase();
  if (!/^[a-z0-9._-]{3,32}$/.test(user)) bad('Utilizador: use 3 a 32 letras minúsculas, números, ponto, hífen ou _');
  const hash = await hashPw(pass(b.pass));
  try {
    const r = await c.q("insert into users(name,username,pass_hash,role) values($1,$2,$3,'vendedor') returning id", [name, user, hash]);
    await audit(c, 'Criou o vendedor ' + name);
    return json({ id: r[0].id });
  } catch (e) { uniq(e, 'Utilizador já existe'); }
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

route('POST', '/api/products', 'dono', async (c) => {
  const b = await body(c.req);
  const code = str(b.code, 'Código', 1, 40), name = str(b.name, 'Nome'), price = r2(num(b.price, 'Preço', 0, 1e9));
  try {
    const r = await c.q('insert into products(code,name,price) values($1,$2,$3) returning id', [code, name, price]);
    await audit(c, `Cadastrou o produto ${name} (${price} MT por caixa)`);
    return json({ id: r[0].id });
  } catch (e) { uniq(e, 'Código já existe'); }
});
route('PUT', '/api/products/:id', 'dono', async (c) => {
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

route('POST', '/api/clients', 'any', async (c) => {
  const b = await body(c.req);
  const code = str(b.code, 'Código', 1, 40), name = str(b.name, 'Nome'), phone = opt(b.phone, 'Telefone', 40), nuit = opt(b.nuit, 'NUIT', 30);
  try {
    const r = await c.q('insert into clients(code,name,phone,nuit) values($1,$2,$3,$4) returning id', [code, name, phone, nuit]);
    await audit(c, 'Cadastrou o cliente ' + name);
    return json({ id: r[0].id });
  } catch (e) { uniq(e, 'Código de cliente já existe'); }
});

route('PUT', '/api/tiers', 'dono', async (c) => {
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

route('PUT', '/api/settings', 'dono', async (c) => {
  const b = await body(c.req);
  if (!['venda', 'mes', 'ano'].includes(b.mode)) bad('Modo inválido');
  await c.q('update settings set company = $1, phone = $2, address = $3, nuit = $4, bonus_mode = $5',
    [str(b.co, 'Empresa'), opt(b.ph, 'Telefone', 40), opt(b.ad, 'Morada', 160), opt(b.nuit, 'NUIT', 30), b.mode]);
  await audit(c, 'Atualizou as definições da empresa');
  return json({ ok: true });
});

route('POST', '/api/sales', 'any', async (c) => {
  const b = await body(c.req);
  const cid = b.cid ? int(b.cid, 'Cliente', 1, 2147483647) : null;
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 100) bad('Itens inválidos');
  const items = b.items.map((i) => ({ pid: int(i.pid, 'Produto', 1, 2147483647), qty: int(i.qty, 'Quantidade', 1, 100000) }));
  if (new Set(items.map((i) => i.pid)).size !== items.length) bad('Produto repetido');
  const no = await tx(c.pool, async (t) => {
    const mode = (await t('select bonus_mode m from settings'))[0].m;
    if (cid && !(await t('select id from clients where id = $1 for update', [cid]))[0]) bad('Cliente não encontrado', 404);
    const prods = await t('select id, name, price::float8 price from products where id = any($1::int[]) and active', [items.map((i) => i.pid)]);
    if (prods.length !== items.length) bad('Produto não encontrado', 404);
    const lines = items.map((i) => { const p = prods.find((x) => x.id === i.pid); return { ...i, name: p.name, price: p.price }; });
    const sub = r2(lines.reduce((a, l) => a + r2(l.qty * l.price), 0));
    const boxes = lines.reduce((a, l) => a + l.qty, 0);
    let pct = 0, used = 0;
    if (cid) {
      const start = await periodStart(t, mode);
      const acc = start ? (await accMap(t, start, cid)).get(cid) || 0 : 0;
      const tr = (await t('select pct::float8 pct from bonus_tiers where min_qty <= $1 order by min_qty desc limit 1', [acc + boxes]))[0];
      pct = tr ? tr.pct : 0;
      if (b.useCredit === true) used = Math.min(r2((await t(BAL, [cid]))[0].bal), sub);
    }
    const bonus = cid ? r2(sub * pct / 100) : 0;
    const s = (await t('insert into sales(user_id,client_id,pct,sub,bonus,used,total) values($1,$2,$3,$4,$5,$6,$7) returning id',
      [c.user.id, cid, pct, sub, bonus, used, r2(sub - used)]))[0].id;
    for (const l of lines) await t('insert into sale_items(sale_id,product_id,name,qty,price) values($1,$2,$3,$4,$5)', [s, l.pid, l.name, l.qty, l.price]);
    await t('insert into audit_log(user_id,text) values($1,$2)', [c.user.id, `Venda n.º ${s} de ${r2(sub - used)} MT`]);
    return s;
  });
  return json({ no });
});

route('POST', '/api/sales/:no/cancel', 'dono', async (c) => {
  const no = int(c.params.no, 'Venda', 1, 2147483647);
  const r = await c.q("update sales set status = 'anulada', cancelled_at = now() where id = $1 and status = 'ativa' returning id", [no]);
  if (!r[0]) bad('Venda não encontrada ou já anulada', 409);
  await audit(c, 'Anulou a venda n.º ' + no);
  return json({ ok: true });
});

route('POST', '/api/sales/:no/returns', 'dono', async (c) => {
  const no = int(c.params.no, 'Venda', 1, 2147483647), b = await body(c.req);
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 100) bad('Itens inválidos');
  const L = b.items.map((i) => ({ pid: int(i.pid, 'Produto', 1, 2147483647), qty: int(i.qty, 'Quantidade', 1, 100000) }));
  if (new Set(L.map((i) => i.pid)).size !== L.length) bad('Produto repetido');
  await tx(c.pool, async (t) => {
    const s = (await t('select pct::float8 pct, status from sales where id = $1 for update', [no]))[0];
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
route('PUT', '/api/img/:kind/:id', 'any', async (c) => {
  const kind = c.params.kind;
  if (!['p', 'c', 'u', 'l'].includes(kind)) bad('Tipo inválido');
  if (kind !== 'c' && c.user.role !== 'dono') bad('Sem permissão', 403);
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
    if (rt.auth === 'dono' && user.role !== 'dono') bad('Sem permissão', 403);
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
