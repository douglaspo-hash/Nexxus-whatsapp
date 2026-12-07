-- Construtor de lojas (WhatsApp) — esquema inicial
-- Valores em dinheiro sempre em centavos (inteiro). Datas sempre timestamptz.

CREATE TABLE IF NOT EXISTS settings (
  k text PRIMARY KEY,
  v text NOT NULL
);

-- Pessoas que falam com o número central da plataforma (lojistas e interessados)
CREATE TABLE IF NOT EXISTS platform_users (
  phone text PRIMARY KEY,               -- só dígitos, ex.: 5535999999999
  jid text NOT NULL,
  name text,
  ref_code text NOT NULL UNIQUE,
  referred_by text,                     -- ref_code de quem indicou
  trial_used boolean NOT NULL DEFAULT false,
  referral_rewarded boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS plans (
  id integer PRIMARY KEY,
  name text NOT NULL,
  days integer NOT NULL CHECK (days > 0),
  price_cents integer NOT NULL CHECK (price_cents > 0),
  label text,                           -- ex.: "−10%"
  active boolean NOT NULL DEFAULT true,
  sort integer NOT NULL DEFAULT 0
);

INSERT INTO plans (id, name, days, price_cents, label, sort) VALUES
  (1, 'Mensal', 30, 999, NULL, 1),
  (2, 'Trimestral', 90, 2690, '−10%', 2),
  (3, 'Anual', 365, 8990, '−26%', 3)
ON CONFLICT (id) DO NOTHING;

-- Cupons de plano: desconto (pct) OU dias grátis (bonus_days, resgatado direto)
CREATE TABLE IF NOT EXISTS plan_coupons (
  code text PRIMARY KEY,
  pct integer CHECK (pct IS NULL OR (pct > 0 AND pct < 100)),
  bonus_days integer CHECK (bonus_days IS NULL OR bonus_days > 0),
  max_uses integer,
  uses integer NOT NULL DEFAULT 0,
  expires_at timestamptz,
  active boolean NOT NULL DEFAULT true,
  CHECK (pct IS NOT NULL OR bonus_days IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS plan_coupon_redemptions (
  code text NOT NULL REFERENCES plan_coupons(code),
  phone text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (code, phone)
);

CREATE TABLE IF NOT EXISTS stores (
  id text PRIMARY KEY,
  owner_phone text NOT NULL UNIQUE REFERENCES platform_users(phone),
  name text NOT NULL,
  welcome text,
  support_text text,
  expires_at timestamptz NOT NULL,
  expiry_warned_for timestamptz,        -- evita repetir o aviso de vencimento
  blocked boolean NOT NULL DEFAULT false,
  partner boolean NOT NULL DEFAULT false,
  listed_platform boolean NOT NULL DEFAULT false,
  wa_phone text,
  wa_status text NOT NULL DEFAULT 'desconectado',  -- desconectado | aguardando_qr | conectado | caiu
  wa_status_at timestamptz,
  mp_token_enc text,                    -- access token do Mercado Pago DO LOJISTA (AES-256-GCM)
  mp_webhook_secret_enc text,           -- assinatura secreta do webhook do lojista (opcional)
  hook_key text NOT NULL UNIQUE,        -- segredo na URL do webhook da loja
  -- Pix por chave (aprovação manual), alternativa ao Mercado Pago
  pix_key text,
  pix_name text,
  pix_city text,
  pix_mode text NOT NULL DEFAULT 'auto',  -- auto: Mercado Pago (chave só se o MP falhar) | chave: sempre chave, aprovação manual
  banner bytea,
  banner_mime text,
  footer text,
  review_min_stars integer NOT NULL DEFAULT 4,
  ai_enabled boolean NOT NULL DEFAULT false,
  cashback_pct integer NOT NULL DEFAULT 0 CHECK (cashback_pct BETWEEN 0 AND 50),
  created_at timestamptz NOT NULL
);

-- Pedidos de plano (Pix no Mercado Pago DO DONO da plataforma)
CREATE TABLE IF NOT EXISTS platform_orders (
  id text PRIMARY KEY,
  pay_id text UNIQUE,
  phone text NOT NULL,
  store_id text NOT NULL REFERENCES stores(id),
  plan_id integer NOT NULL REFERENCES plans(id),
  days integer NOT NULL,
  amount_cents integer NOT NULL,
  coupon text,
  status text NOT NULL DEFAULT 'pendente',   -- pendente | pago | expirado
  copia_cola text,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  paid_at timestamptz
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  store_id text NOT NULL REFERENCES stores(id),
  phone text NOT NULL,
  plan_id integer,
  days integer NOT NULL,
  amount_cents integer NOT NULL,
  platform_order_id text UNIQUE,
  source text NOT NULL,                 -- pix | cupom | indicacao | teste | admin
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  store_id text NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  name text NOT NULL,
  sort integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS products (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  store_id text NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  category_id integer REFERENCES categories(id) ON DELETE SET NULL,
  name text NOT NULL,
  description text,
  price_cents integer NOT NULL CHECK (price_cents > 0),
  type text NOT NULL CHECK (type IN ('estoque', 'link', 'texto', 'arquivo', 'grupo')),
  fixed_content_enc text,               -- tipos link/texto: mesmo conteúdo para todos
  file_data bytea,                      -- tipo arquivo
  file_name text,
  file_mime text,
  photo bytea,
  photo_mime text,
  group_jid text,                       -- tipo grupo
  access_days integer,                  -- tipo grupo: validade (NULL = vitalício)
  max_per_order integer NOT NULL DEFAULT 10,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL
);

-- Itens de estoque (contas, códigos, links) — conteúdo criptografado
CREATE TABLE IF NOT EXISTS stock_items (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  store_id text NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  product_id integer NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  content_enc text NOT NULL,
  order_id text,
  sold_at timestamptz,
  created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS stock_available_idx ON stock_items (product_id, id) WHERE order_id IS NULL;

CREATE TABLE IF NOT EXISTS customers (
  store_id text NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  jid text NOT NULL,
  phone text,
  name text,
  balance_cents integer NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  blocked boolean NOT NULL DEFAULT false,
  first_inbound_at timestamptz,
  last_inbound_at timestamptz,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (store_id, jid)
);

CREATE TABLE IF NOT EXISTS coupons (
  store_id text NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  code text NOT NULL,
  pct integer NOT NULL CHECK (pct > 0 AND pct <= 100),
  max_uses integer,
  uses integer NOT NULL DEFAULT 0,
  expires_at timestamptz,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (store_id, code)
);

CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY,
  store_id text NOT NULL REFERENCES stores(id),
  customer_jid text NOT NULL,
  product_id integer NOT NULL REFERENCES products(id),
  product_name text NOT NULL,
  qty integer NOT NULL CHECK (qty > 0),
  unit_cents integer NOT NULL,
  discount_cents integer NOT NULL DEFAULT 0,
  total_cents integer NOT NULL,
  coupon text,
  pay_method text NOT NULL,             -- pix_mp | pix_chave | saldo
  pay_id text UNIQUE,
  status text NOT NULL,                 -- pendente | entregue | sem_estoque | expirado | cancelado
  balance_used_cents integer NOT NULL DEFAULT 0,
  claimed_paid_at timestamptz,          -- Pix por chave: cliente disse "já paguei"
  copia_cola text,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  paid_at timestamptz,
  delivered_at timestamptz,
  reminded boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS orders_store_idx ON orders (store_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_pending_idx ON orders (status, expires_at) WHERE status = 'pendente';

-- Uma linha por pedido entregue: a chave primária garante que nada é entregue duas vezes
CREATE TABLE IF NOT EXISTS deliveries (
  order_id text PRIMARY KEY REFERENCES orders(id),
  store_id text NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS group_access (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  store_id text NOT NULL REFERENCES stores(id),
  order_id text NOT NULL UNIQUE REFERENCES orders(id),
  group_jid text NOT NULL,
  customer_jid text NOT NULL,
  method text,                          -- adicionado | convite | pendente
  expires_at timestamptz,
  warned_at timestamptz,
  removed_at timestamptz,
  created_at timestamptz NOT NULL
);

-- Grupos em que o número da loja está (atualizado pela conexão)
CREATE TABLE IF NOT EXISTS wa_groups (
  session text NOT NULL,                -- 'central' ou id da loja
  jid text NOT NULL,
  subject text,
  is_member boolean NOT NULL DEFAULT true,
  is_admin boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (session, jid)
);

CREATE TABLE IF NOT EXISTS promo_schedules (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  store_id text NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  group_jid text NOT NULL,
  text text NOT NULL,
  image bytea,
  image_mime text,
  times text[] NOT NULL,                -- horários HH:MM (America/Sao_Paulo), máx. 3
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS promo_posts (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session text NOT NULL,
  group_jid text NOT NULL,
  schedule_id integer NOT NULL DEFAULT 0,  -- 0 = post automático da plataforma
  kind text NOT NULL DEFAULT 'agendado',   -- agendado | loja_nova | oferta_do_dia | sorteio | compre_sem_medo | planos
  slot_key text NOT NULL,               -- ex.: 2026-12-07T09:00
  scheduled_for timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (session, group_jid, schedule_id, slot_key)
);
CREATE INDEX IF NOT EXISTS promo_posts_group_idx ON promo_posts (session, group_jid, scheduled_for);

-- Sessões do WhatsApp (Baileys) — valores criptografados
CREATE TABLE IF NOT EXISTS wa_auth (
  session text NOT NULL,
  k text NOT NULL,
  v_enc text NOT NULL,
  PRIMARY KEY (session, k)
);

-- Fila de saída: tudo que o bot envia passa por aqui (atraso humano, antiban)
CREATE TABLE IF NOT EXISTS outbox (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session text NOT NULL,                -- 'central' ou id da loja
  jid text NOT NULL,
  kind text NOT NULL,                   -- text | image | document | group_add | group_remove
  payload jsonb NOT NULL,
  not_before timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pendente',   -- pendente | enviado | erro | bloqueado
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  dedupe_key text UNIQUE,
  created_at timestamptz NOT NULL,
  sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS outbox_due_idx ON outbox (session, not_before) WHERE status = 'pendente';

-- Estado da conversa (menus numerados) e modo atendimento humano
CREATE TABLE IF NOT EXISTS conversations (
  session text NOT NULL,
  jid text NOT NULL,
  state jsonb NOT NULL DEFAULT '{}'::jsonb,
  human_until timestamptz,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (session, jid)
);

-- Avaliação da loja pelo cliente (o bot pede depois de cada compra)
CREATE TABLE IF NOT EXISTS store_reviews (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  store_id text NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  order_id text NOT NULL UNIQUE,
  customer_jid text NOT NULL,
  stars integer NOT NULL CHECK (stars BETWEEN 1 AND 5),
  comment text,
  created_at timestamptz NOT NULL
);

-- Avisos/novidades: NÃO são disparados em massa. Cada pessoa recebe o aviso
-- na próxima vez que ela mesma mandar mensagem (regra antiban).
CREATE TABLE IF NOT EXISTS notices (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session text NOT NULL,                -- 'central' ou id da loja
  audience text NOT NULL,               -- lojistas | todos | clientes
  text text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS notice_seen (
  notice_id integer NOT NULL REFERENCES notices(id) ON DELETE CASCADE,
  jid text NOT NULL,
  PRIMARY KEY (notice_id, jid)
);

-- Avaliação da plataforma pelo lojista
CREATE TABLE IF NOT EXISTS reviews (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone text NOT NULL UNIQUE,
  stars integer NOT NULL CHECK (stars BETWEEN 1 AND 5),
  comment text,
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS login_tokens (
  token_hash text PRIMARY KEY,
  store_id text NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);

CREATE TABLE IF NOT EXISTS panel_sessions (
  sid_hash text PRIMARY KEY,
  store_id text NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  csrf text NOT NULL,
  expires_at timestamptz NOT NULL
);

-- Eventos para métricas e auditoria (vendas, atendimento humano, IA, moderação)
CREATE TABLE IF NOT EXISTS events (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  store_id text,
  kind text NOT NULL,
  data jsonb,
  created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS events_kind_idx ON events (kind, created_at);
