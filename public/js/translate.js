/* In-page Translate switcher. Walks visible text, batches unique strings to
   POST /api/translate, swaps them in place, and restores English from memory. */
(function() {
  var STORAGE_KEY = 'pd-lang';
  var ALLOWED = { en: 1, tl: 1, es: 1, pt: 1, id: 1, fr: 1, vi: 1, zh: 1, ja: 1, ko: 1 };
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, CODE: 1, PRE: 1, TEXTAREA: 1, INPUT: 1, SELECT: 1, OPTION: 1, SVG: 1, IFRAME: 1 };
  var BATCH_SIZE = 25;
  var BATCH_TIMEOUT_MS = 15000;
  var originals = typeof WeakMap === 'function' ? new WeakMap() : null;
  var originalList = [];
  var busy = false;
  var generation = 0;
  var inflight = null;

  function $(id) { return document.getElementById(id); }

  function savedLang() {
    try {
      var v = localStorage.getItem(STORAGE_KEY);
      return v && ALLOWED[v] ? v : 'en';
    } catch (e) { return 'en'; }
  }

  function saveLang(lang) {
    try { localStorage.setItem(STORAGE_KEY, lang); } catch (e) { /* private mode */ }
  }

  function skipElement(el) {
    if (!el || el.nodeType !== 1) return true;
    if (SKIP_TAGS[el.tagName]) return true;
    if (el.getAttribute && (el.getAttribute('data-no-translate') !== null || el.getAttribute('translate') === 'no')) return true;
    if (el.classList && (el.classList.contains('notranslate') || el.classList.contains('header-translate'))) return true;
    if (el.isContentEditable) return true;
    return false;
  }

  function collectNodes() {
    var roots = [];
    var header = document.querySelector('header');
    var nav = document.querySelector('nav');
    var footer = document.querySelector('footer');
    var main = document.querySelector('main');
    if (header) roots.push(header);
    if (nav) roots.push(nav);
    if (main) roots.push(main);
    if (!main) {
      var kids = document.body ? document.body.children : [];
      for (var i = 0; i < kids.length; i++) {
        var el = kids[i];
        if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || el.tagName === 'HEADER' || el.tagName === 'NAV' || el.tagName === 'FOOTER') continue;
        roots.push(el);
      }
    }
    if (footer) roots.push(footer);

    var nodes = [];
    roots.forEach(function(root) {
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: function(node) {
          var parent = node.parentElement;
          if (!parent) return NodeFilter.FILTER_REJECT;
          var cur = parent;
          while (cur) {
            if (skipElement(cur)) return NodeFilter.FILTER_REJECT;
            cur = cur.parentElement;
          }
          var text = node.nodeValue;
          if (!text || !String(text).replace(/\s+/g, '')) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      });
      var n;
      while ((n = walker.nextNode())) nodes.push(n);
    });
    return nodes;
  }

  function remember(node) {
    if (originals) {
      if (!originals.has(node)) originals.set(node, node.nodeValue);
      return originals.get(node);
    }
    for (var i = 0; i < originalList.length; i++) {
      if (originalList[i].node === node) return originalList[i].text;
    }
    originalList.push({ node: node, text: node.nodeValue });
    return node.nodeValue;
  }

  function originalOf(node) {
    if (originals && originals.has(node)) return originals.get(node);
    for (var i = 0; i < originalList.length; i++) {
      if (originalList[i].node === node) return originalList[i].text;
    }
    return node.nodeValue;
  }

  function restoreEnglish() {
    var nodes = collectNodes();
    nodes.forEach(function(node) {
      node.nodeValue = originalOf(node);
    });
    if (!originals) {
      originalList.forEach(function(item) {
        if (item.node && item.node.nodeValue !== undefined) item.node.nodeValue = item.text;
      });
    }
  }

  function splitPad(raw) {
    var m = String(raw).match(/^(\s*)([\s\S]*?)(\s*)$/);
    return { lead: m ? m[1] : '', core: m ? m[2] : String(raw), tail: m ? m[3] : '' };
  }

  function applyMap(nodes, map) {
    nodes.forEach(function(node) {
      var orig = remember(node);
      var parts = splitPad(orig);
      if (!parts.core) return;
      if (Object.prototype.hasOwnProperty.call(map, parts.core)) {
        node.nodeValue = parts.lead + map[parts.core] + parts.tail;
      }
    });
  }

  function uniqueCores(nodes) {
    var seen = {};
    var out = [];
    nodes.forEach(function(node) {
      var orig = remember(node);
      var core = splitPad(orig).core;
      if (!core) return;
      if (!Object.prototype.hasOwnProperty.call(seen, core)) {
        seen[core] = 1;
        out.push(core);
      }
    });
    return out;
  }

  function setBusy(on) {
    busy = !!on;
    var sel = $('translate-lang');
    if (sel) sel.disabled = false;
    var wrap = document.querySelector('.header-translate');
    if (wrap) wrap.classList.toggle('is-busy', !!on);
  }

  function abortInflight() {
    if (!inflight) return;
    try { inflight.abort(); } catch (e) { /* already aborted */ }
    inflight = null;
  }

  function fetchBatch(lang, batch, parentSignal) {
    var ac = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = null;
    function onParentAbort() { if (ac) ac.abort(); }
    if (parentSignal && ac) {
      if (parentSignal.aborted) ac.abort();
      else if (parentSignal.addEventListener) parentSignal.addEventListener('abort', onParentAbort);
    }
    if (ac) timer = setTimeout(function() { ac.abort(); }, BATCH_TIMEOUT_MS);
    var opts = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: lang, texts: batch })
    };
    if (ac) opts.signal = ac.signal;
    return fetch('/api/translate', opts).then(function(r) {
      return r.json();
    }).then(function(data) {
      if (timer) clearTimeout(timer);
      if (parentSignal && ac && parentSignal.removeEventListener) parentSignal.removeEventListener('abort', onParentAbort);
      return data;
    }).catch(function(err) {
      if (timer) clearTimeout(timer);
      if (parentSignal && ac && parentSignal.removeEventListener) parentSignal.removeEventListener('abort', onParentAbort);
      throw err;
    });
  }

  function translateTo(lang) {
    if (!ALLOWED[lang]) lang = 'en';
    generation += 1;
    var myGen = generation;
    abortInflight();
    saveLang(lang);
    var sel = $('translate-lang');
    if (sel) sel.disabled = false;
    if (sel && sel.value !== lang) sel.value = lang;
    document.documentElement.setAttribute('lang', lang === 'zh' ? 'zh-Hans' : lang);

    restoreEnglish();
    if (lang === 'en') {
      setBusy(false);
      return Promise.resolve();
    }

    var nodes = collectNodes();
    var cores = uniqueCores(nodes);
    if (!cores.length) {
      setBusy(false);
      return Promise.resolve();
    }

    setBusy(true);
    inflight = typeof AbortController === 'function' ? new AbortController() : null;
    var signal = inflight ? inflight.signal : null;
    var batches = [];
    for (var i = 0; i < cores.length; i += BATCH_SIZE) batches.push(cores.slice(i, i + BATCH_SIZE));

    var map = {};
    var chain = Promise.resolve();
    batches.forEach(function(batch) {
      chain = chain.then(function() {
        if (myGen !== generation) return;
        return fetchBatch(lang, batch, signal).then(function(data) {
          if (myGen !== generation) return;
          var list = data && Array.isArray(data.translations) ? data.translations : batch;
          batch.forEach(function(src, idx) {
            map[src] = typeof list[idx] === 'string' ? list[idx] : src;
          });
          applyMap(nodes, map);
        }).catch(function() {
          if (myGen !== generation) return;
          batch.forEach(function(src) { map[src] = src; });
          applyMap(nodes, map);
        });
      });
    });
    return chain.then(function() {
      if (myGen === generation) setBusy(false);
    }).catch(function() {
      if (myGen === generation) setBusy(false);
    });
  }

  function bind() {
    var sel = $('translate-lang');
    if (!sel) return;
    sel.disabled = false;
    var lang = savedLang();
    sel.value = lang;
    sel.addEventListener('change', function() {
      translateTo(sel.value);
    });
    if (lang !== 'en') {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function() { translateTo(lang); });
      } else {
        translateTo(lang);
      }
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
