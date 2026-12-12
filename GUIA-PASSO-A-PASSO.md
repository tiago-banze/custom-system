# Guia: do seu computador ao ar (GitHub, Neon, Cloudflare)

## 0. Instalar as ferramentas (uma vez)
- Git: git-scm.com/downloads. Node.js (versão LTS): nodejs.org.
- Confirme num terminal: `node -v` e `git --version`.
- Crie contas gratuitas em: github.com, neon.com e dash.cloudflare.com.

## 1. Pôr o projeto no computador
1. Extraia o zip numa pasta, por exemplo `C:\projetos\custom-system`.
2. Abra o terminal nessa pasta: `cd C:\projetos\custom-system`
3. Instale as dependências: `npm install`

## 2. Enviar para o GitHub
1. No GitHub: New repository, nome `custom-system`, **Private**, sem README.
2. No terminal (troque SEU_USUARIO):
```
git config --global user.name "O seu nome"
git config --global user.email "o-seu-email@exemplo.com"
git init
git branch -M main
git add .
git commit -m "Primeira versao"
git remote add origin https://github.com/SEU_USUARIO/custom-system.git
git push -u origin main
```
3. Se pedir login, entre pelo navegador. O ficheiro `.dev.vars` (com segredos) nunca é enviado: está no `.gitignore`.

## 3. Criar a base de dados no Neon (base nova)
1. neon.com > Create project. Escolha a região mais próxima de Moçambique disponível (normalmente Europa).
2. No painel do projeto, clique em **Connect** e copie a connection string. Ela termina com `?sslmode=require`.
3. Abra **SQL Editor** e execute, uma de cada vez, por esta ordem:
   1. o conteúdo de `db/schema.sql` (cria tudo);
   2. **um** destes: `db/seed.sql` (acessos GUEP e dados de exemplo, para apresentar) ou `db/seed_guep_vazio.sql` (só os acessos GUEP).
4. Acessos criados: `MDGUEP` / `Guep89` (administrador), `VENDEDORGUEP` / `Vend89` (vendedor). O `seed.sql` traz ainda o cliente de exemplo `C001` / `Cliente123`.
5. Numa base nova, NÃO execute as migrações 002 e 003 nem o `renomear_guep.sql`: o schema já as inclui.
6. Novos vendedores: o administrador cria em Membros (por exemplo utilizador `VENDEDORGUEP2`, senha `Vend90`). A senha precisa de 6 ou mais caracteres.

## 4. Testar no computador
1. `copy .dev.vars.example .dev.vars` (Mac/Linux: `cp`).
2. Abra `.dev.vars` e cole a sua connection string em `DATABASE_URL=`.
3. `npm run dev` e abra http://localhost:8787
4. No telemóvel (mesma rede Wi-Fi): http://IP-DO-COMPUTADOR:8787

## 5. Publicar na Cloudflare
1. dash.cloudflare.com > Workers & Pages > Create > **Import a repository** (GitHub). Autorize e escolha `custom-system`.
2. Nome do projeto: `custom-system`. Build command: vazio. Deploy command: `npx wrangler deploy`. Clique Save and Deploy.
3. O primeiro deploy sobe o site, mas ainda sem base de dados.

## 6. Ligar a Cloudflare ao Neon
1. No Worker: **Settings > Variables and Secrets > Add**.
2. Tipo **Secret**, nome `DATABASE_URL`, valor: a connection string do Neon. Deploy.
3. Abra o endereço `https://custom-system.SUA-CONTA.workers.dev`. Se aparecer "Erro interno", espere um minuto e faça outro deploy (Deployments > retry, ou um novo `git push`).

## 7. Instalar no telemóvel
- Android (Chrome): abra o endereço, menu ⋮ > Instalar aplicação.
- iPhone (Safari): botão Partilhar > Adicionar ao ecrã principal.

## 8. Atualizações
Altere os ficheiros e envie: `git add .` , `git commit -m "mensagem"` , `git push`. A Cloudflare publica sozinha.

## 9. Antes de entregar a um cliente real
- Limpar os dados de demonstração, no SQL Editor do Neon:
```
truncate sale_return_items, sale_returns, sale_items, sales, clients, products, bonus_tiers, images, audit_log, sessions, login_attempts, users, settings restart identity cascade;
```
- Abra o site: aparece o ecrã de configuração para criar o dono real.
- Crie a conta Cloudflare e o Neon em nome da cliente, ou mantenha-os consigo e cobre a manutenção.

## 10. Atualização: área do cliente, indicações, pedidos e permissões
Se o sistema já está no ar com a versão anterior, faça nesta ordem:
1. Neon > SQL Editor: cole e execute o conteúdo de `db/migrations/002_clientes_pedidos_permissoes.sql` (só uma vez).
2. Logo a seguir, envie o código: `git add .` , `git commit -m "Area do cliente e pedidos"` , `git push`.
3. A Cloudflare publica sozinha. Entre como dono e, em Bónus, defina a percentagem e o bónus fixo por indicação (começam em zero).
Numa base nova (sem dados), o `schema.sql` já inclui tudo: não execute a migração.

## 11. Atualização: acesso por código, contactos e localização
1. Neon > SQL Editor: execute `db/migrations/003_contactos_localizacao.sql` (uma vez). Se ainda não executou a 002, execute primeiro a 002.
2. `git add .` , `git commit -m "Acesso por codigo e contactos"` , `git push`.
3. Entre como dono: em "Dados da empresa" preencha email e o link da localização (no Google Maps: Partilhar > Copiar link).

## 12. Renomear para GUEP numa base que já está no ar
No SQL Editor do Neon, execute `db/renomear_guep.sql`. Depois `git add .` , `git commit -m "GUEP SYSTEM"` , `git push`.

## 13. Base de dados que já existe (o seu caso)
No SQL Editor do Neon, cole e execute `db/atualizar_base_existente.sql`. Ele faz tudo de uma vez (migrações 002 e 003, logótipo, acessos da GUEP) e pode ser repetido sem erro.
Depois confira: `select username, role, active from users order by id;` deve mostrar `mdguep` (dono) e `vendedorguep` (vendedor).
Não use o schema.sql nem os seeds numa base que já existe.
