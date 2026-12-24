// tests/privacy.test.js — the privacy page names the Companion extension, its local storage, and the HTTPS companion API.

var test = require('node:test');
var assert = require('node:assert');
var fs = require('node:fs');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var html = fs.readFileSync(path.join(ROOT, 'views', 'privacy.ejs'), 'utf8');

test('privacy page covers the Companion extension and was updated in December 2026', function() {
  assert.ok(html.indexOf('Last updated: December 2026') !== -1);
  assert.ok(html.indexOf('legal-section') !== -1);
  assert.ok(html.indexOf('Pixels Dojo Companion Chrome Extension') !== -1);
  assert.ok(html.indexOf('chrome.storage.local') !== -1);
  assert.ok(html.indexOf('https://www.pixelsdojo.xyz/api/companion') !== -1);
  assert.ok(html.indexOf('quiet') !== -1 && html.indexOf('chatty') !== -1);
  assert.ok(html.indexOf('read-only') !== -1);
  assert.ok(html.indexOf('never sells user data') !== -1);
  assert.ok(html.indexOf('orders@pixelsdojo.xyz') !== -1);
  assert.ok(html.indexOf('March 2026') === -1);
});
