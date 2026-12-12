# Custom System

Registo de vendas, clientes e bónus para atendimento ao cliente.
Cloudflare Workers (API + página) e PostgreSQL no Neon. O stock não faz parte do sistema.

## 1. Base de dados no Neon
1. Crie um projeto em neon.tech e copie a connection string (com `sslmode=require`).
2. No SQL Editor do Neon, cole e execute o conteúdo de `db/schema.sql`.
3. Opcional, recomendado: crie uma role só para a aplicação, sem poder alterar ou apagar a auditoria:
   ```sql
   create role sell_app login password 'TROQUE_POR_UMA_SENHA_LONGA';
   grant usage on schema public to sell_app;
   grant select, insert, update, delete on all tables in schema public to sell_app;
   revoke update, delete on audit_log from sell_app;
   ```
   Use a connection string dessa role no passo seguinte.

## 2. Testar no computador (e no telemóvel, na mesma rede)
```bash
npm install
cp .dev.vars.example .dev.vars   # Windows: copy .dev.vars.example .dev.vars
# edite .dev.vars e ponha a sua DATABASE_URL
npm run dev
```
Abra o endereço mostrado (http://localhost:8787). No primeiro acesso aparece "Configurar o sistema": crie a conta do dono.
Pelo telemóvel use `http://IP-DO-PC:8787`.

## 3. GitHub e Cloudflare
1. Crie um repositório no GitHub e envie esta pasta (`git init`, `git add .`, `git commit`, `git push`).
2. No painel da Cloudflare: Workers & Pages > Create > Import a repository (GitHub). Autorize a app e escolha o repositório.
3. Build command: deixe vazio. Deploy command: `npx wrangler deploy`.
4. Depois do primeiro deploy: Settings > Variables and Secrets > Add > tipo **Secret**, nome `DATABASE_URL`, valor da connection string do Neon.
5. Cada `git push` na branch principal faz novo deploy automático.

## Segurança (o que já está feito)
- Todas as consultas SQL usam parâmetros ($1, $2...), nunca texto concatenado: não há SQL injection.
- Preços, totais, bónus e permissões são calculados e verificados no servidor. A página só mostra.
- Senhas com PBKDF2-SHA256 (100 mil iterações, limite dos Workers), sal único, mínimo 6 caracteres (recomenda-se mais).
- Sessões com token aleatório, guardado só como hash, cookie HttpOnly, SameSite=Strict e Secure em HTTPS. Expiram em 12 horas de inatividade.
- Bloqueio de login após 5 falhas por utilizador em 15 minutos, com resposta igual para utilizador inexistente.
- Proteção CSRF (cabeçalho obrigatório e verificação de origem), CSP, HSTS, nosniff e frame-ancestors none.
- Perfis dono e vendedor verificados em cada rota. O vendedor só vê as suas vendas.
- Imagens em bytea, com tipo verificado pelos primeiros bytes e limite de 1,5 MB. SVG é recusado de propósito.
- Auditoria imutável (gatilho na base de dados) e restrições CHECK, chaves estrangeiras e índices únicos.

## Limites conhecidos
- A CSP permite scripts inline porque a página usa eventos inline. Para endurecer: mover o script para um ficheiro e usar delegação de eventos.
- Falta um backup automático além do que o Neon já oferece, e autenticação de dois fatores.
- Este código não foi executado contra um Neon real antes da entrega: faça um teste completo (venda, devolução, anulação, bónus) antes de usar com dados reais.
