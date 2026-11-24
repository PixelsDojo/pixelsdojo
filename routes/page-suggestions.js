// ─────────────────────────────────────────────────────────────
// routes/page-suggestions.js — suggested edits to EXISTING wiki pages (Pixin proposes, the owner approves in /admin/suggestions)
// ─────────────────────────────────────────────────────────────
// Three kinds, all exact-text, nothing else can change a page:
//   replace  find (text that appears exactly once in the page) -> replace
//   insert   after the paragraph / list / heading that holds `anchor` (appears exactly once), a new paragraph `text`
//   summary  set the page's summary (meta description, 40 to 160 characters)
// Nothing is applied until Approve. No page is ever deleted. No raw HTML is accepted: inserted text is escaped.
// Site rules for this file: no template literals, no optional chaining.

'use strict';

var KINDS = ['replace', 'insert', 'summary'];
var ALLOWED_KEYS = ['slug', 'kind', 'find', 'replace', 'anchor', 'text', 'summary', 'reason', 'idempotency_key'];

function has(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }
function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function clean(s) { return String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\r\n?/g, '\n').trim(); }

function strField(v, min, max, name, errors) {
  if (typeof v !== 'string') { errors.push(name + ' must be text'); return ''; }
  var s = clean(v);
  if (s.length < min || s.length > max) errors.push(name + ' must be ' + min + ' to ' + max + ' characters (it is ' + s.length + ')');
  return s;
}

// -> { value } or { errors: [...] }
function validate(body) {
  var errors = [];
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { errors: ['the body must be a JSON object'] };
  Object.keys(body).forEach(function(k) { if (ALLOWED_KEYS.indexOf(k) === -1) errors.push('field "' + k + '" is not allowed'); });
  if (errors.length) return { errors: errors };
  var slug = typeof body.slug === 'string' ? body.slug.trim() : '';
  if (!/^[a-z0-9][a-z0-9-]{0,118}$/.test(slug)) errors.push('slug is not a valid page address');
  var kind = typeof body.kind === 'string' ? body.kind : '';
  if (KINDS.indexOf(kind) === -1) errors.push('kind must be one of: ' + KINDS.join(', '));
  var v = { slug: slug, kind: kind, find: '', replace: '', anchor: '', text: '', summary: '', reason: '', idem: '' };
  v.reason = strField(body.reason, 10, 300, 'reason', errors);
  if (kind === 'replace') {
    v.find = strField(body.find, 3, 400, 'find', errors);
    v.replace = strField(body.replace, 1, 1500, 'replace', errors);
    if (v.find && v.find === v.replace) errors.push('replace is the same as find');
  } else if (kind === 'insert') {
    v.anchor = strField(body.anchor, 3, 400, 'anchor', errors);
    v.text = strField(body.text, 20, 1500, 'text', errors);
  } else if (kind === 'summary') {
    v.summary = strField(body.summary, 40, 160, 'summary', errors);
  }
  ['find', 'anchor'].forEach(function(k) { if (v[k] && /[<>]/.test(v[k])) errors.push(k + ' must be plain text from the page (no < or >)'); });
  if (has(body, 'idempotency_key')) {
    if (typeof body.idempotency_key !== 'string' || !/^[A-Za-z0-9._:-]{8,100}$/.test(body.idempotency_key)) errors.push('idempotency_key must be 8-100 letters, digits or . _ : -');
    else v.idem = body.idempotency_key;
  }
  return errors.length ? { errors: errors } : { value: v };
}

// positions where `needle` (or its HTML-escaped form) sits in the page HTML as TEXT (not inside a tag): [{ at, len }]
function locate(html, needle) {
  var found = [];
  var variants = [needle];
  var esc = escHtml(needle);
  if (esc !== needle) variants.push(esc);
  variants.forEach(function(n) {
    var from = 0, i;
    while ((i = html.indexOf(n, from)) !== -1) {
      var lt = html.lastIndexOf('<', i), gt = html.lastIndexOf('>', i);
      if (!(lt > gt)) found.push({ at: i, len: n.length });          // not inside <...>
      from = i + n.length;
    }
  });
  return found;
}

// -> { html, summary, before, after } or { error: 'plain words' }
function apply(page, s) {
  var html = String(page.content || '');
  if (s.kind === 'summary') {
    var cur = String(page.summary || '').trim();
    if (cur.length >= 40 && cur.length <= 160 && cur === s.summary) return { error: 'The page already has this summary.' };
    return { html: html, summary: s.summary, before: cur || '(no summary)', after: s.summary };
  }
  var needle = s.kind === 'replace' ? s.find : s.anchor;
  var hits = locate(html, needle);
  if (hits.length === 0) return { error: 'The text "' + needle.slice(0, 60) + '" is not on the page any more (the page was changed since Pixin read it).' };
  if (hits.length > 1) return { error: 'The text "' + needle.slice(0, 60) + '" appears more than once on the page, so it is not safe to change automatically.' };
  var h = hits[0];
  var plain = function(x) { return x.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(); };
  if (s.kind === 'replace') {
    var out = html.slice(0, h.at) + escHtml(s.replace) + html.slice(h.at + h.len);
    var ctx0 = Math.max(0, h.at - 100), ctx1 = Math.min(html.length, h.at + h.len + 100);
    return { html: out, summary: null, before: plain(html.slice(ctx0, ctx1)), after: plain(html.slice(ctx0, h.at) + escHtml(s.replace) + html.slice(h.at + h.len, ctx1)) };
  }
  // insert: after the block (paragraph, heading or list) that holds the anchor
  var rest = html.slice(h.at + h.len);
  var m = /<\/(p|h2|h3|h4|ul|ol|blockquote)>/i.exec(rest);
  if (!m) return { error: 'I could not find where the paragraph with "' + needle.slice(0, 60) + '" ends.' };
  var end = h.at + h.len + m.index + m[0].length;
  var para = '<p>' + escHtml(s.text) + '</p>';
  var out2 = html.slice(0, end) + para + html.slice(end);
  var c0 = Math.max(0, end - 160);
  return { html: out2, summary: null, before: plain(html.slice(c0, end)) + ' …', after: plain(html.slice(c0, end)) + ' … ' + s.text };
}

module.exports = { validate: validate, apply: apply, KINDS: KINDS, _test: { locate: locate } };
