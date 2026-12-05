'use strict';

module.exports = function requireManagedPaymentSession(req, res, next) {
  if (!req.user?.sessionId) {
    return res.status(401).json({ success: false, error: 'managed_bank_session_required' });
  }
  return next();
};