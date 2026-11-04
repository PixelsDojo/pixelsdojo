// Shared site-nav for all HTML pages on pixelsdojo.xyz

export type NavPage = "catalog" | "unlock-guide" | "seed-table" | "";

export function siteNavHtml(active: NavPage): string {
  const link = (href: string, label: string, page: NavPage) =>
    `<a class="site-nav-link${active === page ? " active" : ""}" href="${href}">${label}</a>`;
  return `<nav class="site-nav" id="siteNav">
  <a class="site-nav-brand" href="/catalog">Pixels Dojo</a>
  <div class="site-nav-links" id="navLinks">
    ${link("/catalog",       "Recipes",      "catalog")}
    ${link("/unlock-guide",  "Unlock Guide", "unlock-guide")}
    ${link("/api/seed-table","Seed Table",   "seed-table")}
  </div>
  <button class="site-nav-burger" id="burgerBtn" aria-label="Menu">&#9776;</button>
</nav>`;
}

export const SITE_NAV_CSS = `
/* ── Site nav ── */
.site-nav{background:var(--card);border-bottom:2px solid var(--border);padding:0 16px;display:flex;align-items:center;justify-content:space-between;min-height:44px;position:relative}
.site-nav-brand{font-family:"Press Start 2P",monospace;font-size:8px;color:var(--cyan);text-decoration:none;white-space:nowrap;line-height:1.5}
.site-nav-links{display:flex;gap:2px;align-items:center}
.site-nav-link{color:var(--text);font-size:13px;padding:7px 10px;border-radius:6px;text-decoration:none;white-space:nowrap;transition:background .15s,color .15s}
.site-nav-link:hover{background:var(--border);color:var(--cyan);text-decoration:none}
.site-nav-link.active{color:var(--cyan)}
.site-nav-burger{display:none;background:none;border:1px solid var(--border);color:var(--text);font-size:17px;cursor:pointer;padding:5px 9px;border-radius:6px;line-height:1;margin-left:6px}
@media(max-width:640px){
  .site-nav-links{display:none;position:absolute;top:100%;left:0;right:0;flex-direction:column;background:var(--card);border-bottom:2px solid var(--border);padding:6px 10px;z-index:200;gap:1px}
  .site-nav-links.open{display:flex}
  .site-nav-burger{display:block}
  .site-nav-link{padding:10px 10px;font-size:14px}
}`;

export const SITE_NAV_JS = `
// ── Site nav burger ────────────────────────────────────────────────────────
(function(){
  var btn=document.getElementById("burgerBtn");
  if(!btn)return;
  btn.addEventListener("click",function(e){e.stopPropagation();document.getElementById("navLinks").classList.toggle("open");});
  document.addEventListener("click",function(e){
    var nav=document.getElementById("siteNav");
    if(nav&&!nav.contains(e.target))document.getElementById("navLinks").classList.remove("open");
  });
})();`;
