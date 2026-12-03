// Docs screenshot capture v2 (TASK-652). Inside the Playwright container:
//   node capture.js <shots.json> <outDir> [idRegex] [--png]
// Logs in with QA_EMAIL/QA_PASS (env only). 1440x900 @2x, light. Writes <outDir>/<lang>/<id>.webp (<=250 KB),
// optional .png, and result-<tester>.json. Never submits forms that create orders or payments.
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = 'https://dev-app.crafter.net.tr';
const API = 'https://dev-api.crafter.net.tr';
const [, , shotsFile, outDir, filter, pngFlag] = process.argv;
const KEEP_PNG = pngFlag === '--png';
const TESTER = process.env.QA_TESTER;
const STORES = { storeMc: '6d40078a-3c76-4c17-8c76-ade1c52a40c2', storeDigital: '331cbb45-81fa-4a30-8281-4ecd56172379' };
const VP = { width: 1440, height: 900 };
const SKIP_SEGMENTS = ['new', 'categories', 'templates', 'settings', 'statistics', 'list', 'upload', 'app-blocks', 'products', 'payouts', 'invites', 'roles', 'edit', 'cart-reminders'];
const BAD = /Error 1015|being rate limited|Sayfa bulunamadı|Page not found|This page could not be found|Bir şeyler ters gitti|Something went wrong|Application error/i;
const log = (...a) => console.log(...a);

async function settle(page, ms = 1200) {
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  await page
    .waitForFunction(() => !document.querySelector('[data-slot=skeleton], .animate-pulse, main .animate-spin'), null, { timeout: 15000 })
    .catch(() => {});
  await page.waitForTimeout(ms);
}

async function goto(page, url) {
  for (let attempt = 0; attempt < 4; attempt++) {
    await page.goto(url).catch(() => {});
    await settle(page);
    const body = await page.locator('body').innerText().catch(() => '');
    if (!/Error 1015|being rate limited/.test(body)) return true;
    log('RATE waiting 90s');
    await page.waitForTimeout(90000);
  }
  return false;
}

async function login(page) {
  await goto(page, BASE + '/tr/auth/sign-in');
  await page.locator('#email').fill(process.env.QA_EMAIL);
  await page.locator('#password').fill(process.env.QA_PASS);
  await page
    .waitForFunction(() => { const i = document.querySelector('[name=cf-turnstile-response]'); return !i || i.value; }, null, { timeout: 30000 })
    .catch(() => {});
  await page.locator('form button[type=submit]').first().click();
  await page.waitForURL((u) => !/sign-in/.test(u.toString()), { timeout: 30000 });
  await settle(page);
}

async function mask(page) {
  await page.evaluate(() => {
    const style = document.createElement('style');
    style.textContent =
      'canvas[aria-label*="QR" i], img[alt*="QR" i], svg[aria-label*="QR" i], [data-sensitive] { filter: blur(8px) !important; }' +
      ' [data-sonner-toaster], [data-nextjs-toast], nextjs-portal, #__next-build-watcher, [data-nextjs-dev-tools-button] { display: none !important; }' +
      ' * { caret-color: transparent !important; cursor: none !important; }';
    document.head.appendChild(style);
    for (const el of document.querySelectorAll('p, span, h2, h3, div')) {
      if (el.children.length) continue;
      if (!/kullanım politikasını onaylayın|Accept the acceptable use policy/.test(el.textContent || '')) continue;
      let card = el;
      for (let k = 0; k < 6 && card.parentElement; k++) {
        const up = card.parentElement;
        if (up.getBoundingClientRect().height > 160) break;
        card = up;
      }
      card.style.display = 'none';
    }
    const ipv4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
    const card = /\b(?:\d[ -]?){13,19}\b/g;
    const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const boxes = [];
    let n;
    while ((n = walker.nextNode())) {
      let t = n.nodeValue;
      if (ipv4.test(t)) t = t.replace(ipv4, '203.0.113.10');
      ipv4.lastIndex = 0;
      if (card.test(t)) t = t.replace(card, '•••• •••• •••• ••••');
      card.lastIndex = 0;
      if (t !== n.nodeValue) n.nodeValue = t;
      const hits = (n.nodeValue.match(email) || []).filter((e) => !/@(example\.(com|org|net)|.*\.test)$/i.test(e));
      if (!hits.length) continue;
      const pe = n.parentElement;
      if (!pe || (pe.checkVisibility && !pe.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))) continue;
      const r = document.createRange();
      r.selectNodeContents(n);
      for (const b of r.getClientRects()) {
        if (b.width <= 2 || b.height <= 2) continue;
        const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        if (top && (top === pe || pe.contains(top) || top.contains(pe))) boxes.push(b);
      }
    }
    // Inputs holding real e-mails
    for (const i of document.querySelectorAll('input')) {
      if (email.test(i.value || '') && !/@example\./i.test(i.value)) i.value = 'demo@example.com';
      email.lastIndex = 0;
    }
    for (const b of boxes) {
      const d = document.createElement('div');
      d.style.cssText = 'position:fixed;z-index:2147483647;border-radius:4px;background:#E9E7FB;pointer-events:none;' +
        `left:${b.left - 2}px;top:${b.top - 1}px;width:${b.width + 4}px;height:${b.height + 2}px`;
      document.body.appendChild(d);
    }
  });
}

// PNG -> WebP in the browser (no image tools on the VM). Steps quality down, then scale, to stay <= 250 KB.
async function toWebp(conv, png) {
  const b64 = png.toString('base64');
  let buf;
  for (const [q, s] of [[0.86, 1], [0.78, 1], [0.7, 1], [0.6, 1], [0.7, 0.75], [0.6, 0.6]]) {
    const out = await conv.evaluate(async ([b64, q, s]) => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + b64;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high';
      g.drawImage(img, 0, 0, c.width, c.height);
      const blob = await new Promise((r) => c.toBlob(r, 'image/webp', q));
      const u = new Uint8Array(await blob.arrayBuffer());
      let str = '';
      for (let i = 0; i < u.length; i += 0x8000) str += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
      return btoa(str);
    }, [b64, q, s]);
    buf = Buffer.from(out, 'base64');
    if (buf.length <= 250 * 1024) return buf;
  }
  return buf;
}

const rx = (s) => new RegExp(s, 'i');
async function clickByName(page, re) {
  for (const role of ['button', 'link', 'tab', 'menuitem', 'option', 'radio']) {
    const l = page.getByRole(role, { name: rx(re) }).first();
    if (await l.isVisible().catch(() => false)) { await l.click({ timeout: 5000 }); await settle(page, 900); return true; }
  }
  const t = page.getByText(rx(re)).first();
  if (await t.isVisible().catch(() => false)) { await t.click({ timeout: 5000 }); await settle(page, 900); return true; }
  return false;
}
async function openCora(page) {
  const l = page.locator('button[aria-label*="Cora panel" i]:visible, button[aria-label*="Open Cora" i]:visible, button[aria-label*="Cora" i][aria-label*="aç" i]:visible').first();
  if (!(await l.count())) return false;
  await l.click(); await settle(page, 1500);
  return page.locator('textarea').last().isVisible().catch(() => false);
}
async function runAct(page, s, lang) {
  const a = s.act;
  if (!a) return true;
  const [k, x, y] = a;
  if (k === 'userMenu') {
    const b = page.locator('header button[aria-haspopup="menu"]').last();
    await b.click({ timeout: 5000 }); await page.waitForTimeout(700); return true;
  }
  if (k === 'cmdk') {
    await page.keyboard.press('Control+k'); await page.waitForTimeout(700);
    if (!(await page.locator('[role=dialog] input, [cmdk-input]').first().isVisible().catch(() => false))) { await page.keyboard.press('Meta+k'); await page.waitForTimeout(700); }
    await page.keyboard.type(lang === 'tr' ? x : y, { delay: 60 }); await page.waitForTimeout(1500); return true;
  }
  if (k === 'mobileMenu') {
    await page.setViewportSize({ width: 390, height: 844 }); await settle(page, 800);
    return clickByName(page, 'menü|menu|gezinme|navigation');
  }
  if (k === 'scroll') {
    const h = page.getByRole('heading', { name: rx(x) }).first();
    await h.scrollIntoViewIfNeeded({ timeout: 5000 });
    await page.evaluate(() => window.scrollBy(0, -80)); await page.waitForTimeout(500); return true;
  }
  if (k === 'click') return clickByName(page, x);
  if (k === 'clickSeq') { for (const r of a.slice(1)) if (!(await clickByName(page, r))) return false; return true; }
  if (k === 'cora') return openCora(page);
  if (k === 'coraAsk') {
    if (!/\/cora/.test(page.url())) await openCora(page);
    const box = page.locator('textarea').last();
    await box.fill(lang === 'tr' ? x : y);
    await box.press('Enter');
    await page.waitForTimeout(4000);
    await page.waitForFunction(() => !document.querySelector('[aria-busy=true], [data-streaming=true]'), null, { timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(6000);
    return true;
  }
  if (k === 'dirty') {
    const i = page.locator('main input[type=text]:not([disabled])').first();
    const v = await i.inputValue(); await i.fill(v + ' '); await page.waitForTimeout(800); return true;
  }
  return true;
}

async function resolvePath(page, lang, raw, cache) {
  let p = raw.replace(/\{storeMc\}/g, STORES.storeMc).replace(/\{storeDigital\}/g, STORES.storeDigital);
  for (let guard = 0; guard < 4; guard++) {
    const m = p.match(/^(.*?)\/\{([A-Za-z]+)\}/) || p.match(/^(.*?)[?&][a-z]+=\{([A-Za-z]+)\}/);
    if (!m) break;
    const [, prefix, name] = m;
    const key = name === 'productId' ? 'productId' : prefix + '/{' + name + '}';
    if (!(key in cache)) {
      cache[key] = null;
      let listPath = prefix.split('?')[0];
      if (name === 'starterThemeId') listPath = '/stores/' + STORES.storeMc + '/store/themes';
      if (name === 'productId') listPath = '/stores/' + STORES.storeMc + '/store/products';
      if (name === 'paidThemeId') listPath = '/stores/' + STORES.storeMc + '/store/themes';
      if (name === 'memberId') listPath = '/team';
      await goto(page, BASE + '/' + lang + listPath);
      const pick = (h) => {
        const rest = (h || '').split('?')[0].replace(/^https?:\/\/[^/]+/, '').replace(/^\/(tr|en)/, '');
        if (name === 'starterThemeId') { const em = rest.match(/^\/editor\/([^/]+)/); return em && em[1]; }
        if (name === 'memberId') { const em = rest.match(/^\/team\/members\/([^/]+)/); return em && em[1]; }
        if (name === 'paidThemeId') { const em = rest.match(/\/store\/themes\/([^/]+)\/add/); return em && em[1]; }
        if (!rest.startsWith(listPath + '/')) return null;
        const seg = rest.slice(listPath.length + 1).split('/')[0];
        return seg && !SKIP_SEGMENTS.includes(seg) ? seg : null;
      };
      const hrefs = await page.$$eval('a[href]', (as) => as.map((a) => a.getAttribute('href')));
      for (const h of hrefs) { const v = pick(h); if (v) { cache[key] = decodeURIComponent(v); break; } }
      if (!cache[key]) {
        // Rows that navigate on click instead of links
        const cands = name === 'starterThemeId' ? [page.getByRole('button', { name: /Özelleştir|Customize|Düzenle|Edit/i }).first(), page.getByRole('link', { name: /Özelleştir|Customize/i }).first()]
          : name === 'paidThemeId' ? [page.getByRole('button', { name: /Ekle|Add|Satın al|Buy/i }).first()]
          : [page.locator('main table tbody tr').first(), page.locator('main [role=row]').nth(1), page.locator('main li a, main [data-slot=card] a').first()];
        for (const c of cands) {
          if (!(await c.isVisible().catch(() => false))) continue;
          const before = page.url();
          await c.click({ timeout: 5000 }).catch(() => {});
          await page.waitForURL((u) => u.toString() !== before, { timeout: 8000 }).catch(() => {});
          const v = pick(page.url());
          if (v) { cache[key] = decodeURIComponent(v); break; }
        }
      }
      log('RESOLVE', name, cache[key] ? 'ok' : 'none');
    }
    if (!cache[key]) return null;
    p = p.replace('{' + name + '}', cache[key]);
  }
  return /\{/.test(p) ? null : p;
}

async function storeInfo(page) {
  return page.evaluate(async ([API, id]) => {
    const r = await fetch(API + '/me/stores', { credentials: 'include' });
    if (!r.ok) return null;
    const j = await r.json();
    const list = j.items || j.data || j;
    const s = (Array.isArray(list) ? list : []).find((x) => (x.websiteId || x.id) === id);
    if (!s) return null;
    const flat = JSON.stringify(s);
    const m = flat.match(/[a-z0-9-]+-dev\.craftercms\.xyz/) || flat.match(/[a-z0-9-]+\.craftercms\.xyz/);
    return { host: m ? m[0] : null, sub: s.subdomain || s.slug || null };
  }, [API, STORES.storeMc]).catch(() => null);
}

(async () => {
  const shots = JSON.parse(fs.readFileSync(shotsFile, 'utf8')).filter(
    (s) => !s.skip && s.owner === TESTER && (!filter || filter === '-' || new RegExp(filter).test(s.id))
  );
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP dev-app.crafter.net.tr 127.0.0.1, MAP dev-api.crafter.net.tr 127.0.0.1'] });
  const mk = () => browser.newContext({ viewport: VP, deviceScaleFactor: 2, colorScheme: 'light', locale: 'tr-TR', ignoreHTTPSErrors: true });
  const ctx = await mk();
  const anon = await mk();
  const conv = await (await browser.newContext()).newPage();
  const page = await ctx.newPage();
  page.setDefaultTimeout(20000); page.setDefaultNavigationTimeout(60000);
  await login(page);
  let sfHost = process.env.SF_HOST || null;
  if (!sfHost && shots.some((s) => /^sf/.test(s.path))) {
    const si = await storeInfo(page);
    sfHost = si && (si.host || (si.sub && `${si.sub}-dev.craftercms.xyz`));
    if (!sfHost) {
      await goto(page, `${BASE}/tr/stores/${STORES.storeMc}/settings/domains`);
      const txt = (await page.locator('body').innerText().catch(() => '')) + (await page.content());
      const m = txt.match(/[a-z0-9-]+-dev\.craftercms\.xyz/) || txt.match(/[a-z0-9-]+\.craftercms\.xyz/);
      sfHost = m ? m[0] : null;
    }
    log('STOREFRONT', sfHost ? 'found' : 'missing');
  }
  const results = [];
  const cache = {};
  for (const s of shots) {
    for (const lang of ['tr', 'en']) {
      const file = path.join(outDir, lang, `${s.id}.webp`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      let pg = page;
      let pgCtx = null;
      try {
        await page.setViewportSize(VP);
        let url;
        if (s.path.startsWith('out:')) { pg = await anon.newPage(); url = BASE + '/' + lang + s.path.slice(4); }
        else if (s.path.startsWith('https://')) url = s.path.replace('{lang}', lang);
        else if (s.path.startsWith('sf:')) { if (!sfHost) throw new Error('no storefront host'); url = 'https://' + sfHost + s.path.slice(3); }
        else if (['sfProduct', 'sfCheckout', 'themeDetail'].includes(s.path)) url = null;
        else {
          const p = await resolvePath(page, lang, s.path, cache).catch(() => null);
          if (!p) { results.push({ id: s.id, lang, status: 'unresolved' }); log('UNRESOLVED', s.id, lang); continue; }
          url = BASE + '/' + lang + p;
        }
        if (s.path === 'themeDetail') {
          await goto(pg, `https://dev-themes.crafter.net.tr/${lang}`);
          const c = pg.locator('main a[href*="/"]').filter({ has: pg.locator('img') }).first();
          await c.click({ timeout: 8000 }); await settle(pg, 1500);
        } else if (s.path === 'sfProduct' || s.path === 'sfCheckout') {
          if (!sfHost) throw new Error('no storefront host');
          pgCtx = await mk(); pg = await pgCtx.newPage();
          let ok = await goto(pg, 'https://' + sfHost + (lang === 'en' ? '/en' : ''));
          if (/404|not found|bulunamadı/i.test(await pg.title())) await goto(pg, 'https://' + sfHost);
          // open the first category/product
          const prod = pg.locator('a[href*="/product"], a[href*="/urun"], a[href*="/store/"], a[href*="/category"], a[href*="/kategori"]').first();
          await prod.click({ timeout: 8000 }); await settle(pg, 1500);
          const prod2 = pg.locator('a[href*="/product"], a[href*="/urun"]').first();
          if (await prod2.isVisible().catch(() => false)) { await prod2.click({ timeout: 8000 }); await settle(pg, 1500); }
          if (s.path === 'sfCheckout') {
            if (!(await clickByName(pg, 'Sepete ekle|Add to cart|Satın al|Buy now|Buy'))) throw new Error('no add-to-cart');
            // Minecraft username prompt, if any: synthetic name only
            const un = pg.locator('input[name*=user i], input[placeholder*="kullanıcı" i], input[placeholder*="username" i]').first();
            if (await un.isVisible().catch(() => false)) { await un.fill('ExamplePlayer'); await clickByName(pg, 'Devam|Continue|Onayla|Confirm|Kaydet|Save'); }
            await settle(pg, 1500);
            if (!/checkout/.test(pg.url())) { await clickByName(pg, 'Sepet|Cart'); await clickByName(pg, 'Ödemeye geç|Ödeme|Checkout|Proceed'); }
            await pg.waitForURL(/checkout/, { timeout: 25000 }).catch(() => {});
            await settle(pg, 3000);
            const em = pg.locator('input[type=email]').first();
            if (await em.isVisible().catch(() => false) && !(await em.inputValue())) { await em.fill('buyer@example.com'); await em.blur(); await settle(pg, 2000); }
            if (!/checkout/.test(pg.url())) throw new Error('checkout not reached');
          }
        } else {
          const ok = await goto(pg, url);
          if (!ok) throw new Error('rate limited');
        }
        if (!(await runAct(pg, s, lang).catch((e) => { log('ACTFAIL', s.id, lang, e.message.split('\n')[0]); return false; })))
          log('ACTMISS', s.id, lang);
        await mask(pg);
        await pg.waitForTimeout(300);
        const png = await pg.screenshot({ animations: 'disabled', caret: 'hide' });
        if (KEEP_PNG) fs.writeFileSync(file.replace(/\.webp$/, '.png'), png);
        const webp = await toWebp(conv, png);
        fs.writeFileSync(file, webp);
        const body = await pg.locator('body').innerText().catch(() => '');
        const loading = await pg.locator('[data-slot=skeleton], .animate-pulse').count();
        const status = BAD.test(body) ? 'bad' : loading ? 'loading' : 'ok';
        const u = pg.url().replace(BASE, '').replace(/^https:\/\/[^/]+/, (h) => (/crafterpayments|craftercms/.test(h) ? '<ext>' : h));
        results.push({ id: s.id, lang, status, kb: Math.round(webp.length / 1024), url: u.split('?')[0] });
        log(status.toUpperCase(), s.id, lang, Math.round(webp.length / 1024) + 'KB');
      } catch (e) {
        if (fs.existsSync(file)) fs.unlinkSync(file);
        results.push({ id: s.id, lang, status: 'error', error: e.message.split('\n')[0].slice(0, 160) });
        log('ERR', s.id, lang, e.message.split('\n')[0].slice(0, 160));
      } finally {
        if (pg !== page) await pg.close().catch(() => {});
        if (pgCtx) await pgCtx.close().catch(() => {});
      }
      await page.waitForTimeout(400);
    }
  }
  fs.writeFileSync(path.join(outDir, `result-${TESTER}-${Date.now()}.json`), JSON.stringify(results, null, 1));
  await browser.close();
})().catch((e) => { log('FATAL', e.message.split('\n')[0]); process.exit(1); });
