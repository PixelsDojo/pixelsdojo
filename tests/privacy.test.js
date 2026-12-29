// tests/privacy.test.js — the privacy page names the Companion extension, its local storage, and the HTTPS companion API.

var test = require('node:test');
var assert = require('node:assert');
var fs = require('node:fs');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var html = fs.readFileSync(path.join(ROOT, 'views', 'privacy.ejs'), 'utf8');

test('privacy page covers the Companion extension and was updated on 29 December 2026', function() {
  assert.ok(html.indexOf('Last updated: 29 December 2026') !== -1);
  assert.ok(html.indexOf('legal-section') !== -1);
  assert.ok(html.indexOf('Pixels Dojo Companion Chrome Extension') !== -1);
  assert.ok(html.indexOf('version 0.3.6') !== -1);
  assert.ok(html.indexOf('Version 0.3.6 does not send the session token to Pixels Dojo') !== -1);
  assert.ok(html.indexOf('0.3.5') === -1);
  assert.ok(html.indexOf('v0.3.4') === -1);
  assert.ok(html.indexOf('chrome.storage.local') !== -1);
  assert.ok(html.indexOf('https://www.pixelsdojo.xyz/api/companion') !== -1);
  assert.ok(html.indexOf('Quiet') !== -1 && html.indexOf('Chatty') !== -1);
  assert.ok(html.indexOf('pixels-server.pixels.xyz') !== -1);
  assert.ok(html.indexOf('pixelscdn.xyz') !== -1);
  assert.ok(html.indexOf('d31ss916pli4td.cloudfront.net') !== -1);
  assert.ok(html.indexOf('Groq') !== -1);
  assert.ok(html.indexOf('Google Gemini') !== -1);
  assert.ok(html.indexOf('OpenRouter') !== -1);
  assert.ok(html.indexOf('NVIDIA') !== -1);
  assert.ok(html.indexOf('Railway') !== -1);
  assert.ok(html.indexOf('does not send the session token to Pixels Dojo') !== -1);
  assert.ok(html.indexOf('does not click the final Buy confirm') !== -1);
  assert.ok(html.indexOf('used to help answer other players') !== -1);
  assert.ok(html.indexOf('Marketplace prices collected by the extension') !== -1);
  assert.ok(html.indexOf('lands you visit') === -1);
  assert.ok(html.indexOf('Land reports') === -1);
  assert.ok(html.indexOf('land permissions, industries, and soil') === -1);
  assert.ok(html.indexOf('questions about lands and prices') === -1);
  assert.ok(html.indexOf('does not automatically delete that data after a set time') !== -1);
  assert.ok(html.indexOf('read-only') === -1);
  assert.ok(html.indexOf('never automates clicks') === -1);
  assert.ok(html.indexOf('talks only to') === -1);
  assert.ok(html.indexOf('orders@pixelsdojo.xyz') !== -1);
  assert.ok(html.indexOf('March 2026') === -1);
  assert.ok(html.indexOf('Last updated: December 2026') === -1);
});
