// routes/youtube.js — YouTube videos on wiki pages, stored as just the video ID.
//
// In a page's content a video is one line of plain text:   [[youtube:VIDEOID]]   or   [[youtube:VIDEOID|a caption]]
// (the admin editor's "YouTube video" row and the wiki door's "youtube" block both write exactly that). Nothing else is stored: no HTML, no link.
// When a page is VIEWED, render() turns each line into a responsive 16:9 embed built here, in code, from the 11-character ID:
//   https://www.youtube-nocookie.com/embed/<ID>  (privacy-friendly host, lazy-loaded, with a title for screen readers).
// A malformed line is left as the plain text it is. videoLd() gives the schema.org VideoObject for the page's structured data.
//
// Site rules for this file: no template literals, no optional chaining.

'use strict';

var ID_RE = /^[A-Za-z0-9_-]{11}$/;
var HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com'];
var PATH_KINDS = ['shorts', 'live', 'embed', 'v'];
// the line in the stored content: Quill wraps a line in <p>…</p>; the caption cannot contain ] | < > so it can never carry markup
var TOKEN_RE = /(?:<p>\s*)?\[\[youtube:([A-Za-z0-9_-]{11})(?:\|([^\]|<>]{1,200}))?\]\](?:\s*<\/p>)?/g;

// A YouTube LINK in any of its usual forms -> the 11-character video ID, or null. Only YouTube's own hosts count; a bare ID is not a link.
function parseLink(link) {
  var text = String(link === undefined || link === null ? '' : link).trim();
  if (!text) return null;
  if (!/^https?:\/\//i.test(text)) text = 'https://' + text;   // "youtu.be/abc…" pasted without the scheme
  var u;
  try { u = new URL(text); } catch (e) { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  var host = u.hostname.toLowerCase();
  var id = null;
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    id = u.pathname.split('/').filter(Boolean)[0] || null;
  } else if (HOSTS.indexOf(host) !== -1) {
    var parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'watch') id = u.searchParams.get('v');
    else if (PATH_KINDS.indexOf(parts[0]) !== -1) id = parts[1] || null;
  }
  return id && ID_RE.test(id) ? id : null;
}

function esc(s) {
  return String(s).replace(/&(?!(?:amp|lt|gt|quot|#39|#x27);)/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function embedHtml(id, caption) {
  var cap = caption ? String(caption).trim() : '';
  var title = 'YouTube video' + (cap ? ': ' + cap.replace(/&[a-z#0-9]+;/gi, ' ') : ' player');
  return '<figure class="yt-embed" style="margin:1.5rem 0;">' +
    '<div style="position:relative;width:100%;padding-top:56.25%;background:#000;border-radius:8px;overflow:hidden;">' +
    '<iframe src="https://www.youtube-nocookie.com/embed/' + id + '" title="' + esc(title) + '" loading="lazy" ' +
    'allow="accelerometer; encrypted-media; gyroscope; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin" ' +
    'style="position:absolute;top:0;left:0;width:100%;height:100%;border:0;"></iframe></div>' +
    (cap ? '<figcaption style="margin-top:0.5rem;font-size:0.9rem;opacity:0.8;">' + cap + '</figcaption>' : '') +
    '</figure>';
}

// stored page content -> content with every well-formed video line replaced by its embed
function render(html) {
  if (typeof html !== 'string' || html.indexOf('[[youtube:') === -1) return html;
  return html.replace(TOKEN_RE, function(all, id, caption) { return embedHtml(id, caption); });
}

// the videos in a page: [{id, caption}]
function videosIn(html) {
  var out = [];
  if (typeof html !== 'string' || html.indexOf('[[youtube:') === -1) return out;
  var re = new RegExp(TOKEN_RE.source, 'g');
  var m;
  while ((m = re.exec(html)) !== null) out.push({ id: m[1], caption: m[2] ? m[2].trim() : '' });
  return out.slice(0, 10);
}

// schema.org VideoObject as a JSON string that is safe inside <script type="application/ld+json"> (no "<" can end the script)
function videoLd(page, video) {
  var when = page && (page.created_at || page.updated_at) ? new Date(String(page.created_at || page.updated_at).replace(' ', 'T') + (/Z|[+-]\d\d:?\d\d$/.test(String(page.created_at || page.updated_at)) ? '' : 'Z')) : null;
  var data = {
    '@context': 'https://schema.org',
    '@type': 'VideoObject',
    name: (video.caption ? video.caption.replace(/&[a-z#0-9]+;/gi, ' ') : (page && page.title) || 'Video').slice(0, 110),
    description: String((page && (page.summary || page.title)) || 'Video on Pixels Dojo').slice(0, 300),
    thumbnailUrl: ['https://i.ytimg.com/vi/' + video.id + '/hqdefault.jpg'],
    embedUrl: 'https://www.youtube.com/embed/' + video.id,
    contentUrl: 'https://www.youtube.com/watch?v=' + video.id
  };
  if (when && !isNaN(when.getTime())) data.uploadDate = when.toISOString();
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

module.exports = { parseLink: parseLink, render: render, videosIn: videosIn, videoLd: videoLd, embedHtml: embedHtml, ID_RE: ID_RE };
