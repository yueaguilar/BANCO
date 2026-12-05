'use strict';

const crypto = require('node:crypto');
const express = require('express');
const pool = require('../database');
const authenticateUser = require('../middleware/authenticateUser');
const requireManagedPaymentSession = require('../middleware/requireManagedPaymentSession');
const requireRole = require('../middleware/requireRole');

const router = express.Router();
const SERVICE_HEADER = 'x-apibanco-service-token';
const MAX_MINOR_UNITS = 999999999999;
const AUTH_TTL_MINUTES = 10;

function timingSafeSecret(expected, provided) {
  if (!expected || !provided) return false;
  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);
  return expectedBuffer.length === providedBuffer.length && crypto.timingSafeEqual(expectedBuffer, providedBuffer);
}

function requireApiBancoService(req, res, next) {
  const expected = process.env.APIBANCO_SERVICE_TOKEN || '';
  if (expected.length < 32) return res.status(503).json({ success: false, error: 'service_auth_not_configured' });
  if (!timingSafeSecret(expected, req.get(SERVICE_HEADER) || '')) {
    return res.status(401).json({ success: false, error: 'service_auth_required' });
  }
  return next();
}

function validUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function hashCode(code) {
  return crypto.createHash('sha256').update(code).digest();
}

function validCallback(value) {
  try {
    const callback = new URL(value);
    const configured = new URL(process.env.APIBANCO_CALLBACK_URL || 'https://apibanco-4ytc.onrender.com/v1/checkout/bank-callback');
    return callback.protocol === 'https:' && callback.origin === configured.origin && callback.pathname === configured.pathname;
  } catch { return false; }
}

function responseError(res, status, error) {
  return res.status(status).json({ success: false, error });
}

// Solo un administrador bancario verificado puede asociar una cuenta de Banco KIKE con un comercio.
router.post('/api/admin/integration-merchants', authenticateUser, requireRole('admin'), async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const accountNumber = typeof req.body?.accountNumber === 'string' ? req.body.accountNumber.trim() : '';
  if (name.length < 2 || name.length > 160 || !/^\d{10}$/.test(accountNumber)) {
    return responseError(res, 400, 'invalid_merchant');
  }
  try {
    const result = await pool.query(
      `INSERT INTO commercial_merchants (name, account_id)
       SELECT $1, id FROM cuentas WHERE numero_cuenta = $2
       RETURNING id, name, active, created_at`,
      [name, accountNumber]
    );
    if (!result.rowCount) return responseError(res, 404, 'bank_account_not_found');
    return res.status(201).json({ success: true, data: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return responseError(res, 409, 'account_already_assigned');
    console.error('Commercial merchant registration failed:', error?.code || error?.name || 'unknown');
    return responseError(res, 500, 'merchant_registration_failed');
  }
});

router.get('/api/integrations/merchants/:id', requireApiBancoService, async (req, res) => {
  if (!validUuid(req.params.id)) return responseError(res, 400, 'invalid_merchant_id');
  try {
    const result = await pool.query(
      `SELECT id, name, active FROM commercial_merchants WHERE id = $1`,
      [req.params.id]
    );
    if (!result.rowCount) return responseError(res, 404, 'merchant_not_found');
    return res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    console.error('Commercial merchant lookup failed:', error?.code || error?.name || 'unknown');
    return responseError(res, 500, 'merchant_lookup_failed');
  }
});

router.post('/api/integrations/payment-authorizations', requireApiBancoService, async (req, res) => {
  const { id, merchantId, amountMinor, currency, orderReference, callbackUrl, state } = req.body || {};
  if (!validUuid(id) || !validUuid(merchantId) || !Number.isSafeInteger(amountMinor) || amountMinor < 1 || amountMinor > MAX_MINOR_UNITS
    || currency !== 'MXN' || typeof orderReference !== 'string' || !/^[A-Za-z0-9._:-]{1,120}$/.test(orderReference)
    || typeof state !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(state) || !validCallback(callbackUrl)) {
    return responseError(res, 400, 'invalid_payment_authorization');
  }
  try {
    const merchant = await pool.query(
      'SELECT id, name, active FROM commercial_merchants WHERE id = $1',
      [merchantId]
    );
    if (!merchant.rowCount || !merchant.rows[0].active) return responseError(res, 404, 'merchant_unavailable');
    const created = await pool.query(
      `INSERT INTO commercial_payment_authorizations
       (id, merchant_id, amount_minor, currency, order_reference, callback_url, state_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW() + ($8 * INTERVAL '1 minute'))
       ON CONFLICT (id) DO NOTHING
       RETURNING id, expires_at`,
      [id, merchantId, amountMinor, currency, orderReference, callbackUrl, hashCode(state), AUTH_TTL_MINUTES]
    );
    if (!created.rowCount) {
      const existing = await pool.query(
        `SELECT id, merchant_id, amount_minor, currency, order_reference, callback_url, state_hash, expires_at
         FROM commercial_payment_authorizations WHERE id = $1`, [id]
      );
      const row = existing.rows[0];
      const same = row && row.merchant_id === merchantId && Number(row.amount_minor) === amountMinor
        && row.currency === currency && row.order_reference === orderReference && row.callback_url === callbackUrl
        && crypto.timingSafeEqual(Buffer.from(row.state_hash), hashCode(state));
      if (!same) return responseError(res, 409, 'authorization_id_conflict');
      return res.status(200).json({ success: true, data: {
        id: row.id,
        authorizationUrl: `${process.env.BANK_FRONTEND_URL || 'https://bancokike-45795.web.app'}/autorizar-pago/${row.id}`,
        expiresAt: row.expires_at
      } });
    }
    return res.status(201).json({ success: true, data: {
      id: created.rows[0].id,
      authorizationUrl: `${process.env.BANK_FRONTEND_URL || 'https://bancokike-45795.web.app'}/autorizar-pago/${created.rows[0].id}`,
      expiresAt: created.rows[0].expires_at
    } });
  } catch (error) {
    if (error.code === '23505') return responseError(res, 409, 'order_already_has_payment_authorization');
    console.error('Payment authorization creation failed:', error?.code || error?.name || 'unknown');
    return responseError(res, 500, 'payment_authorization_failed');
  }
});

router.post('/api/integrations/payment-authorizations/:id/cancel', requireApiBancoService, async (req, res) => {
  if (!validUuid(req.params.id)) return responseError(res, 400, 'invalid_authorization_id');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `SELECT id, status, expires_at FROM commercial_payment_authorizations WHERE id=$1 FOR UPDATE`,
      [req.params.id]
    );
    if (!result.rowCount) { await client.query('ROLLBACK'); return responseError(res, 404, 'authorization_not_found'); }
    const authorization = result.rows[0];
    if (authorization.status === 'cancelled') {
      await client.query('COMMIT');
      return res.json({ success: true, data: { id: authorization.id, status: 'cancelled' } });
    }
    if (authorization.status !== 'pending' || new Date(authorization.expires_at).getTime() <= Date.now()) {
      if (authorization.status === 'pending') {
        await client.query(`UPDATE commercial_payment_authorizations SET status='expired' WHERE id=$1`, [authorization.id]);
        await client.query('COMMIT');
      } else {
        await client.query('ROLLBACK');
      }
      return responseError(res, 409, 'authorization_not_cancellable');
    }
    await client.query(`UPDATE commercial_payment_authorizations SET status='cancelled' WHERE id=$1`, [authorization.id]);
    await client.query(
      `INSERT INTO auth_audit_log (user_id,event_type,session_id,ip_address,user_agent)
       VALUES (NULL,'commercial_payment_cancelled',NULL,$1,'APIBANCO')`,
      [req.ip || null]
    );
    await client.query('COMMIT');
    return res.json({ success: true, data: { id: authorization.id, status: 'cancelled' } });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Commercial payment cancellation failed:', error?.code || error?.name || 'unknown');
    return responseError(res, 500, 'payment_cancellation_failed');
  } finally { client.release(); }
});

router.get('/api/integrations/payment-authorizations/:id', authenticateUser, async (req, res) => {
  if (!validUuid(req.params.id)) return responseError(res, 400, 'invalid_authorization_id');
  try {
    const result = await pool.query(
      `SELECT a.id, a.amount_minor, a.currency, a.order_reference, a.status, a.expires_at,
              m.name AS merchant_name
       FROM commercial_payment_authorizations a
       JOIN commercial_merchants m ON m.id = a.merchant_id
       WHERE a.id = $1`, [req.params.id]
    );
    if (!result.rowCount) return responseError(res, 404, 'authorization_not_found');
    const row = result.rows[0];
    if (row.status === 'pending' && new Date(row.expires_at).getTime() <= Date.now()) {
      await pool.query(`UPDATE commercial_payment_authorizations SET status = 'expired' WHERE id = $1 AND status = 'pending'`, [req.params.id]);
      row.status = 'expired';
    }
    return res.json({ success: true, data: row });
  } catch (error) {
    console.error('Payment authorization lookup failed:', error?.code || error?.name || 'unknown');
    return responseError(res, 500, 'authorization_lookup_failed');
  }
});

router.post('/api/integrations/payment-authorizations/:id/approve', authenticateUser, requireManagedPaymentSession, async (req, res) => {
  if (!validUuid(req.params.id)) return responseError(res, 400, 'invalid_authorization_id');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const request = await client.query(
      `SELECT id, merchant_id, amount_minor, currency, order_reference, callback_url,
              state_hash, status, expires_at
       FROM commercial_payment_authorizations WHERE id = $1 FOR UPDATE`, [req.params.id]
    );
    if (!request.rowCount) { await client.query('ROLLBACK'); return responseError(res, 404, 'authorization_not_found'); }
    const authorization = request.rows[0];
    if (authorization.status !== 'pending' || new Date(authorization.expires_at).getTime() <= Date.now()) {
      await client.query(`UPDATE commercial_payment_authorizations SET status = 'expired' WHERE id = $1 AND status = 'pending'`, [req.params.id]);
      await client.query('COMMIT');
      return responseError(res, 409, 'authorization_expired_or_already_used');
    }
    const account = await client.query(
      'SELECT id FROM cuentas WHERE usuario_id = $1 ORDER BY id LIMIT 1', [req.user.id]
    );
    if (!account.rowCount) { await client.query('ROLLBACK'); return responseError(res, 404, 'customer_account_not_found'); }
    const code = crypto.randomBytes(32).toString('base64url');
    const stateResult = await client.query('SELECT encode($1::bytea, \'hex\') AS state_hash', [authorization.state_hash]);
    const stateHashHex = stateResult.rows[0].state_hash;
    const redirect = new URL(authorization.callback_url);
    redirect.searchParams.set('code', code);
    redirect.searchParams.set('state_hash', stateHashHex);
    await client.query(
      `UPDATE commercial_payment_authorizations
       SET status = 'approved', customer_user_id = $2, customer_account_id = $3,
           authorization_code_hash = $4, approved_at = NOW(), code_expires_at = NOW() + INTERVAL '2 minutes'
       WHERE id = $1`,
      [authorization.id, req.user.id, account.rows[0].id, hashCode(code)]
    );
    await client.query(
      `INSERT INTO auth_audit_log (user_id, event_type, session_id, ip_address, user_agent)
       VALUES ($1, 'commercial_payment_authorized', $2, $3, $4)`,
      [req.user.id, req.user.sessionId || null, req.ip || null, String(req.get('user-agent') || '').slice(0, 512)]
    );
    await client.query('COMMIT');
    return res.json({ success: true, data: {
      redirectUrl: redirect.toString(),
      amountMinor: Number(authorization.amount_minor),
      currency: authorization.currency,
      orderReference: authorization.order_reference
    } });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Payment authorization approval failed:', error?.code || error?.name || 'unknown');
    return responseError(res, 500, 'payment_authorization_failed');
  } finally { client.release(); }
});

router.post('/api/integrations/payments', requireApiBancoService, async (req, res) => {
  const { sessionId, authorizationCode } = req.body || {};
  if (!validUuid(sessionId) || typeof authorizationCode !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(authorizationCode)) {
    return responseError(res, 400, 'invalid_payment_request');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      `SELECT transaction_id, external_session_id, order_reference, amount_minor, currency, status, failure_code, created_at, confirmed_at
       FROM commercial_payments WHERE external_session_id = $1 FOR UPDATE`, [sessionId]
    );
    if (existing.rowCount) {
      await client.query('COMMIT');
      return res.status(200).json({ success: true, data: existing.rows[0], duplicate: true });
    }

    const auth = await client.query(
      `SELECT a.*, m.account_id AS merchant_account_id, m.active AS merchant_active
       FROM commercial_payment_authorizations a
       JOIN commercial_merchants m ON m.id = a.merchant_id
       WHERE a.id = $1 AND a.authorization_code_hash = $2
       FOR UPDATE OF a, m`, [sessionId, hashCode(authorizationCode)]
    );
    if (!auth.rowCount) { await client.query('ROLLBACK'); return responseError(res, 401, 'invalid_authorization_code'); }
    const afterLockExisting = await client.query(
      `SELECT transaction_id, external_session_id, order_reference, amount_minor, currency, status, failure_code, created_at, confirmed_at
       FROM commercial_payments WHERE external_session_id = $1`, [sessionId]
    );
    if (afterLockExisting.rowCount) {
      await client.query('COMMIT');
      return res.status(200).json({ success: true, data: afterLockExisting.rows[0], duplicate: true });
    }
    const paymentAuthorization = auth.rows[0];
    if (paymentAuthorization.status !== 'approved' || !paymentAuthorization.merchant_active
      || new Date(paymentAuthorization.code_expires_at).getTime() <= Date.now()) {
      if (paymentAuthorization.status === 'approved' && new Date(paymentAuthorization.code_expires_at).getTime() <= Date.now()) {
        await client.query(`UPDATE commercial_payment_authorizations SET status = 'expired' WHERE id = $1 AND status = 'approved'`, [sessionId]);
        await client.query('COMMIT');
      } else {
        await client.query('ROLLBACK');
      }
      return responseError(res, 409, 'authorization_not_capturable');
    }
    if (paymentAuthorization.customer_account_id === paymentAuthorization.merchant_account_id) {
      await client.query(`UPDATE commercial_payment_authorizations SET status = 'rejected' WHERE id = $1 AND status = 'approved'`, [sessionId]);
      await client.query('COMMIT');
      return responseError(res, 409, 'customer_and_merchant_accounts_match');
    }

    const accountIds = [paymentAuthorization.customer_account_id, paymentAuthorization.merchant_account_id].sort((a, b) => a - b);
    const lockedAccounts = await client.query(
      `SELECT id, saldo FROM cuentas WHERE id = ANY($1::integer[]) ORDER BY id FOR UPDATE`, [accountIds]
    );
    if (lockedAccounts.rowCount !== 2) { await client.query('ROLLBACK'); return responseError(res, 404, 'payment_account_not_found'); }
    const customer = lockedAccounts.rows.find(row => row.id === paymentAuthorization.customer_account_id);
    const merchant = lockedAccounts.rows.find(row => row.id === paymentAuthorization.merchant_account_id);
    const amount = `${Math.floor(Number(paymentAuthorization.amount_minor) / 100)}.${String(Number(paymentAuthorization.amount_minor) % 100).padStart(2, '0')}`;
    const transactionId = crypto.randomUUID();
    const payment = await client.query(
      `INSERT INTO commercial_payments
       (transaction_id, external_session_id, merchant_id, order_reference, customer_account_id,
        merchant_account_id, amount_minor, currency, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'processing')
       RETURNING transaction_id`,
      [transactionId, sessionId, paymentAuthorization.merchant_id, paymentAuthorization.order_reference,
        paymentAuthorization.customer_account_id, paymentAuthorization.merchant_account_id,
        paymentAuthorization.amount_minor, paymentAuthorization.currency]
    );

    if (Number(customer.saldo) < Number(amount)) {
      const rejected = await client.query(
        `UPDATE commercial_payments SET status = 'rejected', failure_code = 'insufficient_funds'
         WHERE transaction_id = $1
         RETURNING transaction_id, external_session_id, order_reference, amount_minor, currency, status, failure_code, created_at, confirmed_at`,
        [payment.rows[0].transaction_id]
      );
      await client.query(`UPDATE commercial_payment_authorizations SET status = 'consumed' WHERE id = $1`, [sessionId]);
      await client.query('COMMIT');
      return res.status(200).json({ success: true, data: rejected.rows[0] });
    }

    const maxBalance = '9999999999.99';
    if (Number(merchant.saldo) + Number(amount) > Number(maxBalance)) {
      await client.query(
        `UPDATE commercial_payments SET status = 'rejected', failure_code = 'merchant_balance_limit' WHERE transaction_id = $1`,
        [transactionId]
      );
      await client.query(`UPDATE commercial_payment_authorizations SET status = 'consumed' WHERE id = $1`, [sessionId]);
      const rejected = await client.query(`SELECT transaction_id, external_session_id, order_reference, amount_minor, currency, status, failure_code, created_at, confirmed_at FROM commercial_payments WHERE transaction_id = $1`, [transactionId]);
      await client.query('COMMIT');
      return res.status(200).json({ success: true, data: rejected.rows[0] });
    }

    const debit = await client.query(
      `UPDATE cuentas SET saldo = saldo - $1 WHERE id = $2 AND saldo >= $1 RETURNING saldo`,
      [amount, paymentAuthorization.customer_account_id]
    );
    const credit = await client.query(
      `UPDATE cuentas SET saldo = saldo + $1 WHERE id = $2 AND saldo + $1 <= $3 RETURNING saldo`,
      [amount, paymentAuthorization.merchant_account_id, maxBalance]
    );
    if (!debit.rowCount || !credit.rowCount) throw new Error('payment_balance_update_failed');

    await client.query(
      `INSERT INTO movimientos (cuenta_id, tipo, monto, descripcion, referencia_id, payment_transaction_id)
       VALUES ($1, 'pago_comercial_debito', $2, $3, $4, $5),
              ($6, 'pago_comercial_credito', $2, $7, $8, $5)`,
      [paymentAuthorization.customer_account_id, amount, `Pago comercio · pedido ${paymentAuthorization.order_reference}`,
        crypto.randomUUID(), transactionId, paymentAuthorization.merchant_account_id,
        `Cobro comercio · pedido ${paymentAuthorization.order_reference}`, crypto.randomUUID()]
    );
    const confirmed = await client.query(
      `UPDATE commercial_payments SET status = 'paid', confirmed_at = NOW()
       WHERE transaction_id = $1
       RETURNING transaction_id, external_session_id, order_reference, amount_minor, currency, status, failure_code, created_at, confirmed_at`,
      [transactionId]
    );
    await client.query(`UPDATE commercial_payment_authorizations SET status = 'consumed' WHERE id = $1`, [sessionId]);
    await client.query(
      `INSERT INTO auth_audit_log (user_id, event_type, session_id, ip_address, user_agent)
       VALUES ($1, 'commercial_payment_captured', NULL, NULL, 'APIBANCO')`,
      [paymentAuthorization.customer_user_id]
    );
    await client.query('COMMIT');
    return res.status(201).json({ success: true, data: confirmed.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') {
      try {
        const existing = await pool.query(
          `SELECT transaction_id, external_session_id, order_reference, amount_minor, currency, status, failure_code, created_at, confirmed_at
           FROM commercial_payments WHERE external_session_id = $1`, [sessionId]
        );
        if (existing.rowCount) return res.status(200).json({ success: true, data: existing.rows[0], duplicate: true });
      } catch {}
      return responseError(res, 409, 'duplicate_payment_conflict');
    }
    console.error('Commercial payment processing failed:', error?.code || error?.name || 'unknown');
    return responseError(res, 500, 'payment_processing_failed');
  } finally { client.release(); }
});

router.get('/api/integrations/payments/by-session/:sessionId', requireApiBancoService, async (req, res) => {
  if (!validUuid(req.params.sessionId)) return responseError(res, 400, 'invalid_session_id');
  try {
    const result = await pool.query(
      `SELECT transaction_id, external_session_id, order_reference, amount_minor, currency,
              status, failure_code, created_at, confirmed_at
       FROM commercial_payments WHERE external_session_id = $1`, [req.params.sessionId]
    );
    if (result.rowCount) return res.json({ success: true, data: result.rows[0] });
    const auth = await pool.query(
      `SELECT id, status, expires_at, code_expires_at FROM commercial_payment_authorizations WHERE id = $1`, [req.params.sessionId]
    );
    if (!auth.rowCount) return responseError(res, 404, 'payment_session_not_found');
    const row = auth.rows[0];
    if (row.status === 'pending' && new Date(row.expires_at).getTime() <= Date.now()) {
      await pool.query(`UPDATE commercial_payment_authorizations SET status = 'expired' WHERE id = $1 AND status = 'pending'`, [row.id]);
      row.status = 'expired';
    }
    if (row.status === 'approved' && row.code_expires_at && new Date(row.code_expires_at).getTime() <= Date.now()) {
      await pool.query(`UPDATE commercial_payment_authorizations SET status = 'expired' WHERE id = $1 AND status = 'approved'`, [row.id]);
      row.status = 'expired';
    }
    return res.json({ success: true, data: { external_session_id: row.id, status: row.status } });
  } catch (error) {
    console.error('Commercial payment status lookup failed:', error?.code || error?.name || 'unknown');
    return responseError(res, 500, 'payment_status_lookup_failed');
  }
});

module.exports = router;
