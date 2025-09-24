import { Actor, Dataset, KeyValueStore, log } from 'apify';
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const SEARCH_URL = 'https://www.bioladen.de/bio-haendler-suche';
const ZIP_INPUT_SEL = 'input[name*="searchplz"], input[placeholder*="PLZ"], input[type="search"], input[type="text"]';
const RADIUS_SELECT_SEL = 'select[name*="distance"], select#distance, select[id*="distance"]';
const FIND_CANDIDATES = 'a:has-text("BIO-HÄNDLER FINDEN"), a:has-text("BIO-H\\u00c4NDLER FINDEN"), button:has-text("BIO-HÄNDLER FINDEN"), button:has-text("BIO-H\\u00c4NDLER FINDEN"), [role="button"]:has-text("BIO-HÄNDLER FINDEN"), [role="button"]:has-text("BIO-H\\u00c4NDLER FINDEN")';
const DETAILS_CANDIDATES = 'a:has-text("DETAILS"), button:has-text("DETAILS"), [role="button"]:has-text("DETAILS")';
const DETAILS_TEXT = 'Details';
const MODAL_SEL = '.modal, [role="dialog"]';
const STEP_TIMEOUT = 15000;
const MODAL_TIMEOUT = 1400; // schnell!

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const padZip = (z) => (''+z).padStart(5, '0');
const recKey = (r) => [ (r.name||'').toLowerCase().trim(), (r.strasse||'').toLowerCase().trim(), (r.plz||'').trim() ].join('||');

async function firstVisible(ctx, selector) {
  const nodes = ctx.locator(selector);
  const n = await nodes.count();
  for (let i=0;i<n;i++) {
    const el = nodes.nth(i);
    try { if (await el.isVisible()) return el; } catch {}
  }
  return null;
}

async function bestResultsContext(page) {
  const contexts = [page, ...page.frames()];
  let best = page, bestScore = -1;
  for (const ctx of contexts) {
    try {
      const btns = await ctx.locator(DETAILS_CANDIDATES).count().catch(()=>0);
      const rows = await ctx.locator('.tx_biohandel_plg .row, article, li').count().catch(()=>0);
      const score = btns*10 + rows;
      if (score > bestScore) { best = ctx; bestScore = score; }
    } catch {}
  }
  return best;
}

async function dismissCookieBanners(ctx) {
  const cands = [
    '[data-testid="uc-accept-all-button"]',
    'button:has-text("Akzeptieren")',
    'button:has-text("Einverstanden")',
    'button:has-text("Zustimmen")',
    '#usercentrics-root button:has-text("Zustimmen")',
  ];
  for (const sel of cands) {
    const el = await firstVisible(ctx, sel);
    if (el) { try { await el.click({ timeout: 1000 }); log.info('Cookie-Banner akzeptiert.'); return; } catch {} }
  }
}

async function ensureBiolaedenTab(ctx) {
  const el = await firstVisible(ctx, 'button:has-text("Bioläden")');
  if (el) { try { await el.click({ timeout: 800 }); } catch {} }
}

async function autoScrollAll(ctx, maxLoops=18) {
  let stable = 0;
  for (let i=0;i<maxLoops;i++) {
    const h1 = await ctx.evaluate(()=>document.body.scrollHeight);
    await ctx.evaluate(()=>window.scrollBy(0, document.body.scrollHeight));
    await sleep(180);
    const h2 = await ctx.evaluate(()=>document.body.scrollHeight);
    if (h2 === h1) { stable++; if (stable>=2) break; } else { stable=0; }
  }
  await ctx.evaluate(()=>window.scrollTo(0,0)).catch(()=>{});
}

function parseFromText(text) {
  const pick = (re)=>{ const m=text.match(re); return m? m[1].trim(): null; };
  const email = pick(/mailto:([^\s)]+)/i) || pick(/E-?Mail\s*[:\-]?\s*([^\s,;]+)/i);
  const tel = pick(/(?:Telefon|Tel\.?)\s*[:\-]?\s*([+\d][\d \/\-\(\)]{6,})/i);
  const plzOrt = text.match(/(\d{5})\s+([A-Za-zÄÖÜäöüß.\-\' ]+)/);
  const strasse = pick(/\b([A-Za-zÄÖÜäöüß.\-\' ]+\s+\d+[a-zA-Z]?)\b/);
  return { email, telefon: tel, plz: plzOrt ? plzOrt[1] : null, ort: plzOrt ? plzOrt[2].trim() : null, strasse };
}

async function parseModal(ctx) {
  const modal = ctx.locator(MODAL_SEL).first();
  await modal.waitFor({ state: 'visible', timeout: MODAL_TIMEOUT });
  const text = (await modal.textContent().catch(()=>''))?.replace(/\s+/g,' ').trim() || '';
  const name = (await modal.locator('h1,h2,h3,strong').first().textContent().catch(()=>null))?.trim() || null;
  const mailHref = await modal.locator('a[href^="mailto:"]').first().getAttribute('href').catch(()=>null);
  const webHref = await modal.locator('a[href^="http"]').first().getAttribute('href').catch(()=>null);
  const parsed = parseFromText(text);
  if (name) parsed.name = name;
  if (mailHref && mailHref.startsWith('mailto:')) parsed.email = parsed.email || mailHref.replace(/^mailto:/i,'');
  if (webHref) parsed.webseite = webHref;
  const closeBtn = modal.locator('button:has-text("Schliessen"), button:has-text("Schließen"), [aria-label*="close" i], .close').first();
  if (await closeBtn.count()) { await closeBtn.click({ timeout: 800 }).catch(()=>{}); } else { await ctx.keyboard.press('Escape').catch(()=>{}); }
  await sleep(40);
  return parsed;
}

async function scrapeCardsQuick(ctx) {
  const out = [];
  const cards = await ctx.locator('.tx_biohandel_plg .row, .store-list-item, .shop-list-item, article, li').all();
  for (const c of cards) {
    const text = (await c.textContent().catch(()=>''))?.replace(/\s+/g,' ').trim() || '';
    const name = (await c.locator('h1,h2,h3,strong').first().textContent().catch(()=>null))?.trim() || null;
    const extra = parseFromText(text);
    const rec = { name, ...extra };
    if (rec.name || rec.plz) out.push(rec);
  }
  return out;
}

async function scrapeResults(ctx) {
  const out = [];
  // 1) Karten schnell parsen für sofortige Ergebnisse
  const quick = await scrapeCardsQuick(ctx);
  out.push(...quick);

  // 2) Details anklicken, kurz warten, Modal parsen
  const buttons = ctx.locator(DETAILS_CANDIDATES);
  const n = await buttons.count();
  log.info(`DETAILS buttons: ${n}`);
  for (let i=0; i<n; i++) {
    const btn = buttons.nth(i);
    log.info(`→ DETAILS ${i+1}/${n}`);
    try {
      await btn.scrollIntoViewIfNeeded();
      await btn.click({ timeout: 800 });
      const rec = await parseModal(ctx);
      if (rec.name || rec.plz || rec.email || rec.telefon) out.push(rec);
    } catch(e) {
      log.debug(`DETAILS ${i+1} skip: ${e.message}`);
      try { await ctx.keyboard.press('Escape'); } catch {}
    }
  }
  return out;
}

async function findFormContext(page) {
  const contexts = [page, ...page.frames()];
  for (const ctx of contexts) {
    const input = await firstVisible(ctx, ZIP_INPUT_SEL);
    if (input) return ctx;
  }
  return page;
}

async function submitFormForZip(page, zipStr, radiusKm) {
  const formCtx = await findFormContext(page);
  await dismissCookieBanners(page);
  await dismissCookieBanners(formCtx);

  const input = await firstVisible(formCtx, ZIP_INPUT_SEL);
  if (!input) throw new Error('Kein sichtbares PLZ-Feld gefunden.');

  try { await input.click({ timeout: 1000 }); await formCtx.keyboard.press('Control+A').catch(()=>{}); await formCtx.keyboard.press('Meta+A').catch(()=>{}); await formCtx.keyboard.press('Backspace').catch(()=>{}); } catch {}
  try { await input.fill(zipStr, { timeout: 1000 }); }
  catch { await formCtx.evaluate((sel,v)=>{ const el=document.querySelector(sel); if(el){ el.value=v; el.dispatchEvent(new Event('input',{bubbles:true})); }}, ZIP_INPUT_SEL, zipStr); }

  const rsel = await firstVisible(formCtx, RADIUS_SELECT_SEL);
  if (rsel) { try { await rsel.selectOption({ value: String(radiusKm) }); } catch {} }

  const findBtn = await firstVisible(formCtx, FIND_CANDIDATES);
  if (findBtn) { try { await findBtn.click({ timeout: 1000 }); } catch {} }
  else { try { await formCtx.keyboard.press('Enter'); } catch {} }

  // Ergebnisse neu bewerten
  const ctx = await bestResultsContext(page);
  await ensureBiolaedenTab(ctx);
  await ctx.waitForLoadState('domcontentloaded', { timeout: 4000 }).catch(()=>{});
  await autoScrollAll(ctx);
  return ctx;
}

await Actor.main(async () => {
  const input = await Actor.getInput() || {};
  const radiusKm = Number(input.radiusKm ?? 50);
  const delayMs = Number(input.delayMsBetweenZips ?? 15);

  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    locale: 'de-DE',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0 Safari/537.36',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);

  await page.goto(SEARCH_URL, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT });
  await dismissCookieBanners(page);
  await page.waitForTimeout(300);

  const plzPath = path.join(process.cwd(), 'plz_full.json');
  const zips = JSON.parse(fs.readFileSync(plzPath, 'utf-8'));
  log.info(`PLZ in Lauf: ${zips.length}`);

  const kv = await KeyValueStore.open('seen-store');
  const seenKey = 'seen-map';
  let seen = await kv.getValue(seenKey) || {};

  for (let i=0; i<zips.length; i++) {
    const zip = padZip(zips[i]);
    log.info(`=== ${i+1}/${zips.length} | PLZ ${zip} ===`);
    try {
      const ctx = await submitFormForZip(page, zip, radiusKm);
      const recs = await scrapeResults(ctx);
      log.info(`PLZ ${zip}: ${recs.length} Roh-Datensätze`);
      let added = 0;
      for (const rec of recs) {
        const key = recKey(rec);
        if (seen[key]) continue;
        seen[key] = 1;
        await Dataset.pushData(rec);
        added++;
      }
      log.info(`PLZ ${zip}: ${added} neue Datensätze gespeichert`);
      if (added > 0) await kv.setValue(seenKey, seen);
    } catch(e) {
      log.warning(`PLZ ${zip} Fehler: ${e.message}`);
    }
    if (delayMs>0) await sleep(delayMs);
  }

  await page.close(); await context.close(); await browser.close();
  await Dataset.pushData({ __summary__: true, deduped_total: Object.keys(seen).length, plz_processed: zips.length });
});
