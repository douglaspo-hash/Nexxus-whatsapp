-- 002: Painel do Dono, propaganda por grupo, log de erros

-- Propaganda liga/desliga por grupo (lojas: ligada por padrão; central: o dono escolhe — ver refreshGroups)
ALTER TABLE wa_groups ADD COLUMN IF NOT EXISTS promo_enabled boolean NOT NULL DEFAULT true;

-- Link de uso único para definir/redefinir a senha do Painel do Dono (só o hash fica no banco)
CREATE TABLE IF NOT EXISTS owner_setup_tokens (
  token_hash text PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL
);

-- Sessões do Painel do Dono (cookie HttpOnly; só o hash do id fica no banco)
CREATE TABLE IF NOT EXISTS owner_sessions (
  sid_hash text PRIMARY KEY,
  csrf text NOT NULL,
  ip text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL
);

-- Erros estruturados (visíveis no Painel do Dono → Saúde)
CREATE TABLE IF NOT EXISTS error_log (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source text NOT NULL,
  session text,
  message text NOT NULL,
  stack text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS error_log_created_idx ON error_log (created_at DESC);

-- Fila: quando a mensagem foi reservada para envio (para devolver à fila se o processo travar no meio)
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS locked_at timestamptz;
