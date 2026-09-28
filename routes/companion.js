// ─────────────────────────────────────────────────────────────
// routes/companion.js — Pixels Dojo Companion landing page
// ─────────────────────────────────────────────────────────────
// Static marketing page. No API calls, no DB access — just renders
// the EJS view with the current user in the header nav.

var express = require('express');
var router  = express.Router();

router.get('/', function(req, res) {
  res.render('companion', {
    user: (req.session && req.session.user) ? req.session.user : null
  });
});

module.exports = router;
