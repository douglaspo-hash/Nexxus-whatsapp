# NEXXUS · construtor de lojas no WhatsApp

Um único processo Node 20 (Fastify + Baileys + Postgres) que roda:

- **Número central** (bot da plataforma): cria lojas, vende planos por Pix (Mercado Pago da plataforma), indicação, suporte.
- **Uma conexão por loja** (o número do próprio lojista): catálogo, Pix automático no Mercado Pago **do lojista** ou Pix por chave com aprovação manual, entrega automática no privado.
- **Central da Loja** (`/painel`): painel web do lojista.
- **Painel do Dono** (`/dono`): controle total da plataforma.
- **Webhooks do Mercado Pago**, rotinas de 1 em 1 minuto, watchdog das sessões.

Tudo fica no Postgres (sessões do WhatsApp cifradas inclusive). O disco do Render é efêmero e não é usado.

---

## 1. Variáveis de ambiente

| Variável | Obrigatória | O que é |
|---|---|---|
| `DATABASE_URL` | sim | Postgres do **Neon, banco novo** só para o NEXXUS. Use a *connection string* com `?sslmode=require`. |
| `ENCRYPTION_KEY` | sim | 32 bytes em base64. Cifra token MP do lojista, sessão do WhatsApp e estoque. **Gere uma vez e guarde**: trocar depois torna os dados cifrados ilegíveis. |
| `PLATFORM_MP_ACCESS_TOKEN` | sim | Access Token de produção (`APP_USR-…`) da conta Mercado Pago **da plataforma** (recebe os planos). |
| `PLATFORM_MP_WEBHOOK_SECRET` | sim | Assinatura secreta do webhook da plataforma (Mercado Pago → Suas integrações → Webhooks). |
| `PUBLIC_URL` | sim | URL pública do app, sem barra final. Ex.: `https://nexxus.onrender.com` |
| `OWNER_PHONE` | sim | `+5535998922922` (dono da plataforma; libera o menu admin no bot). |
| `OWNER_PANEL_KEY` | recomendada | Chave da rota de operações do Painel do Dono (gera link de senha). Vazia = rota desligada. |
| `PORT` | não | O Render define sozinho. Padrão 3000. |
| `SUPPORT_TEXT`, `TRIAL_DAYS`, `REFERRAL_BONUS_DAYS` | não | Valores iniciais; depois se editam no Painel do Dono → Configurações. |
| `LOG_LEVEL`, `DB_POOL_MAX` | não | Padrões `info` e `5`. |
| `WA_DISABLED` | não | `1` sobe sem conectar WhatsApp (teste/manutenção). **Não use em produção.** |

Gerar as chaves:

```bash
openssl rand -base64 32     # ENCRYPTION_KEY
openssl rand -hex 32        # OWNER_PANEL_KEY
# sem openssl:
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Veja `.env.example`. **Nunca** faça commit do `.env`.

## 2. Banco (Neon)

1. Crie um **projeto/banco novo** no Neon (não reaproveite o de outros projetos).
2. Copie a connection string (*pooled* ou direta, com `sslmode=require`) para `DATABASE_URL`.
3. As migrações rodam **sozinhas no início do processo**, com espera e repetição enquanto o Neon acorda (cold start). Não precisa rodar nada à mão. (Se quiser: `npm run build && npm run migrate`.)

## 3. Deploy no Render Free (Docker)

1. Suba este diretório para um repositório Git (sem `.env`, `node_modules`, `dist`).
2. Render → **New → Web Service** → conecte o repositório → **Runtime: Docker** (usa o `Dockerfile` daqui) → **Instance type: Free**.
   (Ou use o `render.yaml` deste diretório como Blueprint.)
3. **Environment**: cadastre as variáveis da seção 1. `PUBLIC_URL` = a URL `https://….onrender.com` que o Render mostrar.
4. **Health Check Path**: `/health` (responde sem tocar no banco; diz só se o processo está vivo).
   `/ready` existe para monitoramento: 200 com o banco ok, 503 se o banco não responde, e informa o estado do WhatsApp e da fila. Não use `/ready` como health check do Render, senão uma queda do Neon reiniciaria o serviço à toa.
5. Deploy. No log aparece `NEXXUS no ar` e, na primeira vez, o link para criar a senha do Painel do Dono (seção 5).

O `Dockerfile` é multi-stage (`node:20-slim`, `npm ci`, build, só dependências de produção na imagem final), roda como usuário **não-root** (`node`), expõe `PORT` e tem `HEALTHCHECK` em `/health`.

### Dormir no Render Free e as 750 h/mês

- O Render Free **dorme após 15 min sem tráfego**. Dormindo, o WhatsApp cai e os webhooks do Mercado Pago chegam atrasados. Use o **keep-alive** em `../keepalive-worker` (Cloudflare Worker que chama `/health` a cada 10 min). Configure e publique depois que o app estiver no ar.
- **Atenção às 750 horas/mês**: o limite gratuito é **por conta (workspace) do Render**, somando todos os serviços Free. Um serviço acordado o mês inteiro usa ~720–744 h. Se o **roleta-bot também rodar no Render Free na mesma conta** e também for mantido acordado, os dois juntos passam de 750 h e o Render suspende os serviços Free até o mês virar. Opções: rodar o roleta-bot em outra conta/plataforma, deixar só um com keep-alive, ou passar um deles para plano pago.

### Docker local (só desenvolvimento)

```bash
cp .env.example .env   # preencha ENCRYPTION_KEY, PLATFORM_MP_*, OWNER_*
docker compose up --build
# app em http://localhost:3000 com Postgres local (o compose sobrescreve DATABASE_URL e PUBLIC_URL)
```

Sem Docker: `npm ci && npm run build && npm start` (com as variáveis no ambiente). Testes: `npm test`.

## 4. Webhook do Mercado Pago

**Plataforma (planos)** — no painel do Mercado Pago da plataforma (Suas integrações → sua aplicação → Webhooks):
- URL de produção: `PUBLIC_URL/webhooks/mp/plataforma`
- Evento: **Pagamentos**
- Copie a **assinatura secreta** para `PLATFORM_MP_WEBHOOK_SECRET`.

O servidor valida o cabeçalho `x-signature` (HMAC-SHA256 do manifesto `id:{data.id};request-id:{x-request-id};ts:{ts};`), **sempre** reconsulta `GET /v1/payments/{id}` (status, valor e referência) e é idempotente: notificações repetidas ou simultâneas liberam os dias **uma vez só**. O Pix é criado em `POST /v1/payments` com `X-Idempotency-Key` e vence em 30 min; quedas de rede/5xx repetem com a mesma chave (nunca gera Pix duplicado).

**Lojas** — cada Pix de loja já leva `notification_url` própria (`PUBLIC_URL/webhooks/mp/loja/{id}/{chave}`), então o lojista não precisa cadastrar nada. Opcionalmente ele cadastra essa URL no painel do Mercado Pago dele e cola a assinatura secreta na Central da Loja → Configurações; aí o `x-signature` passa a ser exigido. Se o webhook falhar, a rotina de 1 em 1 minuto consulta os Pix pendentes.

## 5. Painel do Dono (`PUBLIC_URL/dono`)

**Primeira senha.** Na primeira inicialização (sem senha definida) o log mostra uma linha `PAINEL DO DONO: defina a senha em até 30 min (link de uso único): …`. Abra o link, defina a senha (mín. 10 caracteres) e você entra. O link vale 30 min e funciona uma vez.

**Gerar um novo link** (expirou, esqueceu a senha, trocou de aparelho):

```bash
curl -X POST -H "x-owner-key: $OWNER_PANEL_KEY" https://SEU-APP.onrender.com/dono/ops/link-senha
```

Responde `{"link": "…/dono/definir-senha?k=…"}`. Gerar um link novo invalida os anteriores não usados; definir a senha derruba todas as sessões abertas.

**Segurança.** Senha guardada só como hash scrypt; sessão em cookie `HttpOnly`, `Secure` (quando `PUBLIC_URL` é https) e `SameSite=Strict`, válida por 7 dias; CSRF em toda ação; 5 senhas erradas bloqueiam o IP por 15 min.

**Seções:**
- **Número central**: gerar QR Code (atualiza ao vivo), status, reconectar sem QR, desconectar.
- **Grupos**: grupos em que o número central é membro, se é admin, propaganda liga/desliga por grupo (grupos novos do central entram **desligados**), testar envio. Tudo passa pelo antiban (3 posts/grupo/dia, o teste conta; 3–8 min entre grupos).
- **Lojistas**: lista e busca, plano e vencimento, pausar/reativar, estender dias, excluir (pede o ID para confirmar; apaga a loja e todos os dados dela).
- **Assinaturas e pagamentos**: Pix de planos com status e botão "Consultar status" no Mercado Pago (se estiver aprovado e não liberado, libera); dias concedidos por Pix, teste, cupom, indicação ou admin.
- **Configurações**: nome/dias/preço/selo/visibilidade de cada plano; dias de teste, bônus de indicação, texto de suporte e apresentação do menu principal. Valem na hora.
- **Saúde e logs**: banco (latência), sessões do WhatsApp (status, tentativas, fora desde, último erro), fila de envio (pendentes, atrasadas, com erro + botão Reenviar), erros registrados com detalhes e eventos recentes.
- **Segurança**: trocar senha, encerrar outras sessões.

## 6. Central da Loja (`PUBLIC_URL/painel`)

O lojista pede o acesso no bot central: **menu → 7 (Central da Loja)**, ou **1 Minha loja → 2**, ou digitando `painel`. Recebe um link pessoal que vale **20 min e funciona uma vez**; depois fica logado por cookie (7 dias).

Abas: Visão geral · Conectar número (QR ao vivo, reconectar, desconectar) · Produtos · Vendas (CSV, aprovar Pix por chave) · Clientes · Cupons e categorias · Grupos e propaganda (membro/admin, propaganda liga/desliga por grupo, agendamentos com antiban) · Avaliações · Divulgar · Configurações (token do Mercado Pago **só gravação**, cifrado e nunca exibido; Pix por chave) · Plano e renovação (gera o Pix da plataforma com QR + copia e cola, e "Já paguei" confere na hora) · Indique e ganhe · Segurança.

## 7. Primeiro QR Code (número central)

1. Use um **chip dedicado**, com o **WhatsApp Business já ativo há alguns dias** e com algum uso normal (conversas reais). Número recém-criado que começa a responder em volume é o perfil que mais toma ban.
2. Com o app no ar, entre no Painel do Dono → **Número central** → **Gerar QR Code**.
3. No celular desse chip: WhatsApp Business → ⋮ → **Aparelhos conectados** → **Conectar um aparelho** → leia o QR.
4. Mande "oi" de **outro** número (o seu, `+5535998922922`) para o número central: você vê o menu com a opção **9 👑 Painel admin**.

A sessão fica salva (cifrada) no Postgres: reinícios e deploys reconectam sem novo QR. Se o celular encerrar a sessão, o painel pede um QR novo e você é avisado.

## 8. Regras antiban (fixas no código)

- O bot **só responde quem falou primeiro**; não existe disparo em massa no privado. Avisos para clientes/lojistas ficam guardados e são entregues quando a pessoa manda a próxima mensagem.
- Grupos: **no máximo 3 posts por grupo por dia**, intervalo aleatório de **3 a 8 min** entre grupos, só em grupos em que o número **já é membro** (o bot nunca entra em grupo sozinho), propaganda liga/desliga por grupo.
- Mensagens com "digitando…" e atraso proporcional ao texto, e espaço mínimo entre envios.

## 9. Aviso de risco (Baileys)

A conexão usa o **Baileys**, uma API **não oficial** do WhatsApp. Não é autorizado pela Meta e **o número pode ser banido a qualquer momento**, mesmo respeitando os limites acima. Use sempre chips dedicados (nunca números pessoais), tenha número reserva e avise os lojistas. Para volume alto ou uso crítico, a alternativa segura é a WhatsApp Business Platform (API oficial, paga).

## 10. Resiliência

- Erro em mensagem, rota ou rotina é registrado (Painel do Dono → Saúde) e **não** derruba o processo nem a conexão; `unhandledRejection`/`uncaughtException` são registrados sem encerrar o processo.
- Cada sessão (central e lojas) reconecta sozinha com espera exponencial e jitter (2 s até 2 min). Sessão encerrada no celular (loggedOut) apaga a sessão salva, avisa o lojista/dono e espera novo QR.
- Watchdog de 1 em 1 minuto: religa sessões salvas que pararam, força reconexão de sockets mortos e **avisa o dono pelo WhatsApp quando uma sessão fica mais de 5 min fora** (e quando volta).
- Banco: timeouts (conexão 15 s, comando 30 s) e repetição em erros transitórios do Neon. Erro ao conectar é sempre repetido; queda no meio do comando só repete leitura, para nunca aplicar uma escrita duas vezes.
- Fila de envio no Postgres: falha volta para a fila com espera crescente (até 8 tentativas, depois fica visível no painel com "Reenviar"); mensagem presa por queda no meio volta à fila. Garantia "pelo menos uma vez": se o processo cair exatamente depois de enviar e antes de marcar, a mensagem pode sair de novo.
- SIGTERM (deploy/reinício do Render): para de aceitar requisições, espera a rotina em andamento, fecha os sockets **sem deslogar** e fecha o pool.
