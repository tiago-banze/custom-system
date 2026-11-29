-- Migração 002: área do cliente, indicações, pedidos e permissões dos membros.
-- Para uma base JÁ criada com a versão anterior: execute este ficheiro uma vez no SQL Editor do Neon.
-- Para uma base nova: o schema.sql já inclui isto, não execute de novo.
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
