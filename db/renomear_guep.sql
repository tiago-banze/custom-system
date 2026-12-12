-- Para uma base JÁ criada com a demonstração anterior: passa o nome para GUEP e troca os acessos.
-- Execute uma vez no SQL Editor do Neon. Não apaga vendas, clientes nem produtos.
begin;
update settings set company = 'GUEP';
update users set name = 'Guels PAÚNDE', username = 'mdguep', pass_hash = 'pbkdf2$100000$2a46a478a2923efadb0707acbf4ee86d$54d215c2d72846cf5cbe6b3d621632b8eeead69c99e395bfa74dc52afc33245d' where role = 'dono';
update users set name = 'Vendedor GUEP', username = 'vendedorguep', pass_hash = 'pbkdf2$100000$5eb2405c64b4997fdc1eea01ecbc176a$f44bdc776ebd864b43e2d07c40210df529d41368e0db8de7f23feff83066c001' where role = 'vendedor' and username = 'vendedor';
delete from sessions;
commit;
