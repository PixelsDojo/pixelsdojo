// routes/ads.js — A-Ads (a-ads.com) on wiki pages only, switched by Railway variables (no code change to change or switch off).
//
//   AADS_UNIT_ID     the unit number from the A-Ads embed code (digits only, 3 to 10). EMPTY or invalid = no ads anywhere.
//   AADS_UNIT_ID_2   optional second unit for the spot below the article (A-Ads units are one placement each; empty = no second ad).
//   ADS_TXT          optional: the text to serve at /ads.txt (use \n for line breaks); empty = /ads.txt does not exist.
//
// The ad is built HERE from the validated number (nothing from the variable is ever put into the page as raw HTML), inside a box that keeps its height,
// so the page does not jump when the ad loads. It is only used by the page view of PUBLISHED wiki pages (see server.js: /pages/:slug).
//
// Site rules for this file: no template literals, no optional chaining.

'use strict';

var FRAME_HOST = 'https://acceptable.a-ads.com';
var RESERVED_HEIGHT = 150;       // px: the height an "Adaptive" A-Ads iframe takes; reserved so nothing moves when it loads

function unitFrom(value) {
  var v = String(value === undefined || value === null ? '' : value).trim();
  return /^[0-9]{3,10}$/.test(v) ? v : '';
}

function config(env) {
  env = env || process.env;
  var first = unitFrom(env.AADS_UNIT_ID);
  return { unit: first, unit2: first ? unitFrom(env.AADS_UNIT_ID_2) : '' };
}

// one ad box: a fixed-height frame around A-Ads' own iframe (same markup as their embed code, with an https address and lazy loading)
function slotHtml(unit, where) {
  if (!unit) return '';
  return '<!-- A-ADS unit ' + unit + ' -->\n' +
    '<div class="aads-slot aads-' + where + '" style="width:100%;margin:1.5rem auto;min-height:' + RESERVED_HEIGHT + 'px;display:flex;align-items:center;justify-content:center;position:relative;z-index:1;" aria-label="Advertisement">' +
    '<iframe data-aa="' + unit + '" src="' + FRAME_HOST + '/' + unit + '/?size=Adaptive" title="Advertisement" loading="lazy" ' +
    'style="border:0;padding:0;width:70%;height:' + RESERVED_HEIGHT + 'px;overflow:hidden;display:block;margin:auto;"></iframe></div>\n';
}

// where in the article: after the TL;DR paragraph; else after the 2nd section (before the 3rd <h2>); else after the 2nd paragraph; else nowhere
function insertInArticle(html, slot) {
  if (typeof html !== 'string' || !slot) return html;
  var tldr = html.indexOf('<strong>TL;DR:</strong>');
  if (tldr !== -1) {
    var end = html.indexOf('</p>', tldr);
    if (end !== -1) return html.slice(0, end + 4) + '\n' + slot + html.slice(end + 4);
  }
  var h2 = /<h2[\s>]/gi;
  var count = 0;
  var m;
  while ((m = h2.exec(html)) !== null) {
    count++;
    if (count === 3) return html.slice(0, m.index) + slot + html.slice(m.index);
  }
  var p = /<\/p>/gi;
  var n = 0;
  while ((m = p.exec(html)) !== null) {
    n++;
    if (n === 2) return html.slice(0, m.index + 4) + '\n' + slot + html.slice(m.index + 4);
  }
  return html;
}

// the text for /ads.txt, or '' when none is set
function adsTxt(env) {
  env = env || process.env;
  return String(env.ADS_TXT || '').replace(/\\n/g, '\n').trim();
}

module.exports = { config: config, unitFrom: unitFrom, slotHtml: slotHtml, insertInArticle: insertInArticle, adsTxt: adsTxt, FRAME_HOST: FRAME_HOST, RESERVED_HEIGHT: RESERVED_HEIGHT };
