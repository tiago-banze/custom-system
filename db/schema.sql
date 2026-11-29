-- Custom System: esquema PostgreSQL (Neon). Executar uma vez no SQL Editor do Neon ou com psql.
create table settings(
  id smallint primary key default 1 check (id = 1),
  company text not null check (char_length(company) between 1 and 120),
  phone text not null default '' check (char_length(phone) <= 40),
  address text not null default '' check (char_length(address) <= 160),
  nuit text not null default '' check (char_length(nuit) <= 30),
  bonus_mode text not null default 'venda' check (bonus_mode in ('venda','mes','ano'))
);
create table users(
  id integer generated always as identity primary key,
  name text not null check (char_length(name) between 1 and 80),
  username text not null unique check (username ~ '^[a-z0-9._-]{3,32}$'),
  pass_hash text not null,
  role text not null check (role in ('dono','vendedor')),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index one_owner on users(role) where role = 'dono';
create table sessions(
  token_hash text primary key,
  user_id integer not null references users(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index on sessions(user_id);
create table login_attempts(
  id integer generated always as identity primary key,
  username text not null, ip text not null, created_at timestamptz not null default now()
);
create index on login_attempts(username, created_at);
create index on login_attempts(ip, created_at);
create table products(
  id integer generated always as identity primary key,
  code text not null check (char_length(code) between 1 and 40),
  name text not null check (char_length(name) between 1 and 120),
  price numeric(14,2) not null check (price >= 0),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index products_code_uq on products(lower(code));
create table clients(
  id integer generated always as identity primary key,
  code text not null check (char_length(code) between 1 and 40),
  name text not null check (char_length(name) between 1 and 120),
  phone text not null default '' check (char_length(phone) <= 40),
  nuit text not null default '' check (char_length(nuit) <= 30),
  created_at timestamptz not null default now()
);
create unique index clients_code_uq on clients(lower(code));
create table bonus_tiers(
  min_qty integer primary key check (min_qty > 0),
  pct numeric(5,2) not null check (pct >= 0 and pct <= 100)
);
create table sales(
  id integer generated always as identity primary key,
  user_id integer not null references users(id),
  client_id integer references clients(id),
  pct numeric(5,2) not null check (pct >= 0 and pct <= 100),
  sub numeric(14,2) not null check (sub >= 0),
  bonus numeric(14,2) not null check (bonus >= 0),
  used numeric(14,2) not null default 0 check (used >= 0),
  total numeric(14,2) not null check (total >= 0),
  status text not null default 'ativa' check (status in ('ativa','anulada')),
  created_at timestamptz not null default now(),
  cancelled_at timestamptz
);
create index on sales(client_id, created_at);
create index on sales(user_id, created_at);
create index on sales(created_at);
create table sale_items(
  id integer generated always as identity primary key,
  sale_id integer not null references sales(id),
  product_id integer not null references products(id),
  name text not null,
  qty integer not null check (qty > 0),
  price numeric(14,2) not null check (price >= 0)
);
create index on sale_items(sale_id);
create index on sale_items(product_id);
create table sale_returns(
  id integer generated always as identity primary key,
  sale_id integer not null references sales(id),
  user_id integer not null references users(id),
  value numeric(14,2) not null check (value >= 0),
  bonus_reversed numeric(14,2) not null check (bonus_reversed >= 0),
  created_at timestamptz not null default now()
);
create index on sale_returns(sale_id);
create table sale_return_items(
  id integer generated always as identity primary key,
  return_id integer not null references sale_returns(id),
  sale_item_id integer not null references sale_items(id),
  qty integer not null check (qty > 0)
);
create index on sale_return_items(sale_item_id);
-- Imagens guardadas em binário (bytea), nunca como ficheiro
create table images(
  kind char(1) not null check (kind in ('p','c','u','l')),
  ref_id integer not null,
  mime text not null check (mime like 'image/%'),
  data bytea not null check (octet_length(data) <= 1500000),
  updated_at timestamptz not null default now(),
  primary key (kind, ref_id)
);
-- Registo de auditoria que ninguém consegue alterar nem apagar
create table audit_log(
  id integer generated always as identity primary key,
  user_id integer references users(id),
  text text not null,
  created_at timestamptz not null default now()
);
create function audit_immutable() returns trigger language plpgsql as $$
begin raise exception 'audit_log é imutável'; end $$;
create trigger audit_no_change before update or delete on audit_log
  for each row execute function audit_immutable();

-- ===== Migração 002 (área do cliente, indicações, pedidos, permissões) =====
begin;

do $$ declare c text; begin
  select conname into c from pg_constraint where conrelid = 'users'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%role%';
  if c is not null then execute format('alter table users drop constraint %I', c); end if;
end $$;
alter table users add constraint users_role_check check (role in ('dono','vendedor','cliente'));
alter table users add column permissions text[] not null default '{}';
alter table settings add column ref_pct numeric(5,2) not null default 0 check (ref_pct >= 0 and ref_pct <= 100);
alter table settings add column ref_first numeric(14,2) not null default 0 check (ref_first >= 0);
alter table clients add column address text not null default '' check (char_length(address) <= 200);
alter table clients add column referrer_id integer references clients(id);
alter table clients add column ref_code text;
update clients set ref_code = upper(substr(md5(random()::text || id::text), 1, 8)) where ref_code is null;
alter table clients alter column ref_code set not null;
create unique index clients_ref_code_uq on clients(ref_code);
create index on clients(referrer_id);
alter table users add column client_id integer unique references clients(id);
create table bonus_events(
  id integer generated always as identity primary key,
  client_id integer not null references clients(id),
  sale_id integer references sales(id),
  kind text not null check (kind in ('indicacao','primeira','ajuste')),
  amount numeric(14,2) not null,
  created_at timestamptz not null default now()
);
create index on bonus_events(client_id);
create index on bonus_events(sale_id);
create table orders(
  id integer generated always as identity primary key,
  client_id integer not null references clients(id),
  created_by integer not null references users(id),
  status text not null default 'pendente' check (status in ('pendente','concluido','cancelado')),
  address text not null default '' check (char_length(address) <= 200),
  note text not null default '' check (char_length(note) <= 300),
  sale_id integer references sales(id),
  created_at timestamptz not null default now()
);
create index on orders(client_id, created_at);
create index on orders(status);
create table order_items(
  id integer generated always as identity primary key,
  order_id integer not null references orders(id),
  product_id integer not null references products(id),
  name text not null,
  qty integer not null check (qty > 0),
  price numeric(14,2) not null check (price >= 0)
);
create index on order_items(order_id);
commit;

-- ===== Migração 003 =====
begin;
alter table settings add column email text not null default '' check (char_length(email) <= 120);
alter table settings add column map_url text not null default '' check (char_length(map_url) <= 500);
alter table orders add column use_bonus boolean not null default false;
commit;
