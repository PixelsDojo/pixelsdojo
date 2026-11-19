// tests/layout.test.js: guards for the two rules that stop the homepage from scrolling sideways (checked in a real browser at 1280px and 390px when they were added).
'use strict';
var test = require('node:test');
var assert = require('node:assert');
var fs = require('node:fs');
var path = require('node:path');
var ROOT = path.resolve(__dirname, '..');

test('the footer counts its padding in its width on every page (no 48px sideways overflow) and its row wraps in a narrow column', function() {
  var css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');
  assert.ok(/(^|\n)footer\s*\{\s*box-sizing:\s*border-box/.test(css));
  var row = css.match(/\n\.footer-row\s*\{[^}]*\}/);
  assert.ok(row && /flex-wrap:\s*wrap/.test(row[0]));
});

test('homepage topic cards may shrink, so a long no-wrap link ends in "..." instead of widening the page on a phone', function() {
  var ejs = fs.readFileSync(path.join(ROOT, 'views', 'index.ejs'), 'utf8');
  var card = ejs.match(/\.home-topic-card\s*\{[^}]*\}/);
  assert.ok(card && /min-width:\s*0/.test(card[0]));
});
