-- Migração 003: contactos e localização da empresa, e opção de usar bónus no pedido.
-- Base já criada: execute uma vez no SQL Editor do Neon. Base nova: o schema.sql já inclui.
begin;
alter table settings add column email text not null default '' check (char_length(email) <= 120);
alter table settings add column map_url text not null default '' check (char_length(map_url) <= 500);
alter table orders add column use_bonus boolean not null default false;
commit;
