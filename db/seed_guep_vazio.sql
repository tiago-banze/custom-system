-- Alternativa ao seed.sql: só a empresa GUEP e os dois acessos, SEM clientes, produtos ou vendas de exemplo.
-- Execute depois do schema.sql, numa base nova.
begin;
insert into settings(company,phone,address,nuit,email,map_url) values('GUEP','','','','','');
insert into users(name,username,pass_hash,role,permissions) values('Guels PAÚNDE','mdguep','pbkdf2$100000$2a46a478a2923efadb0707acbf4ee86d$54d215c2d72846cf5cbe6b3d621632b8eeead69c99e395bfa74dc52afc33245d','dono','{}'),('Vendedor GUEP','vendedorguep','pbkdf2$100000$5eb2405c64b4997fdc1eea01ecbc176a$f44bdc776ebd864b43e2d07c40210df529d41368e0db8de7f23feff83066c001','vendedor','{}');
insert into audit_log(user_id,text) values(1,'Sistema configurado');
commit;
