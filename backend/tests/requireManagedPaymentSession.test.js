'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const requireManagedPaymentSession = require('../src/middleware/requireManagedPaymentSession');

function responseDouble() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('rejects legacy authentication without a managed SMS session', () => {
  const res = responseDouble();
  let continued = false;
  requireManagedPaymentSession({ user: { id: 8, sessionId: null } }, res, () => { continued = true; });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.error, 'managed_bank_session_required');
  assert.equal(continued, false);
});

test('allows an active managed bank session to continue', () => {
  const res = responseDouble();
  let continued = false;
  requireManagedPaymentSession({ user: { id: 8, sessionId: 'session-id' } }, res, () => { continued = true; });
  assert.equal(continued, true);
});