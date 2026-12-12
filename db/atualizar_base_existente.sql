-- ATUALIZAR UMA BASE JÁ EXISTENTE para a versão mais recente (GUEP SYSTEM).
-- Pode ser executado mais de uma vez sem dar erro. Não apaga vendas, clientes nem produtos.
-- Faz: área do cliente, indicações, pedidos, permissões, contactos, logótipo, e os acessos da GUEP.
begin;

-- 1. Perfis e permissões
do $$ declare c text; begin
  select conname into c from pg_constraint where conrelid = 'users'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%role%';
  if c is not null then execute format('alter table users drop constraint %I', c); end if;
end $$;
alter table users add constraint users_role_check check (role in ('dono','vendedor','cliente'));
alter table users add column if not exists permissions text[] not null default '{}';

-- 2. Definições da empresa
alter table settings add column if not exists ref_pct numeric(5,2) not null default 0 check (ref_pct >= 0 and ref_pct <= 100);
alter table settings add column if not exists ref_first numeric(14,2) not null default 0 check (ref_first >= 0);
alter table settings add column if not exists email text not null default '' check (char_length(email) <= 120);
alter table settings add column if not exists map_url text not null default '' check (char_length(map_url) <= 500);

-- 3. Clientes: morada, indicador e código de convite
alter table clients add column if not exists address text not null default '' check (char_length(address) <= 200);
alter table clients add column if not exists referrer_id integer references clients(id);
alter table clients add column if not exists ref_code text;
update clients set ref_code = upper(substr(md5(random()::text || id::text), 1, 8)) where ref_code is null;
alter table clients alter column ref_code set not null;
create unique index if not exists clients_ref_code_uq on clients(ref_code);
create index if not exists clients_referrer_idx on clients(referrer_id);
alter table users add column if not exists client_id integer unique references clients(id);

-- 4. Bónus por indicação e pedidos
create table if not exists bonus_events(
  id integer generated always as identity primary key,
  client_id integer not null references clients(id),
  sale_id integer references sales(id),
  kind text not null check (kind in ('indicacao','primeira','ajuste')),
  amount numeric(14,2) not null,
  created_at timestamptz not null default now()
);
create index if not exists bonus_events_client_idx on bonus_events(client_id);
create index if not exists bonus_events_sale_idx on bonus_events(sale_id);
create table if not exists orders(
  id integer generated always as identity primary key,
  client_id integer not null references clients(id),
  created_by integer not null references users(id),
  status text not null default 'pendente' check (status in ('pendente','concluido','cancelado')),
  address text not null default '' check (char_length(address) <= 200),
  note text not null default '' check (char_length(note) <= 300),
  sale_id integer references sales(id),
  created_at timestamptz not null default now()
);
alter table orders add column if not exists use_bonus boolean not null default false;
create index if not exists orders_client_idx on orders(client_id, created_at);
create index if not exists orders_status_idx on orders(status);
create table if not exists order_items(
  id integer generated always as identity primary key,
  order_id integer not null references orders(id),
  product_id integer not null references products(id),
  name text not null,
  qty integer not null check (qty > 0),
  price numeric(14,2) not null check (price >= 0)
);
create index if not exists order_items_order_idx on order_items(order_id);

-- 5. Imagens: permitir o logótipo da empresa
alter table images drop constraint if exists images_kind_check;
alter table images add constraint images_kind_check check (kind in ('p','c','u','l'));

-- 6. Empresa e acessos da GUEP
insert into settings(company) select 'GUEP' where not exists (select 1 from settings);
update settings set company = 'GUEP';
update users set name = 'Guels PAÚNDE', username = 'mdguep', pass_hash = 'pbkdf2$100000$aaa84a41b2de91215d5418ab7e3db06d$8acc98ca95f4be5735160e0dfc0e4e33cc8dcb166e94ebafe866a228ca158e9c', active = true where role = 'dono';
update users set name = 'Vendedor GUEP', username = 'vendedorguep', pass_hash = 'pbkdf2$100000$866b795638c664bb32e2a1085899621d$af3b5d4035381b1ff01ff20945f7a9909ff4d0e9409e9ce4f79ba5b1d636269c', active = true
  where username = 'vendedor' and not exists (select 1 from users where username = 'vendedorguep');
insert into users(name,username,pass_hash,role,permissions)
  select 'Vendedor GUEP', 'vendedorguep', 'pbkdf2$100000$866b795638c664bb32e2a1085899621d$af3b5d4035381b1ff01ff20945f7a9909ff4d0e9409e9ce4f79ba5b1d636269c', 'vendedor', '{}' where not exists (select 1 from users where username = 'vendedorguep');
update users set pass_hash = 'pbkdf2$100000$866b795638c664bb32e2a1085899621d$af3b5d4035381b1ff01ff20945f7a9909ff4d0e9409e9ce4f79ba5b1d636269c', active = true where username = 'vendedorguep';
delete from sessions;

commit;

-- Conferir o resultado (execute depois):
--   select username, role, active from users order by id;
--   select company from settings;
