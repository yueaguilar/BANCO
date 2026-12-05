CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    fullname TEXT,
    email TEXT UNIQUE,
    birthdate DATE,
    phone TEXT,
    password TEXT,
    role VARCHAR(24) NOT NULL DEFAULT 'customer'
        CHECK (role IN ('customer', 'admin')),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(24) NOT NULL DEFAULT 'customer';
UPDATE users SET role = 'customer' WHERE role IS NULL OR role NOT IN ('customer', 'admin');
DO $$
BEGIN
    ALTER TABLE users
    ADD CONSTRAINT users_role_allowed CHECK (role IN ('customer', 'admin'));
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS auth_sessions (
    id UUID PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    refresh_token_hash CHAR(64) NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    last_activity TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    status VARCHAR(16) NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'revoked', 'expired', 'suspicious')),
    revoked_at TIMESTAMPTZ,
    device_info JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_status
    ON auth_sessions (user_id, status, last_activity DESC);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiration
    ON auth_sessions (expires_at)
    WHERE status = 'active';

CREATE TABLE IF NOT EXISTS auth_login_attempts (
    login_key CHAR(64) PRIMARY KEY,
    window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)
);
CREATE INDEX IF NOT EXISTS idx_auth_login_attempts_window
    ON auth_login_attempts (window_started_at);

CREATE TABLE IF NOT EXISTS auth_audit_log (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    event_type VARCHAR(40) NOT NULL,
    session_id UUID,
    ip_address INET,
    user_agent TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_auth_audit_user_created_at
    ON auth_audit_log (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS phone_verifications (
    phone VARCHAR(10) PRIMARY KEY,
    code_hash CHAR(64),
    expires_at TIMESTAMPTZ,
    failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
    last_sent_at TIMESTAMPTZ,
    verified_until TIMESTAMPTZ,
    verified_purpose VARCHAR(30)
);

ALTER TABLE phone_verifications ADD COLUMN IF NOT EXISTS verified_purpose VARCHAR(30);

CREATE TABLE IF NOT EXISTS sms_ip_rate_limits (
    ip_key CHAR(64) PRIMARY KEY,
    window_started_at TIMESTAMPTZ NOT NULL,
    request_count INTEGER NOT NULL CHECK (request_count >= 0)
);
CREATE INDEX IF NOT EXISTS idx_sms_ip_rate_limits_window
    ON sms_ip_rate_limits (window_started_at);

CREATE TABLE IF NOT EXISTS cuentas (
    id SERIAL PRIMARY KEY,
    usuario_id INTEGER NOT NULL,
    numero_cuenta VARCHAR(10) UNIQUE NOT NULL,
    saldo NUMERIC(12,2) NOT NULL DEFAULT 0.00,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_usuario
        FOREIGN KEY (usuario_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);

UPDATE cuentas SET saldo = 0 WHERE saldo IS NULL;
ALTER TABLE cuentas ALTER COLUMN saldo SET DEFAULT 0.00;
ALTER TABLE cuentas ALTER COLUMN saldo SET NOT NULL;

CREATE TABLE IF NOT EXISTS tarjetas (
    id SERIAL PRIMARY KEY,
    cuenta_id INTEGER NOT NULL,
    numero_tarjeta VARCHAR(19) UNIQUE NOT NULL,
    mes_expiracion INTEGER NOT NULL,
    anio_expiracion INTEGER NOT NULL,
    nip_hash TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_cuenta
        FOREIGN KEY (cuenta_id)
        REFERENCES cuentas(id)
        ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS temporary_nip_attempts (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
    blocked_until TIMESTAMPTZ,
    last_success_at TIMESTAMPTZ,
    nip_hash TEXT,
    expires_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE temporary_nip_attempts ADD COLUMN IF NOT EXISTS nip_hash TEXT;
ALTER TABLE temporary_nip_attempts ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS contador_intentos_nip (
    dispositivo_id VARCHAR(100) NOT NULL,
    numero_cuenta VARCHAR(10) NOT NULL,
    intentos INTEGER NOT NULL DEFAULT 0 CHECK (intentos >= 0),
    bloqueado_hasta TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (dispositivo_id, numero_cuenta)
);

CREATE TABLE IF NOT EXISTS contadores (
    id SERIAL PRIMARY KEY,
    dispositivo_id VARCHAR(100) NOT NULL,
    cantidad_billetes INTEGER NOT NULL CHECK (cantidad_billetes >= 0),
    fecha_hora TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    lote_id UUID
);

ALTER TABLE contadores ADD COLUMN IF NOT EXISTS lote_id UUID;
UPDATE contadores SET lote_id = gen_random_uuid() WHERE lote_id IS NULL;
ALTER TABLE contadores ALTER COLUMN lote_id SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_contadores_dispositivo_lote
    ON contadores (dispositivo_id, lote_id)
    WHERE lote_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_contadores_pendientes
    ON contadores (dispositivo_id, created_at DESC)
    WHERE cantidad_billetes > 0;

CREATE TABLE IF NOT EXISTS depositos (
    id BIGSERIAL PRIMARY KEY,
    operacion_id UUID NOT NULL UNIQUE,
    cuenta_id INTEGER NOT NULL REFERENCES cuentas(id) ON DELETE RESTRICT,
    contador_id INTEGER NOT NULL REFERENCES contadores(id) ON DELETE RESTRICT,
    denominacion INTEGER NOT NULL CHECK (denominacion IN (20, 50, 100, 200, 500)),
    cantidad_billetes INTEGER NOT NULL CHECK (cantidad_billetes BETWEEN 1 AND 10000),
    importe NUMERIC(12,2) NOT NULL CHECK (importe > 0),
    estado VARCHAR(20) NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente', 'confirmado', 'cancelado')),
    saldo_resultante NUMERIC(12,2),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    confirmado_at TIMESTAMPTZ,
    CONSTRAINT ck_deposito_importe CHECK (importe = denominacion * cantidad_billetes),
    CONSTRAINT ck_deposito_confirmacion CHECK (
        (estado = 'pendiente' AND confirmado_at IS NULL AND saldo_resultante IS NULL)
        OR (estado = 'confirmado' AND confirmado_at IS NOT NULL AND saldo_resultante IS NOT NULL)
        OR (estado = 'cancelado' AND confirmado_at IS NULL AND saldo_resultante IS NULL)
    )
);

ALTER TABLE depositos DROP CONSTRAINT IF EXISTS depositos_contador_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_depositos_contador_activo
    ON depositos (contador_id)
    WHERE estado <> 'cancelado';
CREATE INDEX IF NOT EXISTS idx_depositos_cuenta_created_at
    ON depositos (cuenta_id, created_at DESC);

CREATE TABLE IF NOT EXISTS commercial_merchants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(160) NOT NULL CHECK (length(name) BETWEEN 2 AND 160),
    account_id INTEGER NOT NULL UNIQUE REFERENCES cuentas(id) ON DELETE RESTRICT,
    active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS commercial_payment_authorizations (
    id UUID PRIMARY KEY,
    merchant_id UUID NOT NULL REFERENCES commercial_merchants(id) ON DELETE RESTRICT,
    amount_minor BIGINT NOT NULL CHECK (amount_minor BETWEEN 1 AND 999999999999),
    currency CHAR(3) NOT NULL CHECK (currency = 'MXN'),
    order_reference VARCHAR(120) NOT NULL,
    callback_url TEXT NOT NULL CHECK (callback_url LIKE 'https://%'),
    state_hash BYTEA NOT NULL UNIQUE,
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'consumed', 'rejected', 'expired', 'cancelled')),
    customer_user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
    customer_account_id INTEGER REFERENCES cuentas(id) ON DELETE RESTRICT,
    authorization_code_hash BYTEA UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    approved_at TIMESTAMPTZ,
    code_expires_at TIMESTAMPTZ,
    UNIQUE (merchant_id, order_reference),
    CHECK ((status = 'pending' AND approved_at IS NULL AND authorization_code_hash IS NULL)
        OR (status IN ('approved', 'consumed') AND approved_at IS NOT NULL AND authorization_code_hash IS NOT NULL)
        OR status IN ('rejected', 'expired', 'cancelled'))
);

CREATE TABLE IF NOT EXISTS commercial_payments (
    transaction_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_session_id UUID NOT NULL UNIQUE REFERENCES commercial_payment_authorizations(id) ON DELETE RESTRICT,
    merchant_id UUID NOT NULL REFERENCES commercial_merchants(id) ON DELETE RESTRICT,
    order_reference VARCHAR(120) NOT NULL,
    customer_account_id INTEGER NOT NULL REFERENCES cuentas(id) ON DELETE RESTRICT,
    merchant_account_id INTEGER NOT NULL REFERENCES cuentas(id) ON DELETE RESTRICT,
    amount_minor BIGINT NOT NULL CHECK (amount_minor BETWEEN 1 AND 999999999999),
    currency CHAR(3) NOT NULL CHECK (currency = 'MXN'),
    status VARCHAR(20) NOT NULL CHECK (status IN ('processing', 'paid', 'rejected', 'failed')),
    failure_code VARCHAR(48),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    confirmed_at TIMESTAMPTZ,
    UNIQUE (merchant_id, order_reference),
    CHECK ((status = 'paid' AND confirmed_at IS NOT NULL AND failure_code IS NULL)
        OR (status = 'processing' AND confirmed_at IS NULL AND failure_code IS NULL)
        OR (status IN ('rejected', 'failed') AND confirmed_at IS NULL AND failure_code IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS movimientos (
    id BIGSERIAL PRIMARY KEY,
    cuenta_id INTEGER NOT NULL REFERENCES cuentas(id) ON DELETE RESTRICT,
    tipo VARCHAR(40) NOT NULL,
    monto NUMERIC(12,2) NOT NULL CHECK (monto > 0),
    descripcion TEXT NOT NULL,
    referencia_id UUID NOT NULL UNIQUE,
    payment_transaction_id UUID REFERENCES commercial_payments(transaction_id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE movimientos ADD COLUMN IF NOT EXISTS payment_transaction_id UUID
    REFERENCES commercial_payments(transaction_id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_movimientos_cuenta_created_at
    ON movimientos (cuenta_id, created_at DESC);
