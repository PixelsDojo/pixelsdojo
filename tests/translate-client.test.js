// tests/translate-client.test.js — the in-page Translate dropdown must stay usable
// while batches are in flight, abort when the visitor switches language, and
// apply each returned batch immediately.

var test = require('node:test');
var assert = require('node:assert');
var fs = require('node:fs');
var path = require('node:path');
var vm = require('node:vm');

var ROOT = path.resolve(__dirname, '..');
var SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'translate.js'), 'utf8');

function makeEl(tag, attrs) {
  var el = {
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    children: [],
    childNodes: [],
    parentElement: null,
    attributes: attrs || {},
    classList: {
      _s: {},
      contains: function(c) { return Object.prototype.hasOwnProperty.call(this._s, c); },
      toggle: function(c, on) { if (on) this._s[c] = 1; else delete this._s[c]; }
    },
    disabled: false,
    value: 'en',
    isContentEditable: false,
    getAttribute: function(n) { return Object.prototype.hasOwnProperty.call(this.attributes, n) ? this.attributes[n] : null; },
    addEventListener: function(ev, fn) {
      this._listeners = this._listeners || {};
      (this._listeners[ev] = this._listeners[ev] || []).push(fn);
    },
    dispatch: function(ev) {
      var list = (this._listeners || {})[ev] || [];
      list.forEach(function(fn) { fn(); });
    }
  };
  return el;
}

function makePage(labels) {
  var header = makeEl('header');
  var main = makeEl('main');
  var sel = makeEl('select', { id: 'translate-lang' });
  sel.id = 'translate-lang';
  var wrap = makeEl('div');
  wrap.classList._s['header-translate'] = 1;
  var nodes = labels.map(function(text) {
    var n = { nodeType: 3, nodeValue: text, parentElement: main };
    return n;
  });
  main.childNodes = nodes;

  var documentElement = { lang: 'en', setAttribute: function(k, v) { if (k === 'lang') this.lang = v; } };
  var document = {
    readyState: 'complete',
    body: { children: [header, main] },
    documentElement: documentElement,
    getElementById: function(id) { return id === 'translate-lang' ? sel : null; },
    querySelector: function(q) {
      if (q === 'header') return header;
      if (q === 'nav') return null;
      if (q === 'footer') return null;
      if (q === 'main') return main;
      if (q === '.header-translate') return wrap;
      return null;
    },
    addEventListener: function() {},
    createTreeWalker: function(root) {
      var list = root === main ? nodes.slice() : [];
      var i = 0;
      return { nextNode: function() { return i < list.length ? list[i++] : null; } };
    }
  };
  return { document: document, sel: sel, wrap: wrap, nodes: nodes };
}

function loadClient(page, fetchImpl, extras) {
  extras = extras || {};
  var store = extras.store || {};
  var sandbox = {
    document: page.document,
    localStorage: {
      getItem: function(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
      setItem: function(k, v) { store[k] = String(v); }
    },
    fetch: fetchImpl,
    Promise: Promise,
    WeakMap: WeakMap,
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    AbortController: AbortController,
    console: console,
    setTimeout: extras.setTimeout || setTimeout,
    clearTimeout: extras.clearTimeout || clearTimeout,
    JSON: JSON
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox;
}

function jsonResponse(body) {
  return Promise.resolve({ json: function() { return Promise.resolve(body); } });
}

test('choosing Filipino never disables #translate-lang while a batch is in flight', async function() {
  var page = makePage(['Guides', 'Events']);
  var pending = [];
  function fetchImpl(url, opts) {
    return new Promise(function(resolve, reject) {
      pending.push({ resolve: resolve, reject: reject, opts: opts, body: JSON.parse(opts.body) });
      if (opts && opts.signal) {
        opts.signal.addEventListener('abort', function() {
          var err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }
    });
  }
  loadClient(page, fetchImpl);
  page.sel.value = 'tl';
  page.sel.dispatch('change');
  await new Promise(function(r) { setTimeout(r, 20); });
  assert.strictEqual(pending.length, 1);
  assert.strictEqual(page.sel.disabled, false, 'dropdown stays enabled during translation');
  assert.ok(pending[0].opts.signal, 'each batch fetch carries an AbortSignal');
  pending[0].resolve({ json: function() { return Promise.resolve({ translations: ['Mga Gabay', 'Mga Kaganapan'] }); } });
  await new Promise(function(r) { setTimeout(r, 20); });
  assert.strictEqual(page.nodes[0].nodeValue, 'Mga Gabay');
  assert.strictEqual(page.sel.disabled, false);
});

test('switching back to English aborts in-flight translation and restores the original text immediately', async function() {
  var page = makePage(['Guides']);
  var pending = [];
  var aborted = 0;
  function fetchImpl(url, opts) {
    return new Promise(function(resolve, reject) {
      pending.push({ resolve: resolve, reject: reject, opts: opts });
      if (opts && opts.signal) {
        opts.signal.addEventListener('abort', function() {
          aborted += 1;
          var err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }
    });
  }
  loadClient(page, fetchImpl);
  page.sel.value = 'tl';
  page.sel.dispatch('change');
  await new Promise(function(r) { setTimeout(r, 20); });
  assert.strictEqual(page.sel.disabled, false);
  page.nodes[0].nodeValue = 'Mga Gabay';
  page.sel.value = 'en';
  page.sel.dispatch('change');
  await new Promise(function(r) { setTimeout(r, 20); });
  assert.ok(aborted >= 1, 'in-flight fetch is aborted');
  assert.strictEqual(page.nodes[0].nodeValue, 'Guides');
  assert.strictEqual(page.sel.disabled, false);
  assert.strictEqual(page.sel.value, 'en');
});

test('client sends batches of 25 and applies each batch as soon as it returns', async function() {
  var labels = [];
  for (var i = 0; i < 30; i++) labels.push('Item ' + i);
  var page = makePage(labels);
  var seen = [];
  var resolvers = [];
  function fetchImpl(url, opts) {
    var body = JSON.parse(opts.body);
    seen.push(body.texts.length);
    return new Promise(function(resolve) { resolvers.push({ resolve: resolve, body: body }); });
  }
  loadClient(page, fetchImpl);
  page.sel.value = 'es';
  page.sel.dispatch('change');
  await new Promise(function(r) { setTimeout(r, 20); });
  assert.deepStrictEqual(seen, [25], 'first request is 25 strings, not 60');
  var first = resolvers[0];
  first.resolve({
    json: function() {
      return Promise.resolve({ translations: first.body.texts.map(function(t) { return 'ES:' + t; }) });
    }
  });
  await new Promise(function(r) { setTimeout(r, 20); });
  assert.strictEqual(page.nodes[0].nodeValue, 'ES:Item 0', 'first batch is applied before the rest of the page finishes');
  assert.strictEqual(page.nodes[29].nodeValue, 'Item 29', 'later strings stay English until their batch returns');
  assert.deepStrictEqual(seen, [25, 5]);
  var second = resolvers[1];
  second.resolve({
    json: function() {
      return Promise.resolve({ translations: second.body.texts.map(function(t) { return 'ES:' + t; }) });
    }
  });
  await new Promise(function(r) { setTimeout(r, 20); });
  assert.strictEqual(page.nodes[29].nodeValue, 'ES:Item 29');
  assert.strictEqual(page.sel.disabled, false);
});

test('a slow batch times out instead of hanging the dropdown', async function() {
  var page = makePage(['Guides']);
  var timers = [];
  function fakeTimeout(fn, ms) {
    timers.push({ fn: fn, ms: ms });
    return timers.length;
  }
  function fakeClear() {}
  var aborted = 0;
  function fetchImpl(url, opts) {
    return new Promise(function(resolve, reject) {
      if (opts && opts.signal) {
        opts.signal.addEventListener('abort', function() {
          aborted += 1;
          var err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }
    });
  }
  loadClient(page, fetchImpl, { setTimeout: fakeTimeout, clearTimeout: fakeClear });
  page.sel.value = 'tl';
  page.sel.dispatch('change');
  await new Promise(function(r) { setTimeout(r, 20); });
  var timeout = timers.filter(function(t) { return t.ms === 15000; })[0];
  assert.ok(timeout, 'each batch arms a 15s timeout');
  timeout.fn();
  await new Promise(function(r) { setTimeout(r, 20); });
  assert.ok(aborted >= 1, 'timeout aborts the hung fetch');
  assert.strictEqual(page.sel.disabled, false);
  assert.strictEqual(page.nodes[0].nodeValue, 'Guides');
});
