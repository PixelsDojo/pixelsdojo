# CLAUDE.md — Pixels Dojo (pixelsdojo.xyz)
**For use with Claude Code — read this entire file before doing anything.**

---

## WHO YOU ARE WORKING FOR

Lizzy Sims, South Africa. ADHD. No local dev environment — all files go straight to GitHub and deploy via Railway. This means:

- **Never produce diffs or partial files.** Every file you output must be the complete, ready-to-upload file.
- **Never edit without explaining first.** Tell me what you found, what's wrong, and what you plan to fix. Wait for a go-ahead before changing anything.
- **One file at a time, complete.** If a fix spans multiple files, do them one at a time in full.
- **Do not change how anything looks.** Visual appearance is signed off and correct. This is a code quality, performance, and correctness audit — not a redesign.
- **Do not break any working functionality.** If something works, leave it working.
- **Read every file completely before touching it.** No skimming.

---

## THE SITE

- **Live URL:** pixelsdojo.xyz
- **What it is:** NFT merch print platform for the Pixels Web3 game community
- **Runtime:** Node.js / Express
- **Templates:** EJS
- **Database:** SQLite — file at `/app/data/pixels-dojo.db` (Railway persistent volume)
- **Deployed on:** Railway (Hobby plan)

---

## WHAT THIS SESSION IS FOR

You are doing a **read-only audit first**, then fixing only what's explicitly approved. The goals are:

1. **Find out why the merch page (`/merch` and `/merch/nft-merch`) is slow to load**
2. **Identify and report all broken links, dead routes, and 404-prone hrefs**
3. **Find superfluous, duplicate, or dead code that can safely be removed**
4. **Find bad syntax, EJS anti-patterns, and JS errors that could cause runtime issues**
5. **Identify performance problems — blocking scripts, unoptimised assets, missing caching headers, waterfall API calls**
6. **Report but do NOT fix anything until Lizzy says go ahead**

---

## AUDIT CHECKLIST — WORK THROUGH THESE IN ORDER

### 1. Merch Page Load — Root Cause Investigation

The `/merch` and `/merch/nft-merch` pages are slow. Investigate:

- **Blocking scripts:** Are there `<script src="...">` tags in `<head>` without `defer` or `async`? List them.
- **Render-blocking CSS:** Any non-critical CSS loaded synchronously in head that could be deferred?
- **Third-party blocking calls:** Helio/MoonPay widget, Moralis, Twitter embeds, Google Fonts — which load synchronously and block paint?
- **Server-side bottlenecks:** Does the route handler for `/merch/nft-merch` make any synchronous or sequential API calls to Printful or Moralis before serving the page? Could these be parallelised with `Promise.all()`?
- **DB queries on page load:** Are any SQLite queries running on every page load that could be cached?
- **Image loading:** Are product images loading without `loading="lazy"`? Are they unoptimised sizes?
- **Canvas JS:** `merch-nft.ejs` is ~5600 lines of JS. Is it all loaded even when the canvas isn't in use yet? Could any of it be deferred?
- **Printful product fetch:** Does the merch page wait for Printful API to respond before rendering? If so, is there any caching in place?

Report findings grouped by: **Critical (causes blocking)** / **Significant (adds seconds)** / **Minor (nice to fix)**.

### 2. Broken Links & Dead Routes

- Scan all `.ejs` files for `href`, `src`, and `action` attributes
- Cross-reference against all routes defined in `server.js` and `routes/*.js`
- Flag any `href="/some-path"` that has no matching `app.get()` or `router.get()` route
- Check all external links (Printful, Helio embed URLs, Twitter/X embeds) — flag any using `x.com` instead of `twitter.com` (Twitter embeds MUST use `twitter.com`)
- Check all `<img src="...">` paths against `/public/` directory — flag any broken image paths
- Flag any `<a href="#">` placeholders left in production

### 3. Superfluous & Dead Code

- Look for commented-out code blocks that are more than a few lines — flag for removal
- Look for duplicate function definitions (same function name defined twice in the same file)
- Look for variables declared but never used
- Look for `console.log()` statements left in production routes and views — these are fine in dev but should be cleaned up in `routes/*.js` and `server.js`
- Look for CSS classes defined in `style.css` that are never referenced in any `.ejs` file
- Look for any `<script>` blocks in `.ejs` files that are entirely commented out

### 4. EJS Anti-Patterns & Syntax Issues

The following are KNOWN rules for this codebase — flag any violations:

- **No optional chaining (`?.`)** in `.ejs` files — must use `(var && var.prop)` pattern
- **No template literals (backticks)** in `.js` route files — string concatenation only
- **No `/</g` regex** inside `.ejs` files — must use `.split('<').join('&lt;')`
- **Twitter embeds** must use `twitter.com` URLs, never `x.com`
- **`hasOwnProperty`** must be used for object key checks (not `in` operator or direct access)
- Check for unclosed EJS tags `<% %>` that could cause silent render failures
- Check for missing `(` `)` around ternary expressions in EJS output tags
- Check for any `JSON.stringify()` used inside `onclick=""` attributes in rental/profile pages — these must use data-map lookup pattern instead

### 5. JavaScript Errors & Runtime Issues

- Look for `addEventListener` calls on elements that might not exist on all pages (missing null checks)
- Look for `document.getElementById()` calls without null guard before `.addEventListener` or property access
- Look for any `fetch()` calls missing `.catch()` error handling
- Look for any async functions that could throw unhandled promise rejections
- In `merch-nft.ejs`: check that `zCounter` is initialised before first use
- In `merch-nft.ejs`: check that `extraNFTs`, `textObjects`, `clipartObjects` arrays are initialised before any push/access
- Check for any `var` declarations inside `if` blocks that should be `let`/`const` (hoisting bugs)

### 6. Performance Quick Wins

After the audit, flag any of these that apply:

- Missing `loading="lazy"` on `<img>` tags that are below the fold
- Missing `fetchpriority="high"` on the hero/banner image (LCP element)
- Google Fonts loaded without `display=swap`
- Any `setInterval` or `setTimeout` in frontend JS that fires unnecessarily when the feature isn't active
- Any Printful or Moralis API calls in route handlers that could be cached server-side with a simple in-memory TTL cache (5–10 minutes)
- Express routes missing `res.set('Cache-Control', ...)` for static-ish data endpoints
- Product images served at full resolution when a thumbnail size would do

---

## WHAT NOT TO TOUCH

- **CSS appearance** — colours, fonts, spacing, layout. All signed off.
- **Canvas tool logic** — the pure vanilla 2D canvas system is complex and working. Do not refactor canvas internals unless a specific bug is confirmed.
- **Payment flows** — MoonPay/Helio webhook, PayFast form, Ronin wallet payment UI. These are financially sensitive.
- **Database schema** — never DROP tables, never recreate. Migrations only via `ALTER TABLE ADD COLUMN`.
- **The Quill editor setup** — this took many attempts to get right (lazy init, no overflow on modal). Do not touch unless a specific bug is confirmed.
- **The Ronin wallet connect/disconnect flow** — `wallet_requestPermissions` is NOT supported. Do not try to add it. Current revoke-on-load approach is intentional.
- **Rentals system** — sandbox only, not on live nav. Leave it alone unless specifically asked.
- **`merch-nft.ejs`** — this is ~5600 lines. If you need to touch it, always run `node --check` on extracted JS blocks first. Flag any proposed changes and wait for go-ahead before producing the full file.

---

## KEY KNOWN FACTS — DO NOT GET CONFUSED BY THESE

- **MoonPay and Helio are the same company.** MoonPay acquired Helio. Both names appear in the codebase. This is correct and intentional.
- **The sandbox repo is named `-pixels-dojo-sandbox`** (starts with a dash). This is intentional. Do not rename it.
- **`ADMIN_FREE_CODE`** bypasses payment entirely and fires directly to Printful. **`ADMIN_TEST_CODE`** is 99% off and goes through the full flow. Both are test paths.
- **PayFast is wired but not active** — `PAYFAST_MERCHANT_ID` and `PAYFAST_MERCHANT_KEY` are pending. The PayFast route being commented out or hidden is intentional.
- **Ronin wallet** uses `wallet_revokePermissions` on page load — this is intentional to force the connect dialog. Do not remove it.
- **DB path is `/app/data/pixels-dojo.db`** — Railway Volume must be mounted. If you see DB errors, check the volume, not the code.
- **Printful Store ID: 17745584** — appears in API calls. Correct.
- **Resend `from` address must be `orders@pixelsdojo.xyz`** — flag anywhere it's still `onboarding@resend.dev`.
- **Twitter embeds must use `twitter.com`** — never `x.com`. Flag any violations.

---

## HOW TO REPORT FINDINGS

When you've completed the audit, present findings in this format:

```
## AUDIT REPORT

### 🔴 Critical — Fix immediately (causes blocking / breaks functionality)
[numbered list]

### 🟡 Significant — Worth fixing (measurable performance impact)
[numbered list]

### 🟢 Minor — Clean up when convenient (dead code, console.logs, etc.)
[numbered list]

### ℹ️ Intentional — Looks odd but is correct
[numbered list — things that look wrong but are documented above]
```

Then wait. Do not start fixing anything until Lizzy responds with which items to tackle.

---

## UPLOAD ORDER (when fixes are approved)

Always upload in this order to avoid broken deploys:
1. `server.js` first
2. `routes/*.js` files
3. `views/*.ejs` files
4. `public/css/style.css` last

Never push a `views/` file before the `server.js` and routes that serve it are live.

---

## STACK REFERENCE

| Thing | Detail |
|-------|--------|
| Framework | Express.js |
| Templates | EJS |
| DB | SQLite (`sqlite3` npm package) |
| Volume | `/app/data/` — Railway persistent |
| NFT API | Moralis (Ronin + ETH + Polygon) |
| Merch fulfilment | Printful (store ID 17745584) |
| Crypto payments | MoonPay/Helio (`https://embed.hel.io`) |
| ZAR payments | PayFast (pending) |
| Upscaling | Replicate Real-ESRGAN 4x |
| Email | Resend (`orders@pixelsdojo.xyz`) |
| WhatsApp alerts | CallMeBot (+27845333037) |
| Hosting | Railway Hobby plan |
| Domain | pixelsdojo.xyz (Namecheap DNS) |
