// routes/same-site.js — is this form post from our own pages? (defence in depth for the admin Pixin tab; the session cookie is SameSite=Lax as well)
//
// Behind Railway's proxy and the custom domain the Host header the app sees is not always the address in the browser (www vs non-www, the railway.app
// address, a port), so Origin is NOT compared with Host alone. The order of trust:
//   1. Sec-Fetch-Site (sent by every current browser, cannot be set by a page): cross-site refuses, same-origin / same-site / none accepts.
//   2. Otherwise Origin (or, when a browser sends none, Referer): its site (host without "www." and port) must be one of the site's own names:
//      Host, X-Forwarded-Host, req.hostname, the site's public address (PIXIN_SITE_BASE_URL, default https://www.pixelsdojo.xyz).
//   3. Neither Origin nor Referer: accepted (the admin session is still required, and the cookie is SameSite=Lax).
// Site rules for this file: no template literals, no optional chaining.

'use strict';

function hostOf(u) {
  try { return new URL(String(u)).hostname.toLowerCase(); } catch (e) { return ''; }
}

function site(h) {
  return String(h || '').trim().toLowerCase().replace(/:\d+$/, '').replace(/^www\./, '');
}

function ownSites(req, env) {
  var names = [
    req.headers.host,
    String(req.headers['x-forwarded-host'] || '').split(',')[0],
    req.hostname,
    hostOf((env && env.PIXIN_SITE_BASE_URL) || 'https://www.pixelsdojo.xyz')
  ];
  return names.map(site).filter(function(n) { return n; });
}

function isSameSite(req, env) {
  var fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') return false;
  if (fetchSite === 'same-origin' || fetchSite === 'same-site' || fetchSite === 'none') return true;
  var from = req.headers.origin || req.headers.referer;
  if (!from) return true;
  if (String(from).toLowerCase() === 'null') return false;
  var theirs = site(hostOf(from));
  if (!theirs) return false;
  return ownSites(req, env).indexOf(theirs) !== -1;
}

module.exports = { isSameSite: isSameSite, _site: site };
