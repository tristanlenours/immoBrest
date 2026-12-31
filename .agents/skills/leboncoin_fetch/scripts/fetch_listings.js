const dns = require('node:dns');
dns.setDefaultResultOrder('ipv4first');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {
  normalizeString,
  normalizeForDup,
  decodeHtmlEntities,
  formatPrice,
  detectQuartier,
  hasIdentifiedQuartier,
  scoreProperty,
  buildHeadline,
  keywordComplement
} = require('../../shared/listing_utils');
const {
  ListingStore,
  rowToParsed,
  linksFromRow,
  buildLinkFields,
  siteOfLinkKey,
  rowToDupInput,
  sourceKeyOf,
  parseFrenchDateToIso,
  formatFrenchDateTime,
  LINK_LABELS,
  SOLD_STATUS
} = require('../../shared/listing_store');
const { scoreAll, LOW_SCORE_REASON } = require('../../leboncoin_scoring/scripts/score_listings');
const { enrichAll } = require('../../listing_enrich/scripts/enrich_listings');
const { extractPhotosFromHtml, photosFromLeboncoinAd } = require('../../shared/photos');

// Captures d'écran des annonces à fort score : leboncoin_searches/<id>/latest_screenshot.jpg,
// copiées vers docs/public/screenshots par la génération du site.
const SCREENSHOTS_DIR = path.resolve(__dirname, '../../../../leboncoin_searches');
const SCREENSHOT_MAX_WIDTH = 1280;

// Délais maximaux : un site ou un onglet Chrome qui ne répond plus fait échouer l'étape en cours
// (annonce ou source) au lieu de figer tout le relevé.
const HTTP_TIMEOUT_MS = 30_000;
const CDP_TIMEOUT_MS = 30_000;
const fetch = (url, options = {}) => globalThis.fetch(url, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS), ...options });

// Magasin d'annonces Supabase, initialisé dans run().
let store = null;

function formatLeboncoinDate(dateStr) {
  if (!dateStr) return null;
  const d = new Date(dateStr.replace(' ', 'T'));
  if (isNaN(d.getTime())) return null;
  return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }) + 
    ' à ' + String(d.getHours()).padStart(2, '0') + 'h' + String(d.getMinutes()).padStart(2, '0');
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Budget 300-600 k€ pour une nouvelle annonce. Un bien déjà suivi le reste sous 300 k€ : sinon sa
// baisse de prix le ferait disparaître des relevés, puis passer pour vendu.
function isOutOfBudget(price, url) {
  if (typeof price !== 'number') return false;
  if (price > 600000) return true;
  if (price >= 300000) return false;
  return !store.all().some(row => row.review_status !== 'rejected' && Object.values(linksFromRow(row)).includes(url));
}

// Annonce lue sur une source mais refusée par les filtres : tracée pour la piste d'audit.
function logFiltered(source, url, title, price, reason) {
  console.log(`[SKIPPED - FILTER] ${title} : ${reason}`);
  store.audit({ type: 'filtered', source, url, title, price: typeof price === 'number' ? price : null, detail: reason });
}

const { exec } = require('child_process');

async function waitForPort(port, maxRetries = 15, delay = 1000) {
  const chromeBin = process.env.CHROME_BIN || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const chromeProfile = process.env.CHROME_PROFILE_DIR || path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'User Data', 'TempProfile');
  for (let i = 0; i < maxRetries; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`);
      const data = await res.json();
      return data;
    } catch (e) {
      if (i === 0) {
        console.log(`Chrome port ${port} not active. Attempting to start Chrome in debugging mode...`);
        exec(`start "" "${chromeBin}" --remote-debugging-port=${port} "--user-data-dir=${chromeProfile}"`);
      }
      if (i < maxRetries - 1) {
        await sleep(delay);
      }
    }
  }
  throw new Error(`Could not connect to Chrome debug port ${port}`);
}

async function evaluateInTab(webSocketDebuggerUrl, expression, options = {}) {
  const { waitForExpr = null, maxWaitMs = 15000 } = options;
  const ws = new global.WebSocket(webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WebSocket timeout connecting to tab')), 5000);
      t.unref();
      ws.onopen = () => { clearTimeout(t); resolve(); };
      ws.onerror = (err) => { clearTimeout(t); reject(err); };
    });
    
    let msgId = 1;
    function sendCommand(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = msgId++;
        let t;
        const handler = (event) => {
          const msg = JSON.parse(event.data);
          if (msg.id === id) {
            clearTimeout(t);
            ws.removeEventListener('message', handler);
            if (msg.error) reject(new Error(JSON.stringify(msg.error)));
            else resolve(msg.result);
          }
        };
        ws.addEventListener('message', handler);
        t = setTimeout(() => {
          ws.removeEventListener('message', handler);
          reject(new Error(`Chrome ne répond pas à ${method} (${CDP_TIMEOUT_MS / 1000} s)`));
        }, CDP_TIMEOUT_MS);
        t.unref();
        ws.send(JSON.stringify({ id, method, params }));
      });
    }
    
    await sendCommand('Runtime.enable');
    
    // Attendre que la page cible soit réellement chargée (pas about:blank ni en cours d'hydratation).
    const deadline = Date.now() + maxWaitMs;
    const readyCheckExpr = waitForExpr
      ? `(() => { try { return location.href && location.href !== 'about:blank' && document.readyState === 'complete' && Boolean(${waitForExpr}); } catch { return false; } })()`
      : `(() => { try { return location.href && location.href !== 'about:blank' && document.readyState === 'complete'; } catch { return false; } })()`;

    while (Date.now() < deadline) {
      const res = await sendCommand('Runtime.evaluate', {
        expression: readyCheckExpr,
        returnByValue: true
      });
      if (res?.result?.value === true) break;
      await sleep(1000);
    }
    
    // Temps de lecture naturel avant extraction
    const readingDelay = Math.floor(Math.random() * 2500) + 2500;
    await sleep(readingDelay);
    
    const evalRes = await sendCommand('Runtime.evaluate', {
      expression,
      returnByValue: true
    });
    
    return evalRes.result.value;
  } finally {
    try { ws.close(); } catch {}
  }
}

async function captureScreenshotInTab(webSocketDebuggerUrl) {
  const ws = new global.WebSocket(webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WebSocket timeout connecting to tab')), 5000);
      t.unref();
      ws.onopen = () => { clearTimeout(t); resolve(); };
      ws.onerror = (err) => { clearTimeout(t); reject(err); };
    });
    
    let msgId = 1;
    function sendCommand(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = msgId++;
        let t;
        const handler = (event) => {
          const msg = JSON.parse(event.data);
          if (msg.id === id) {
            clearTimeout(t);
            ws.removeEventListener('message', handler);
            if (msg.error) reject(new Error(JSON.stringify(msg.error)));
            else resolve(msg.result);
          }
        };
        ws.addEventListener('message', handler);
        t = setTimeout(() => {
          ws.removeEventListener('message', handler);
          reject(new Error(`Chrome ne répond pas à ${method} (${CDP_TIMEOUT_MS / 1000} s)`));
        }, CDP_TIMEOUT_MS);
        t.unref();
        ws.send(JSON.stringify({ id, method, params }));
      });
    }
    
    await sendCommand('Page.enable');
    
    // Poll for document.readyState
    for (let i = 0; i < 15; i++) {
      const res = await sendCommand('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
      if (res.result.value === 'complete' || res.result.value === 'interactive') break;
      await sleep(1000);
    }
    
    await sleep(2500); // Wait for images & styles to settle
    
    let clipParams = undefined;
    try {
      const evalClip = await sendCommand('Runtime.evaluate', {
        expression: `(() => {
          if (!window.location.href.includes('leboncoin.fr')) return null;
          
          let photosEl = null;
          const els = Array.from(document.querySelectorAll('*'));
          
          const photoBtn = els.find(el => {
            const txt = el.textContent.trim();
            return /Voir les \\d+ photos/i.test(txt) && el.children.length === 0;
          });
          
          if (photoBtn) {
            let curr = photoBtn;
            while (curr && curr !== document.body) {
              const rect = curr.getBoundingClientRect();
              if (rect.height > 200 && rect.width > 300) {
                photosEl = curr;
                break;
              }
              curr = curr.parentElement;
            }
          }
          
          if (!photosEl) {
            const selectors = [
              'div[data-testid="adview-gallery"]',
              'section[class*="gallery"]',
              'div[class*="gallery"]',
              '.adview-gallery',
              '[data-testid="gallery-container"]'
            ];
            for (const sel of selectors) {
              const el = document.querySelector(sel);
              if (el) {
                photosEl = el;
                break;
              }
            }
          }
          
          if (!photosEl) {
            const imgs = Array.from(document.querySelectorAll('img')).filter(img => {
              const rect = img.getBoundingClientRect();
              return rect.width > 300 && rect.height > 200;
            });
            if (imgs.length > 0) {
              photosEl = imgs[0].parentElement;
            }
          }
          
          if (!photosEl) return null;
          
          const photosRect = photosEl.getBoundingClientRect();
          
          // Find info box
          let infoBoxEl = document.querySelector('section[class*="overlapContentBlock"]') || 
                          document.querySelector('section[class*="OverlapContentBlock"]') ||
                          document.querySelector('[class*="OverlapContentBlock_overlapContentBlock"]');
                          
          let infoBoxRect = null;
          if (infoBoxEl) {
            infoBoxRect = infoBoxEl.getBoundingClientRect();
          } else {
            for (const el of els) {
              const rect = el.getBoundingClientRect();
              if (rect.height > 80 && rect.height < 450 && rect.width > 200 && rect.width < 800) {
                const text = el.textContent.trim();
                if (text.includes('€') && el.tagName === 'SECTION') {
                  infoBoxRect = rect;
                  break;
                }
              }
            }
          }
          
          if (!infoBoxRect) {
            const h1El = document.querySelector('h1');
            if (h1El) {
              let curr = h1El;
              while (curr && curr !== document.body) {
                const rect = curr.getBoundingClientRect();
                if (rect.height > 100 && curr.textContent.includes('€')) {
                  infoBoxRect = rect;
                  break;
                }
                curr = curr.parentElement;
              }
            }
          }
          
          const x = photosRect.x;
          const y = photosRect.y;
          const width = photosRect.width;
          let height = photosRect.height;
          
          if (infoBoxRect) {
            const bottom = infoBoxRect.bottom;
            if (bottom > y) {
              height = (bottom - y) + 16;
            }
          }
          
          return {
            x: Math.max(0, Math.floor(x)),
            y: Math.max(0, Math.floor(y)),
            width: Math.max(100, Math.floor(width)),
            height: Math.max(100, Math.floor(height)),
            scale: 1
          };
        })()`,
        returnByValue: true
      });
      
      if (evalClip && evalClip.result && evalClip.result.value) {
        clipParams = evalClip.result.value;
        console.log('Calculated crop coordinates for Leboncoin screenshot:', clipParams);
      }
    } catch (e) {
      console.warn('Could not calculate crop coordinates:', e.message);
    }
    
    console.log('Capturing screenshot...');
    // JPEG de SCREENSHOT_MAX_WIDTH px de large au plus : un PNG pleine résolution pèse 3 à 4 Mo.
    const captureParams = { format: 'jpeg', quality: 80 };
    try {
      const view = (await sendCommand('Runtime.evaluate', {
        expression: '({ x: window.scrollX, y: window.scrollY, width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 })',
        returnByValue: true
      })).result.value;
      const clip = clipParams || { x: view.x, y: view.y, width: view.width, height: view.height };
      captureParams.clip = { ...clip, scale: Math.min(1, SCREENSHOT_MAX_WIDTH / (clip.width * view.dpr)) };
    } catch (e) {
      if (clipParams) captureParams.clip = clipParams;
    }
    const result = await sendCommand('Page.captureScreenshot', captureParams);
    return Buffer.from(result.data, 'base64');
  } finally {
    try { ws.close(); } catch {}
  }
}

let chromeDebugChecked = null;
async function isChromeDebugReady() {
  if (chromeDebugChecked !== null) return chromeDebugChecked;
  try {
    const res = await fetch('http://127.0.0.1:9222/json/version', { signal: AbortSignal.timeout(1500) });
    chromeDebugChecked = res.ok;
  } catch {
    chromeDebugChecked = false;
  }
  return chromeDebugChecked;
}

async function captureHenryScreenshot(url) {
  if (!(await isChromeDebugReady())) return null;
  try {
    console.log(`Opening Chrome tab to screenshot agency property: ${url}`);
    const openRes = await fetch('http://127.0.0.1:9222/json/new?' + encodeURIComponent(url), { method: 'PUT' });
    const tab = await openRes.json();
    
    try {
      const buf = await captureScreenshotInTab(tab.webSocketDebuggerUrl);
      return buf;
    } finally {
      await fetch(`http://127.0.0.1:9222/json/close/${tab.id}`);
    }
  } catch (e) {
    console.error(`Error capturing agency screenshot for ${url}:`, e.message);
    return null;
  }
}

function extractSurface(title, description, specsSurface) {
  if (specsSurface) {
    const num = parseFloat(specsSurface.replace(/[^\d.]/g, ''));
    if (!isNaN(num)) return num;
  }
  const match = (title + ' ' + description).match(/(\d+(?:\.\d+)?)\s*(?:m²|m2|metres carrés)/i);
  return match ? parseFloat(match[1]) : null;
}

function parsePrice(priceStr) {
  if (priceStr.toLowerCase().includes('demande') || priceStr.toLowerCase().includes('non renseigné') || priceStr.toLowerCase().includes('offert')) {
    return 'Prix sur demande';
  }
  const num = parseInt(priceStr.replace(/[^\d]/g, ''), 10);
  return isNaN(num) ? 'Prix sur demande' : num;
}

function isExcluded(title, description, location) {
  const fullText = (title + ' ' + description + ' ' + location).toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, ""); // strip accents
    
  // Check outside Brest
  const nearbyTowns = [
    'landeda', 'guipavas', 'plougastel', 'plouzane', 'relecq', 'gouesnou', 
    'plouguerneau', 'guilers', 'plougonvelin', 'locmaria-plouzane', 'milizac',
    'saint-renan', 'saint renan'
  ];
  for (const town of nearbyTowns) {
    if (fullText.includes(town)) {
      const startDesc = description.substring(0, 150).toLowerCase();
      if (startDesc.includes(town)) return `hors Brest (${town})`;
      if (location.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").includes(town)) return `hors Brest (${town})`;
      if (title.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").includes(town)) return `hors Brest (${town})`;
      
      if (description.toLowerCase().includes('située à ' + town) || 
          description.toLowerCase().includes('situé à ' + town) ||
          description.toLowerCase().includes('située sur la commune de ' + town) ||
          description.toLowerCase().includes('situé sur la commune de ' + town)) {
        return `hors Brest (${town})`;
      }
    }
  }
  
  // Specific exclusions: lambezellec, lambezelec, kervao, bohars, saint pierre, quatre moulins, croix-rouge, kergaradec, europe, kerbonne, bellevue, saint-marc, fontaine margot, colocation
  const specificExclusions = [
    'lambezellec', 'lambezelec', 'kervao', 'bohars',
    'saint pierre', 'saint-pierre', 'st-pierre', 'st pierre', 'sait pierre',
    '4 moulins', 'quatre moulins', 'quatre-moulins',
    'croix-rouge', 'croix rouge', 'la croix rouge',
    'kergaradec', 'europe', 'kerbonne', 'bellevue',
    'saint-marc', 'saint marc', 'st-marc', 'st marc',
    'fontaine margot', 'fontaine-margot',
    'jardins de la falaise', 'jardin de la falaise', 'les jardins de la falaise',
    'colocation', 'co-location'
  ];
  
  const normTitle = normalizeString(title);
  const normLoc = normalizeString(location);
  const normDesc = normalizeString(description);
  const normDescStart = normDesc.substring(0, 200);

  for (const exc of specificExclusions) {
    const cleanExc = normalizeString(exc);
    if (normLoc.includes(cleanExc) || normTitle.includes(cleanExc) || normDescStart.includes(cleanExc)) {
      return `secteur exclu (${exc})`;
    }
    
    // Check for explicit location phrases in the description
    if (
      normDesc.includes('situe a ' + cleanExc) ||
      normDesc.includes('situee a ' + cleanExc) ||
      normDesc.includes('quartier de ' + cleanExc) ||
      normDesc.includes('quartier ' + cleanExc) ||
      normDesc.includes('secteur de ' + cleanExc) ||
      normDesc.includes('secteur ' + cleanExc) ||
      normDesc.includes('sur ' + cleanExc)
    ) {
      return `secteur exclu (${exc})`;
    }
  }
  
  // Rive Droite exclusion (unless explicitly Capucins or Recouvrance)
  const normFull = normTitle + ' ' + normDesc + ' ' + normLoc;
  if (normFull.includes('rive droite') || normFull.includes('rive-droite')) {
    if (!normFull.includes('capucins') && !normFull.includes('recouvrance')) {
      return 'rive droite hors Capucins et Recouvrance';
    }
  }
  
  // Strict check: must have an identified recognized quartier
  if (!hasIdentifiedQuartier(title, description, location)) {
    return 'aucun quartier reconnu';
  }
  
  return null;
}

// Quick in-memory scorer delegating to unified scoreProperty from listing_utils.js
function quickScoreProperty(title, description, detailsText, type) {
  const { score } = scoreProperty(title, description, detailsText, type);
  return score;
}

async function scrapeHenry() {
  console.log('--- SCRAPING AGENCE HENRY ---');
  const listings = [];
  const seenPageIds = new Set();
  const seenBrestIds = new Set();
  
  for (let page = 1; page <= 10; page++) {
    try {
      console.log(`Fetching Agence Henry page ${page}...`);
      const res = await fetch(`https://agence-henry.com/fr/ventes?page=${page}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' }
      });
      const html = await res.text();

      const liRegex = /<li[^>]*class="[^"]*property[^"]*"[^>]*data-property-id="(\d+)"[^>]*>([\s\S]*?)<\/li>/g;
      let match;
      // Page sans aucun bien : la liste est terminée, inutile de charger les suivantes.
      if (res.ok && !/data-property-id="\d+"/.test(html)) break;

      let newOnPage = 0;
      while ((match = liRegex.exec(html)) !== null) {
        const id = match[1];
        const liHtml = match[2];
        if (!seenPageIds.has(id)) {
          seenPageIds.add(id);
          newOnPage++;
        }
        if (seenBrestIds.has(id)) continue;
        
        const isAppartement = liHtml.toLowerCase().includes('appartement');
        const isMaison = liHtml.toLowerCase().includes('maison');
        const isBrest = liHtml.toLowerCase().includes('brest');
        
        if ((isAppartement || isMaison) && isBrest) {
          const hrefMatch = liHtml.match(/href="([^"]+)"/);
          if (hrefMatch) {
            seenBrestIds.add(id);
            listings.push({
              id,
              url: 'https://agence-henry.com' + hrefMatch[1]
            });
          }
        }
      }
      // Si la pagination répète la dernière page sans aucun nouvel identifiant, on s'arrête.
      if (res.ok && newOnPage === 0) {
        console.log(`Agence Henry : fin de pagination atteinte (page ${page} sans nouvel identifiant).`);
        break;
      }
      await sleep(300);
    } catch (e) {
      console.error(`Error fetching Henry page ${page}:`, e.message);
    }
  }
  
  console.log(`Found ${listings.length} Brest listings on Agence Henry index pages.`);
  const results = [];
  
  for (const item of listings) {
    try {
      await sleep(500); // Polite delay
      
      const res = await fetch(item.url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' }
      });
      const detailHtml = await res.text();
      
      const titleMatch = detailHtml.match(/<h1[^>]*class="[^"]*property-title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i) || detailHtml.match(/<title>([^<]+)<\/title>/i);
      const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')) : '';
      
      const priceMatch = detailHtml.match(/<span class="price">([^<]+)<\/span>/i) || detailHtml.match(/<p class="price">([^<]+)<\/p>/i);
      const rawPrice = priceMatch ? priceMatch[1].replace(/\s+/g, ' ').trim() : 'Prix sur demande';
      const parsedPrice = parsePrice(rawPrice);
      
      const descMatch = detailHtml.match(/<p class="comment" id="description">([\s\S]*?)<\/p>/);
      const description = descMatch ? decodeHtmlEntities(descMatch[1].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')) : '';
      
      const surfaceMatch = detailHtml.match(/Surface<\/span><span>([^<]+)<\/span>/i);
      const surface = surfaceMatch ? surfaceMatch[1].trim() : '';
      
      // Strict filters and Exclusions
      const excluded = isExcluded(title, description, 'Brest');
      if (excluded) {
        logFiltered('Agence Henry', item.url, title, parsedPrice, excluded);
        continue;
      }
      
      // 2. Surface filter: [85, 150] m²
      const surfaceNum = extractSurface(title, description, surface);
      if (surfaceNum === null || surfaceNum < 85 || surfaceNum > 150) {
        logFiltered('Agence Henry', item.url, title, parsedPrice, `surface ${surfaceNum === null ? 'inconnue' : surfaceNum + ' m²'} hors 85-150 m²`);
        continue;
      }
      
      // 3. Price filter: [300k, 600k] or Prix sur demande
      if (isOutOfBudget(parsedPrice, item.url)) {
        logFiltered('Agence Henry', item.url, title, parsedPrice, `prix ${parsedPrice} € hors 300-600 k€`);
        continue;
      }
      
      console.log(`Scraping detail page: ${item.url}`);
      
      const piecesMatch = detailHtml.match(/Pièces<\/span><span>([^<]+)<\/span>/i);
      const pieces = piecesMatch ? piecesMatch[1].trim() : '';
      
      const floorMatch = detailHtml.match(/Étage<\/span><span>([^<]+)<\/span>/i);
      const floor = floorMatch ? floorMatch[1].trim() : '';
      
      const prestationsMatch = detailHtml.match(/Prestations<\/h3><\/div>([\s\S]*?)<\/div>/i) || detailHtml.match(/Prestations<\/h3>([\s\S]*?)<\/ul>/i);
      const prestations = prestationsMatch ? decodeHtmlEntities(prestationsMatch[1].replace(/<[^>]+>/g, ' ')) : '';
      
      const isMaison = item.url.includes('vente+maison') || title.toLowerCase().includes('maison');
      const type = isMaison ? 'Maison' : 'Appartement';
      
      results.push({
        source: 'Agence Henry',
        url: item.url,
        photos: extractPhotosFromHtml(detailHtml),
        title,
        price: formatPrice(parsedPrice),
        location: 'Brest',
        description,
        type,
        specs: {
          surface: surfaceNum + ' m²',
          pieces,
          floor,
          prestations
        }
      });
    } catch (e) {
      console.error(`Error scraping Henry property ${item.url}:`, e.message);
    }
  }
  
  return results;
}

// Recherche fixe, alignée sur les critères du projet : la dernière vue de chaque annonce en dépend,
// elle ne doit varier ni selon l'onglet ouvert ni selon une recherche enregistrée.
// - locations=Brest_29200 (sans rayon 5 km) évite de charger les communes limitrophes hors Brest.
// - real_estate_type peut être découpé en deux passes : maisons (1) ou appartements (2), ou les deux (1,2).
// - mode=full : prix 250-600 k€ (pour revoir les biens suivis passés sous 300 k€) sur toutes les pages.
// - mode=recent : prix 300-600 k€, 1 page la plus récente (35 annonces triées par date) par défaut pour éviter les CAPTCHA DataDome sur la page 2.
function buildLeboncoinSearchUrl(realEstateType = 'all', { priceMin = 250000, priceMax = 600000 } = {}) {
  const typeParam = realEstateType === 'maisons' ? '1' : realEstateType === 'appartements' ? '2' : '1%2C2';
  return `https://www.leboncoin.fr/recherche?category=9&locations=Brest_29200&price=${priceMin}-${priceMax}&square=85-150&immo_sell_type=old&real_estate_type=${typeParam}&owner_type=all&sort=time&order=desc`;
}
const LEBONCOIN_MAX_PAGES = 10;
const LEBONCOIN_RECENT_MAX_PAGES = Number(process.env.LEBONCOIN_RECENT_MAX_PAGES) || 1;
const LEBONCOIN_PAGE_SIZE = 35;

// Rythme modéré et bornes de sécurité pour éviter de solliciter Leboncoin trop rapidement.
const LEBONCOIN_PAGE_DELAY_MIN_MS = Number(process.env.LEBONCOIN_PAGE_DELAY_MIN_MS) || 12_000;
const LEBONCOIN_PAGE_DELAY_MAX_MS = Number(process.env.LEBONCOIN_PAGE_DELAY_MAX_MS) || 22_000;
const LEBONCOIN_DETAIL_DELAY_MIN_MS = Number(process.env.LEBONCOIN_DETAIL_DELAY_MIN_MS) || 10_000;
const LEBONCOIN_DETAIL_DELAY_MAX_MS = Number(process.env.LEBONCOIN_DETAIL_DELAY_MAX_MS) || 18_000;
const LEBONCOIN_MAX_DETAIL_OPENS = Number(process.env.LEBONCOIN_MAX_DETAIL_OPENS) || 8;
const LEBONCOIN_RECENT_MAX_DETAIL_OPENS = Number(process.env.LEBONCOIN_RECENT_MAX_DETAIL_OPENS) || 4;
const LEBONCOIN_MAX_CONSECUTIVE_EMPTY = 2;
// Par défaut, on n'ouvre pas une fiche Leboncoin uniquement pour une capture si searchData
// contient déjà la description complète et les photos (activer via LEBONCOIN_SCREENSHOTS=1).
const LEBONCOIN_SCREENSHOTS_ENABLED = process.env.LEBONCOIN_SCREENSHOTS === '1';
const LEBONCOIN_KEEP_TAB_ON_BLOCK = process.env.LEBONCOIN_KEEP_TAB_ON_BLOCK === '1';

function filteredSnippetKey(subject, body) {
  return normalizeForDup(`${subject || ''}|${String(body || '').slice(0, 120)}`).slice(0, 80);
}

function randomDelay(minMs, maxMs) {
  const lo = Math.min(minMs, maxMs);
  const hi = Math.max(minMs, maxMs);
  return Math.floor(Math.random() * (hi - lo + 1)) + lo;
}

function isBodyTruncated(body) {
  const txt = String(body || '').trim();
  if (!txt || txt.length < 40) return true;
  return /(\.{3}|…)\s*$/.test(txt);
}

// Annonces Leboncoin écartées (secteur exclu, quartier non reconnu, surface) : mémorisées localement
// pour ne pas réexaminer la fiche à chaque passage. Une annonce est réexaminée si son prix ou
// sa date d'indexation change (modification, remontée), ou après FILTERED_RECHECK_DAYS.
const FILTERED_CACHE_FILE = path.resolve(__dirname, '../../../../.cache/leboncoin_filtered.json');
const FILTERED_RECHECK_DAYS = 30;

function loadFilteredCache() {
  try {
    return JSON.parse(fs.readFileSync(FILTERED_CACHE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveFilteredCache(cache, dryRun) {
  if (dryRun) return;
  const cutoff = Date.now() - FILTERED_RECHECK_DAYS * 86400000;
  const kept = Object.fromEntries(Object.entries(cache).filter(([, e]) => Date.parse(e.checked_at) >= cutoff));
  fs.mkdirSync(path.dirname(FILTERED_CACHE_FILE), { recursive: true });
  fs.writeFileSync(FILTERED_CACHE_FILE, JSON.stringify(kept, null, 1));
}

async function openLeboncoinCdp(target, timeoutMs = CDP_TIMEOUT_MS) {
  const ws = new global.WebSocket(target.webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WebSocket timeout connecting to Leboncoin tab')), 5000);
      t.unref();
      ws.onopen = () => { clearTimeout(t); resolve(); };
      ws.onerror = (err) => { clearTimeout(t); reject(err); };
    });

    let msgId = 1;
    function sendCommand(method, params = {}, cmdTimeoutMs = timeoutMs) {
      return new Promise((resolve, reject) => {
        const id = msgId++;
        let t;
        const handler = (event) => {
          const msg = JSON.parse(event.data);
          if (msg.id === id) {
            clearTimeout(t);
            ws.removeEventListener('message', handler);
            if (msg.error) reject(new Error(JSON.stringify(msg.error)));
            else resolve(msg.result);
          }
        };
        ws.addEventListener('message', handler);
        t = setTimeout(() => {
          ws.removeEventListener('message', handler);
          reject(new Error(`Chrome ne répond pas à ${method} (${cmdTimeoutMs / 1000} s)`));
        }, cmdTimeoutMs);
        t.unref();
        ws.send(JSON.stringify({ id, method, params }));
      });
    }

    await sendCommand('Runtime.enable', {}, Math.min(timeoutMs, 15_000));
    await sendCommand('Page.enable', {}, Math.min(timeoutMs, 15_000));
    return { ws, sendCommand };
  } catch (err) {
    try { ws.close(); } catch {}
    throw err;
  }
}

const leboncoinAdIdOf = url => (/leboncoin\.fr\/.*?\/(\d+)(?:\.htm)?\/?(?:[?#].*)?$/.exec(String(url || '')) || [])[1] || null;

// Annonce Leboncoin -> bien déjà connu, par n'importe lequel de ses liens : un bien vendu par plusieurs
// agences a plusieurs annonces Leboncoin. Même priorité que ListingStore.findDuplicate : un bien gardé
// passe avant la fiche d'origine du lien, qui peut être en corbeille.
function indexLeboncoinLinks(rows) {
  const priority = { approved: 0, sas: 1, rejected: 2 };
  const index = new Map();
  for (const row of [...rows].sort((a, b) => priority[a.review_status] - priority[b.review_status])) {
    for (const url of Object.values(linksFromRow(row))) {
      const adId = leboncoinAdIdOf(url);
      if (adId && !index.has(adId)) index.set(adId, row);
    }
  }
  return index;
}

// Prix à retenir pour un bien revu par un lien secondaire. Chaque agence affiche le sien : celui de
// l'annonce principale fait foi, sinon le prix du bien alternerait d'un relevé à l'autre. Le prix d'un
// lien secondaire n'est repris que si un relevé complet montre que l'annonce principale a disparu.
function linkedAdPrice(known, runPrices, completeRun) {
  const mainId = leboncoinAdIdOf(known.url);
  if (runPrices.has(mainId)) return runPrices.get(mainId);
  if (!completeRun) return known.price;
  const prices = Object.values(linksFromRow(known)).map(leboncoinAdIdOf).filter(id => runPrices.has(id)).map(id => runPrices.get(id));
  return prices.length === 0 || prices.includes(known.price) ? known.price : prices[0];
}

async function scrapeLeboncoin(lastSearchTime = 0, dryRun = false, { realEstateType = 'all', mode = 'full', priceMin = null, priceMax = null, maxPagesLimit = null } = {}) {
  const isRecent = mode === 'recent';
  const effPriceMin = priceMin ?? (isRecent ? 300000 : 250000);
  const effPriceMax = priceMax ?? 600000;
  const effMaxPages = maxPagesLimit ?? (isRecent ? LEBONCOIN_RECENT_MAX_PAGES : LEBONCOIN_MAX_PAGES);
  const effMaxDetailOpens = isRecent ? LEBONCOIN_RECENT_MAX_DETAIL_OPENS : LEBONCOIN_MAX_DETAIL_OPENS;
  const skipSoldDetection = isRecent || effPriceMin > 250000 || effPriceMax < 600000 || effMaxPages < LEBONCOIN_MAX_PAGES;
  const searchUrl = buildLeboncoinSearchUrl(realEstateType, { priceMin: effPriceMin, priceMax: effPriceMax });
  console.log(`--- SCRAPING LEBONCOIN (type: ${realEstateType}, mode: ${mode}, prix: ${effPriceMin}-${effPriceMax} €, maxPages: ${effMaxPages}) ---`);
  const filteredCache = loadFilteredCache();
  const linkIndex = indexLeboncoinLinks(store.all());
  const recheckCutoff = Date.now() - FILTERED_RECHECK_DAYS * 86400000;
  let detailOpened = 0;
  let filteredFromCache = 0;
  let filteredFromSearch = 0;
  let ingestedFromSearch = 0;
  let blocked = false;
  let captchaDetected = false;
  let diagScreenshot = null;
  let partial = false;
  let consecutiveEmptyDetails = 0;

  let targets = await waitForPort(9222);
  // Seul un onglet de recherche ou d'accueil convient : une fiche ouverte à la main ne donne aucun résultat.
  let target = targets.find(t => t.type === 'page' && /leboncoin\.fr\/(my-searches|recherches?\b|$)/.test(t.url));
  let openedFreshTab = false;

  async function createFreshLeboncoinTab() {
    console.log('Opening a fresh Leboncoin tab...');
    const res = await fetch('http://127.0.0.1:9222/json/new?https://www.leboncoin.fr/', { method: 'PUT' });
    const fresh = await res.json();
    openedFreshTab = true;
    await sleep(8000);
    const refreshed = await waitForPort(9222);
    return refreshed.find(t => t.id === fresh.id)
      || refreshed.find(t => t.type === 'page' && t.url.includes('leboncoin.fr') && !t.url.includes('/ad/'))
      || fresh;
  }

  if (!target) {
    target = await createFreshLeboncoinTab();
  }

  console.log('Connecting to Leboncoin tab WebSocket...');
  let cdp;
  try {
    cdp = await openLeboncoinCdp(target);
  } catch (err) {
    if (openedFreshTab) throw err;
    console.warn(`[WARNING] Onglet Leboncoin existant injoignable (${err.message}). Ouverture d'un nouvel onglet propre...`);
    target = await createFreshLeboncoinTab();
    cdp = await openLeboncoinCdp(target);
  }

  const allAds = [];
  const seenUrls = new Set();

  try {
    const { sendCommand } = cdp;
    for (let pageNum = 1; pageNum <= effMaxPages; pageNum++) {
      if (pageNum > 1) {
        const pageDelay = randomDelay(LEBONCOIN_PAGE_DELAY_MIN_MS, LEBONCOIN_PAGE_DELAY_MAX_MS);
        console.log(`Pause ${(pageDelay / 1000).toFixed(1)}s avant la page ${pageNum}...`);
        await sleep(pageDelay);
      }

      let pageUrl = searchUrl;
      if (pageNum > 1) {
        pageUrl += (pageUrl.includes('?') ? '&' : '?') + `page=${pageNum}`;
      }

      console.log(`Navigating to Leboncoin search page ${pageNum}...`);
      await sendCommand('Page.navigate', { url: pageUrl });

      // Attente adaptative : laisse le temps à Next.js d'hydrater searchData (jusqu'à 18s en page 1, 14s ensuite).
      await sleep(5000);
      const maxPolls = pageNum === 1 ? 7 : 5;
      let ads = null;
      let maxPages = null;
      let totalAds = null;
      let diag = null;
      for (let attempt = 0; attempt <= maxPolls; attempt++) {
        const nextDataRes = await sendCommand('Runtime.evaluate', {
          expression: `(() => {
            const searchData = typeof window.__NEXT_DATA__ !== 'undefined'
              ? window.__NEXT_DATA__?.props?.pageProps?.searchData
              : null;
            if (searchData && Array.isArray(searchData.ads)) {
              return {
                ok: true,
                ads: searchData.ads,
                maxPages: typeof searchData.max_pages === 'number' ? searchData.max_pages : null,
                total: typeof searchData.total === 'number' ? searchData.total : null
              };
            }
            const hasNextData = typeof window.__NEXT_DATA__ !== 'undefined' && window.__NEXT_DATA__ !== null;
            const pagePropsKeys = hasNextData && window.__NEXT_DATA__?.props?.pageProps
              ? Object.keys(window.__NEXT_DATA__.props.pageProps).slice(0, 10)
              : [];
            const rawText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
            const iframeSrcs = Array.from(document.querySelectorAll('iframe'))
              .map(f => f.src || '')
              .filter(Boolean)
              .slice(0, 5);
            const hasCaptcha = iframeSrcs.some(s => /captcha|datadome/i.test(s))
              || /pas à un robot|vérification|captcha|datadome/i.test(rawText);
            return {
              ok: false,
              url: location.href,
              title: document.title,
              readyState: document.readyState,
              hasNextData,
              pagePropsKeys,
              bodyTextLen: rawText.length,
              iframeSrcs,
              hasCaptcha,
              snippet: rawText.slice(0, 160)
            };
          })()`,
          returnByValue: true
        });
        const val = nextDataRes?.result?.value;
        if (val && val.ok) {
          ads = val.ads;
          maxPages = val.maxPages;
          totalAds = val.total;
          break;
        }
        diag = val;
        if (attempt < maxPolls) await sleep(2000);
      }

      if (ads === null) {
        if (diag) {
          if (diag.hasCaptcha) captchaDetected = true;
          const keysLabel = diag.pagePropsKeys?.length ? diag.pagePropsKeys.join(',') : 'aucune';
          const framesLabel = diag.iframeSrcs?.length ? diag.iframeSrcs.join(',') : 'aucune';
          console.warn(
            `[DIAGNOSTIC] Page ${pageNum} sans searchData (url=${diag.url}, title="${diag.title}", readyState=${diag.readyState}, hasNextData=${diag.hasNextData}, hasCaptcha=${Boolean(diag.hasCaptcha)}, pagePropsKeys=${keysLabel}, iframes=${framesLabel}, bodyTextLen=${diag.bodyTextLen}, snippet="${(diag.snippet || '').replace(/"/g, "'")}")`
          );
          if (captchaDetected) {
            console.warn('[DIAGNOSTIC] Vérification humaine / CAPTCHA détectée sur Leboncoin : validation manuelle requise dans Chrome.');
          }
        }
        try {
          const shot = await sendCommand('Page.captureScreenshot', { format: 'jpeg', quality: 65 });
          if (shot?.data) {
            const diagDir = path.resolve(__dirname, '../../../../logs');
            fs.mkdirSync(diagDir, { recursive: true });
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const diagFile = path.join(diagDir, `leboncoin_diag_page${pageNum}_${stamp}.jpg`);
            fs.writeFileSync(diagFile, Buffer.from(shot.data, 'base64'));
            diagScreenshot = diagFile;
            console.warn(`[DIAGNOSTIC] Capture sauvegardée : ${diagFile}`);
          }
        } catch (shotErr) {
          console.warn(`[DIAGNOSTIC] Impossible de sauvegarder la capture : ${shotErr.message}`);
        }
        blocked = true;
        if (pageNum > 1) partial = true;
        console.warn(`[CIRCUIT BREAKER] Page ${pageNum} sans searchData : arrêt immédiat de la pagination et des ouvertures de fiches.`);
        break;
      }

      if (ads.length === 0) {
        console.log(`No ads found on page ${pageNum}. Stopping.`);
        break;
      }

      console.log(`Page ${pageNum}: Found ${ads.length} ads in Next.js state${totalAds != null ? ` (total annoncé : ${totalAds})` : ''}.`);
      let newOrChangedOnPage = 0;
      for (const ad of ads) {
        if (!ad.url) continue;
        let adUrl = ad.url;
        if (!adUrl.startsWith('http')) {
          adUrl = 'https://www.leboncoin.fr' + adUrl;
        }
        if (seenUrls.has(adUrl)) continue;
        seenUrls.add(adUrl);
        allAds.push({ ad, url: adUrl });

        if (isRecent) {
          const adId = ad.list_id || 'unknown';
          const listingId = `leboncoin_${adId}`;
          const adPrice = (ad.price && ad.price.length > 0) ? ad.price[0] : null;
          const priceKey = adPrice ? adPrice.toString() : 'sur_demande';
          const known = linkIndex.get(String(adId)) || store.get(listingId);
          const isLinkedAd = known && leboncoinAdIdOf(known.url) !== String(adId);
          const snippet = filteredSnippetKey(ad.subject, ad.body);
          const cached = known ? null : filteredCache[listingId];
          const isKnownSamePrice = known && (known.review_status === 'rejected' || isLinkedAd || known.price === (adPrice !== null ? Number(adPrice) : null));
          const isCachedSame = cached && cached.price === priceKey
            && (cached.snippet ? cached.snippet === snippet : cached.index_date === (ad.index_date || null))
            && Date.parse(cached.checked_at) >= recheckCutoff;
          if (!isKnownSamePrice && !isCachedSame) newOrChangedOnPage++;
        }
      }

      if ((maxPages && pageNum >= maxPages) || ads.length < LEBONCOIN_PAGE_SIZE) {
        console.log(`Dernière page atteinte (page ${pageNum}, ${ads.length} annonces).`);
        break;
      }
      if (isRecent && newOrChangedOnPage === 0) {
        console.log(`Mode léger : aucune annonce nouvelle ou modifiée sur la page ${pageNum}, arrêt de la pagination.`);
        break;
      }
    }
  } finally {
    try { cdp.ws.close(); } catch {}
    if (openedFreshTab && target?.id) {
      if (blocked && LEBONCOIN_KEEP_TAB_ON_BLOCK) {
        console.warn('[DIAGNOSTIC] Onglet Leboncoin laissé ouvert dans Chrome pour permettre une vérification manuelle.');
      } else {
        await fetch(`http://127.0.0.1:9222/json/close/${target.id}`).catch(() => {});
      }
    }
  }

  console.log(`Extracted a total of ${allAds.length} unique ads from search results.`);
  
  const results = [];
  const runPrices = new Map(allAds.map(({ ad }) => [String(ad.list_id), ad.price?.length > 0 ? Number(ad.price[0]) : null]));
  const completeRun = !blocked && !skipSoldDetection;
  
  for (const item of allAds) {
    const url = item.url;
    const ad = item.ad;
    const adId = ad.list_id || 'unknown';
    
    const adPrice = (ad.price && ad.price.length > 0) ? ad.price[0] : null;
    const priceKey = adPrice ? adPrice.toString() : 'sur_demande';
    
    const sourceKey = 'leboncoin';
    const listingId = `${sourceKey}_${adId}`;
    const known = linkIndex.get(String(adId)) || store.get(listingId);
    if (known && known.review_status === 'rejected') {
      console.log(`[SKIPPED - TRASHED] ${listingId} is in corbeille`);
      await touchRejected(known);
      continue;
    }

    if (isOutOfBudget(adPrice, url)) {
      logFiltered('Leboncoin', url, ad.subject, adPrice, `prix ${adPrice} € hors 300-600 k€`);
      continue;
    }

    const realEstateTypeAttr = ad.attributes && ad.attributes.find(a => a.key === 'real_estate_type');
    const realEstateTypeLabel = (realEstateTypeAttr?.value_label || '').toLowerCase();
    const isMaisonFromSearch = realEstateTypeAttr?.value === '1'
      || realEstateTypeLabel.includes('maison')
      || url.includes('maison')
      || (ad.subject || '').toLowerCase().includes('maison');
    const searchType = isMaisonFromSearch ? 'Maison' : (known?.type || 'Appartement');
    const city = ad.location?.city_label || ad.location?.city || 'Brest';
    const pubDateStr = formatLeboncoinDate(ad.first_publication_date || ad.index_date || ad.published_date);
    const surfaceAttr = ad.attributes && ad.attributes.find(a => a.key === 'square');
    const surfaceStr = surfaceAttr ? surfaceAttr.value_label : '';
    const piecesAttr = ad.attributes && ad.attributes.find(a => a.key === 'rooms');
    const pieces = piecesAttr ? piecesAttr.value_label : '';
    const floorAttr = ad.attributes && ad.attributes.find(a => a.key === 'floor_number');
    const floor = floorAttr ? floorAttr.value_label : '';
    const bedroomsAttr = ad.attributes && ad.attributes.find(a => a.key === 'bedrooms');
    const bedrooms = bedroomsAttr ? `Chambres: ${bedroomsAttr.value_label}` : '';
    const searchBody = typeof ad.body === 'string' ? ad.body.trim() : '';

    const priceMatches = !!known && known.price === (adPrice !== null ? Number(adPrice) : null);

    // Autre annonce Leboncoin d'un bien déjà suivi : rien à relire, on note seulement qu'il est en ligne.
    if (known && leboncoinAdIdOf(known.url) !== String(adId)) {
      const linkedPrice = linkedAdPrice(known, runPrices, completeRun);
      console.log(`[SKIPPED DETAIL - LINKED] ${ad.subject} (${priceKey} €) | Autre lien de ${known.id}, prix retenu : ${linkedPrice ?? 'sur demande'}.`);
      results.push({
        source: 'Leboncoin',
        url,
        photos: photosFromLeboncoinAd(ad),
        title: ad.subject,
        price: formatPrice(linkedPrice),
        location: city,
        description: known.description || searchBody,
        type: known.type || searchType,
        publicationDate: null,
        specs: {
          surface: known.surface ? `${known.surface} m²` : surfaceStr,
          pieces: known.pieces ? String(known.pieces) : pieces,
          floor,
          prestations: bedrooms
        }
      });
      continue;
    }

    // Annonce déjà suivie au même prix : inutile d'ouvrir la fiche, même si l'agence a remonté l'annonce (index_date).
    if (known && priceMatches) {
      console.log(`[SKIPPED DETAIL - UNCHANGED] ${ad.subject} (${priceKey} €) | Last seen updated on save.`);
      const bestDesc = (searchBody && searchBody.length > (known.description || '').trim().length)
        ? searchBody
        : (known.description || '');
      results.push({
        source: 'Leboncoin',
        url,
        photos: photosFromLeboncoinAd(ad),
        title: ad.subject,
        price: formatPrice(adPrice),
        location: city,
        description: bestDesc,
        type: searchType,
        publicationDate: pubDateStr,
        specs: {
          surface: surfaceStr,
          pieces,
          floor,
          prestations: bedrooms
        }
      });
      continue;
    }

    // Déjà écartée précédemment, et inchangée depuis (même prix et même titre/extrait, insensible aux simples remontées index_date).
    const snippetKey = filteredSnippetKey(ad.subject, searchBody);
    const cachedFilter = known ? null : filteredCache[listingId];
    const cacheMatches = cachedFilter && cachedFilter.price === priceKey
      && (cachedFilter.snippet ? cachedFilter.snippet === snippetKey : cachedFilter.index_date === (ad.index_date || null))
      && Date.parse(cachedFilter.checked_at) >= recheckCutoff;
    if (cacheMatches) {
      filteredFromCache++;
      logFiltered('Leboncoin', url, ad.subject, adPrice, `${cachedFilter.reason} (mémorisé)`);
      continue;
    }
    const rememberFilter = (reason) => {
      filteredCache[listingId] = { index_date: ad.index_date || null, price: priceKey, snippet: snippetKey, reason, checked_at: new Date().toISOString() };
    };

    // Pré-filtrage directement depuis searchData (0 onglet ouvert) :
    // 1. Surface hors 85-150 m² si connue dans les attributs
    const searchSurfaceNum = extractSurface(ad.subject || '', searchBody, surfaceStr);
    if (searchSurfaceNum !== null && (searchSurfaceNum < 85 || searchSurfaceNum > 150)) {
      const reason = `surface ${searchSurfaceNum} m² hors 85-150 m²`;
      filteredFromSearch++;
      logFiltered('Leboncoin', url, ad.subject, adPrice, `${reason} (liste)`);
      rememberFilter(reason);
      continue;
    }

    // 2. Exclusions géographiques ou absence de quartier si la description est complète dans searchData
    const bodyTruncated = isBodyTruncated(searchBody);
    const searchExcluded = isExcluded(ad.subject || '', searchBody, city);
    if (searchExcluded && (!bodyTruncated || searchExcluded !== 'aucun quartier reconnu')) {
      filteredFromSearch++;
      logFiltered('Leboncoin', url, ad.subject, adPrice, `${searchExcluded} (liste)`);
      rememberFilter(searchExcluded);
      continue;
    }

    // Si la description complète est déjà dans searchData, on ingère directement sans ouvrir de fiche
    // (sauf si LEBONCOIN_SCREENSHOTS=1 est explicitement activé pour capturer les forts scores en mode complet).
    if (!bodyTruncated) {
      const quickScore = quickScoreProperty(ad.subject || '', searchBody, city, searchType);
      const wantsScreenshot = LEBONCOIN_SCREENSHOTS_ENABLED && !isRecent && quickScore >= 5.0 && !(known && priceMatches);
      if (!wantsScreenshot || blocked || detailOpened >= effMaxDetailOpens) {
        if (searchSurfaceNum === null) {
          const reason = 'surface inconnue hors 85-150 m²';
          filteredFromSearch++;
          logFiltered('Leboncoin', url, ad.subject, adPrice, `${reason} (liste)`);
          rememberFilter(reason);
          continue;
        }
        ingestedFromSearch++;
        results.push({
          source: 'Leboncoin',
          url,
          photos: photosFromLeboncoinAd(ad),
          title: (ad.subject || '').trim(),
          price: formatPrice(adPrice),
          location: city,
          description: searchBody,
          type: searchType,
          publicationDate: pubDateStr,
          specs: {
            surface: searchSurfaceNum + ' m²',
            pieces,
            floor,
            prestations: bedrooms
          },
          quickScore
        });
        continue;
      }
    } else if (blocked || detailOpened >= effMaxDetailOpens) {
      console.warn(`[SKIPPED - ${blocked ? 'CIRCUIT BREAKER' : 'QUOTA FICHES'}] Ouverture reportée pour ${url}`);
      continue;
    }

    try {
      const delayBeforeOpen = randomDelay(LEBONCOIN_DETAIL_DELAY_MIN_MS, LEBONCOIN_DETAIL_DELAY_MAX_MS);
      console.log(`Pause ${(delayBeforeOpen / 1000).toFixed(1)}s avant ouverture de la fiche...`);
      await sleep(delayBeforeOpen);
      
      console.log(`Opening Leboncoin ad: ${url}`);
      const openRes = await fetch('http://127.0.0.1:9222/json/new?' + encodeURIComponent(url), { method: 'PUT' });
      const tab = await openRes.json();
      detailOpened++;

      try {
        const adData = await evaluateInTab(tab.webSocketDebuggerUrl, `(() => {
          try {
            const buttons = Array.from(document.querySelectorAll('button, span, p'));
            const voirPlus = buttons.find(el => el.textContent.trim().toLowerCase().includes('voir plus'));
            if (voirPlus) {
              voirPlus.click();
            }
          } catch(e) {}

          let nextDesc = '';
          let nextSubject = '';
          try {
            if (typeof window.__NEXT_DATA__ !== 'undefined') {
              const adObj = window.__NEXT_DATA__?.props?.pageProps?.ad || window.__NEXT_DATA__?.props?.pageProps?.listingData;
              if (adObj) {
                nextDesc = adObj.body || adObj.description || '';
                nextSubject = adObj.subject || '';
              }
            }
          } catch(e) {}

          const h1 = (document.querySelector('h1') ? document.querySelector('h1').innerText : '') || nextSubject;
          const text = document.body ? document.body.innerText : '';
          return { h1, text, nextDesc };
        })()`, {
          waitForExpr: "Boolean(document.querySelector('h1') || window.__NEXT_DATA__?.props?.pageProps?.ad || window.__NEXT_DATA__?.props?.pageProps?.listingData)",
          maxWaitMs: 15000
        });
        
        if (!adData) {
          throw new Error('Failed to evaluate ad data (empty response)');
        }
        
        const rawH1 = (adData.h1 || '').trim();
        const title = rawH1 || (ad.subject || '').trim();
        const text = adData.text || '';
        
        const parsedPrice = adPrice ? adPrice : parsePrice(text.match(/([\d\s\u202f]+)€/)?.[1] || 'Non renseigné');
        const location = city;
        
        let description = (adData.nextDesc || '').trim();
        if (!description) {
          const descStartIndex = text.indexOf('\nDescription\n');
          if (descStartIndex !== -1) {
            let descText = text.substring(descStartIndex + 13);
            const endKeywords = ['\nCoût du projet\n', '\nEn savoir plus\n', '\nVendu par\n', '\nSignaler l’annonce\n', '\nPartager\n'];
            let descEndIndex = descText.length;
            for (const keyword of endKeywords) {
              const idx = descText.indexOf(keyword);
              if (idx !== -1 && idx < descEndIndex) {
                descEndIndex = idx;
              }
            }
            description = descText.substring(0, descEndIndex).trim();
          }
        }
        if (!description && searchBody) {
          description = searchBody;
        }

        const detailEmpty = !rawH1 && !description;
        if (detailEmpty) {
          consecutiveEmptyDetails++;
          if (consecutiveEmptyDetails >= LEBONCOIN_MAX_CONSECUTIVE_EMPTY) {
            blocked = true;
            console.warn(`[CIRCUIT BREAKER] ${consecutiveEmptyDetails} fiches détail vides consécutives : arrêt des ouvertures Leboncoin.`);
          }
          if (known) {
            description = known.description || '';
            console.warn(`[WARNING] Fiche détail Leboncoin vide pour ${url} : conservation des données existantes (${known.id}).`);
          } else {
            console.warn(`[SKIPPED - DETAIL VIDE] Fiche détail Leboncoin non chargée/bloquée pour ${url} (non mise en cache).`);
            continue;
          }
        } else {
          consecutiveEmptyDetails = 0;
        }
        
        // Strict exclusions
        const excluded = isExcluded(title, description, location);
        if (excluded) {
          logFiltered('Leboncoin', url, title, parsedPrice, excluded);
          rememberFilter(excluded);
          continue;
        }
        
        // 2. Surface filter: [85, 150] m²
        const surfaceNum = extractSurface(title, description, surfaceStr);
        if (surfaceNum === null || surfaceNum < 85 || surfaceNum > 150) {
          const reason = `surface ${surfaceNum === null ? 'inconnue' : surfaceNum + ' m²'} hors 85-150 m²`;
          logFiltered('Leboncoin', url, title, parsedPrice, reason);
          rememberFilter(reason);
          continue;
        }
        
        // 3. Price filter: [300k, 600k] or Prix sur demande
        if (isOutOfBudget(parsedPrice, url)) {
          logFiltered('Leboncoin', url, title, parsedPrice, `prix ${parsedPrice} € hors 300-600 k€`);
          continue;
        }
        
        const isMaison = isMaisonFromSearch
          || title.toLowerCase().includes('maison')
          || text.toLowerCase().includes('type de bien\n\nmaison');
        const type = (detailEmpty && known?.type) ? known.type : (isMaison ? 'Maison' : 'Appartement');
        
        // Quick score evaluation solely to decide on screenshot
        const score = quickScoreProperty(title, description, location, type);
        let screenshotBuffer = null;
        let needsScreenshot = score >= 5.0;
        if (needsScreenshot && known && priceMatches) {
          needsScreenshot = false;
        }
        
        if (needsScreenshot) {
          console.log(`High score (${score}/10) and new price/listing. Capturing screenshot...`);
          screenshotBuffer = await captureScreenshotInTab(tab.webSocketDebuggerUrl);
        }
        
        results.push({
          source: 'Leboncoin',
          url,
          photos: photosFromLeboncoinAd(ad),
          title,
          price: formatPrice(parsedPrice),
          location,
          description,
          type,
          publicationDate: pubDateStr,
          specs: {
            surface: surfaceNum + ' m²',
            pieces,
            floor,
            prestations: bedrooms
          },
          screenshotBuffer,
          quickScore: score
        });
      } catch (e) {
        console.error(`Error evaluating detail for ${url}:`, e.message);
      } finally {
        await fetch(`http://127.0.0.1:9222/json/close/${tab.id}`).catch(() => {});
      }
    } catch (e) {
      console.error(`Error opening tab for ${url}:`, e.message);
    }
  }

  saveFilteredCache(filteredCache, dryRun);
  console.log(`Leboncoin : ${detailOpened} fiche(s) ouverte(s), ${ingestedFromSearch} lue(s) depuis la liste, ${filteredFromSearch} filtrée(s) depuis la liste, ${filteredFromCache} écartée(s) d'après le cache.`);
  return { results, rawCount: allAds.length, blocked, captchaDetected, diagScreenshot, partial, skipSoldDetection };
}

async function scrapeLuxior() {
  console.log('--- SCRAPING LUXIOR ---');
  const searchUrl = 'https://luxior-immobilier.com/categorie_immo/vente/?filtrer_type=appartement%2Cmaison&filtrer_surface_min=85&filtrer_surface_max=150&filtrer_budget_min=300000&filtrer_budget_max=630040&filtrer_lat=48.406435&filtrer_lng=-4.497736&filtrer_localisation=Brest&filtrer_cp=29200&luxior_orderby=date_desc';
  
  let targets = await waitForPort(9222);
  let target = targets.find(t => t.type === 'page' && t.url.includes('luxior-immobilier.com'));
  
  let tab;
  if (target) {
    console.log('Connecting to existing Luxior tab...');
    tab = target;
  } else {
    console.log('Opening Luxior search in a new tab...');
    const res = await fetch('http://127.0.0.1:9222/json/new?' + encodeURIComponent(searchUrl), { method: 'PUT' });
    tab = await res.json();
    console.log('Waiting 6 seconds for Luxior to load...');
    await sleep(6000);
  }
  
  // Extract all detail links in Chrome tab
  const pageData = await evaluateInTab(tab.webSocketDebuggerUrl, `(() => {
    // Get all links matching /bien/[slug] (strip #anchors like #cmplz-*)
    const links = Array.from(document.querySelectorAll('a'))
      .map(a => (a.href || '').split('#')[0])
      .filter(href => href && href.includes('/bien/') && !href.includes('wp-content'));
    return [...new Set(links)];
  })()`);
  
  if (!target) {
    await fetch(`http://127.0.0.1:9222/json/close/${tab.id}`);
  }
  
  console.log(`Found ${pageData.length} property links on Luxior search page.`);
  const results = [];
  
  for (const url of pageData) {
    try {
      await sleep(500); // Polite delay
      console.log(`Fetching Luxior property: ${url}`);
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' }
      });
      if (res.status !== 200) {
        console.error(`Error fetching Luxior property ${url}: Status ${res.status}`);
        continue;
      }
      const html = await res.text();
      
      const titleMatch = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || html.match(/<title>([^<]+)<\/title>/i);
      const title = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, '').trim() : '';
      
      // Extract specs loose
      const extractSpec = (labelPattern) => {
        const regex = new RegExp(`<p>\\s*${labelPattern}\\s*<\\/p>\\s*<\\/div>\\s*<div[^>]*>\\s*<(?:span|p)[^>]*>\\s*([\\s\\S]*?)\\s*<\\/(?:span|p)>`, 'i');
        const match = html.match(regex);
        return match ? match[1].replace(/<[^>]+>/g, '').trim() : null;
      };
      
      const location = extractSpec("Ville\\s*:") || 'Brest';
      const type = extractSpec("Type de bien\\s*:") || 'Appartement';
      const rawPrice = extractSpec("Prix HAI\\s*:") || 'Prix sur demande';
      const parsedPrice = parsePrice(rawPrice);
      
      const surfaceStr = extractSpec("Surface[\\s\\u00a0\\u202f]*:") || '';
      const surfaceNum = extractSurface(title, '', surfaceStr);
      
      const floor = extractSpec("Etage du bien\\s*:") || '';
      const pieces = extractSpec("Nbr de pièces\\s*:") || '';
      const chambres = extractSpec("Nbr de chambres\\s*:") || '';
      const garage = extractSpec("Garage\\s*:") || '';
      const cave = extractSpec("Cave\\s*:") || '';
      
      // Find description: longest text-editor
      const descRegex = /class="[^"]*elementor-widget-text-editor[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
      let dMatch;
      const descTexts = [];
      while ((dMatch = descRegex.exec(html)) !== null) {
        const cleanDesc = dMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        descTexts.push(cleanDesc);
      }
      const sortedDescs = descTexts.sort((a, b) => b.length - a.length);
      const description = sortedDescs[0] || '';
      
      // Strict filters and Exclusions
      const excluded = isExcluded(title, description, location);
      if (excluded) {
        logFiltered('Luxior', url, title, parsedPrice, excluded);
        continue;
      }
      
      if (surfaceNum === null || surfaceNum < 85 || surfaceNum > 150) {
        logFiltered('Luxior', url, title, parsedPrice, `surface ${surfaceNum === null ? 'inconnue' : surfaceNum + ' m²'} hors 85-150 m²`);
        continue;
      }
      
      if (isOutOfBudget(parsedPrice, url)) {
        logFiltered('Luxior', url, title, parsedPrice, `prix ${parsedPrice} € hors 300-600 k€`);
        continue;
      }
      
      results.push({
        source: 'Luxior',
        url,
        photos: extractPhotosFromHtml(html),
        title,
        price: formatPrice(parsedPrice),
        location,
        description,
        type,
        specs: {
          surface: surfaceNum + ' m²',
          pieces,
          floor,
          prestations: `Chambres: ${chambres}, Garage: ${garage}, Cave: ${cave}`
        }
      });
    } catch (err) {
      console.error(`Error scraping Luxior property ${url}:`, err.message);
    }
  }
  
  return results;
}

async function scrapeBarraine() {
  console.log('--- SCRAPING BARRAINE IMMO ---');
  const searchUrl = 'https://www.barraine-immo.com/achat/?action=load_search_results&categorie%5B%5D=21&categorie%5B%5D=25&max_surface=150&min_surface=85&nb_pieces_min=4&o=date-desc&post_types=achat&prix_max=600000&prix_min=300000&submitted=1&wia_7_insee=29019';
  
  let html;
  try {
    const res = await fetch(searchUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' } });
    html = await res.text();
  } catch (e) {
    console.error('Error fetching Barraine search page:', e.message);
    return [];
  }
  
  // Extract all annonce-XXXXXXXX links
  const links = new Set();
  const regex = /href="(https:\/\/www\.barraine-immo\.com\/achat\/annonce-\d+\/)"/g;
  let m;
  while ((m = regex.exec(html)) !== null) {
    links.add(m[1]);
  }
  
  console.log(`Found ${links.size} property links on Barraine search page.`);
  const results = [];
  
  for (const url of links) {
    try {
      await sleep(500);
      console.log(`Fetching Barraine property: ${url}`);
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' } });
      if (res.status !== 200) {
        console.error(`Error fetching Barraine property ${url}: Status ${res.status}`);
        continue;
      }
      const detailHtml = await res.text();
      
      // --- Title ---
      const titleMatch = detailHtml.match(/<p id="infos-top__title">([\s\S]*?)<\/p>/i);
      const title = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim() : '';
      
      // --- Type ---
      const typeMatch = detailHtml.match(/<span class="categorie_bien">([^<]+)<\/span>/i);
      const type = typeMatch ? (typeMatch[1].toLowerCase().includes('maison') ? 'Maison' : 'Appartement') : 'Appartement';
      
      // --- Price ---
      const priceMeta = detailHtml.match(/<meta itemprop="price" content="(\d+)"/i);
      const rawPrice = priceMeta ? parseInt(priceMeta[1], 10) : null;
      const parsedPrice = rawPrice || parsePrice(detailHtml.match(/<span class="prix">([^<]+)<\/span>/i)?.[1] || 'Prix sur demande');
      
      // --- Location ---
      const villeMatch = detailHtml.match(/<p id="infos-top__ville">[^<]*<i[^>]*><\/i>\s*([^<]+)<small>([^<]*)<\/small>/i);
      const ville = villeMatch ? villeMatch[1].trim().replace(/[-\s]+$/, '').trim() : 'Brest';
      const quartier = villeMatch ? villeMatch[2].trim() : '';
      const location = quartier ? `${ville} - ${quartier}` : ville;
      
      // --- Surface ---
      const surfaceMatch = detailHtml.match(/<span class="surface">[^<]*<b>([\d.,]+)[^<]*m²/i)
        || detailHtml.match(/Surface\s*<b>([\d.,]+)[^<]*m²/i);
      const surfaceNum = surfaceMatch ? parseFloat(surfaceMatch[1].replace(',', '.')) : null;
      
      // --- Pièces ---
      const piecesMatch = detailHtml.match(/Pièces\s*<b>(\d+)<\/b>/i);
      const pieces = piecesMatch ? piecesMatch[1] : '';
      
      // --- Chambres ---
      const chambresMatch = detailHtml.match(/<span class="nb_chambre">[^<]*Chambres\s*<b>(\d+)<\/b>/i)
        || detailHtml.match(/Chambres\s*<b>(\d+)<\/b>/i);
      const chambres = chambresMatch ? chambresMatch[1] : '';
      
      // --- Floor (étage) ---
      const floorMatch = detailHtml.match(/[ÉE]tage[^<]*<b>([^<]+)<\/b>/i);
      const floor = floorMatch ? floorMatch[1].trim() : '';
      
      // --- Description (longest <p> block inside contenu, content-description or main content) ---
      const descContainerMatch = detailHtml.match(/<div[^>]*id="contenu"[^>]*>([\s\S]*?)<\/div>\s*(?=<div[^>]*id="les_caracteristiques"|<div[^>]*class="[^"]*section--annonce|<div[^>]*id="sidebar")/i)
        || detailHtml.match(/<div[^>]*id="contenu"[^>]*>([\s\S]*?)<\/div>/i)
        || detailHtml.match(/<div[^>]*id="content-description"[^>]*>([\s\S]*?)<\/div>/i)
        || detailHtml.match(/<div[^>]*class="[^"]*description[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
      let description = '';
      if (descContainerMatch) {
        let rawDescContainer = descContainerMatch[1].replace(/<meta[^>]*>/gi, '');
        description = decodeHtmlEntities(rawDescContainer.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
        description = description.replace(/^Description\s+/i, '');
      } else {
        // Fallback: og:description meta
        const ogDesc = detailHtml.match(/<meta property="og:description" content="([^"]+)"/i);
        description = ogDesc ? decodeHtmlEntities(ogDesc[1]) : '';
      }
      
      // --- Exclusions ---
      const excluded = isExcluded(title, description, location);
      if (excluded) {
        logFiltered('Barraine', url, title, parsedPrice, excluded);
        continue;
      }
      
      // --- Surface filter ---
      if (surfaceNum === null || surfaceNum < 85 || surfaceNum > 150) {
        logFiltered('Barraine', url, title, parsedPrice, `surface ${surfaceNum === null ? 'inconnue' : surfaceNum + ' m²'} hors 85-150 m²`);
        continue;
      }
      
      // --- Price filter ---
      if (isOutOfBudget(parsedPrice, url)) {
        logFiltered('Barraine', url, title, parsedPrice, `prix ${parsedPrice} € hors 300-600 k€`);
        continue;
      }
      
      const priceStr = formatPrice(parsedPrice);
      
      results.push({
        source: 'Barraine',
        url,
        photos: extractPhotosFromHtml(detailHtml),
        title,
        price: priceStr,
        location,
        description,
        type,
        specs: {
          surface: surfaceNum + ' m²',
          pieces,
          floor,
          prestations: chambres ? `Chambres: ${chambres}` : ''
        }
      });
    } catch (err) {
      console.error(`Error scraping Barraine property ${url}:`, err.message);
    }
  }
  
  return results;
}

const AGENCY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function extractJsonLdObjects(html) {
  const out = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (Array.isArray(parsed)) out.push(...parsed);
      else if (parsed && Array.isArray(parsed['@graph'])) out.push(...parsed['@graph']);
      else if (parsed) out.push(parsed);
    } catch {}
  }
  return out;
}

function htmlToLines(html) {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li|h[1-6]|section|article|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .split(/\r?\n/)
    .map(l => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

async function scrapeLaforet() {
  console.log('--- SCRAPING LAFORÊT BREST ---');
  const candidates = [];
  const seenArticleIds = new Set();
  const seenUrls = new Set();

  for (let page = 1; page <= 8; page++) {
    try {
      const pageUrl = page === 1
        ? 'https://www.laforet.com/agence-immobiliere/brest/acheter'
        : `https://www.laforet.com/agence-immobiliere/brest/acheter?page=${page}`;
      console.log(`Fetching Laforêt Brest page ${page}...`);
      const res = await fetch(pageUrl, { headers: { 'User-Agent': AGENCY_UA }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      if (!res.ok) {
        console.error(`Error fetching Laforêt page ${page}: Status ${res.status}`);
        break;
      }
      const html = await res.text();
      const articles = [...html.matchAll(/<article[^>]*data-counter-id-value="(\d+)"[^>]*>([\s\S]*?)<\/article>/gi)];
      if (articles.length === 0) break;

      let newOnPage = 0;
      for (const [, artId, cardHtml] of articles) {
        if (!seenArticleIds.has(artId)) {
          seenArticleIds.add(artId);
          newOnPage++;
        }
        const href = cardHtml.match(/href="(https:\/\/www\.laforet\.com\/agence-immobiliere\/[^/]+\/acheter\/brest\/(?:appartement|maison)-[^"]+)"/i)?.[1];
        if (!href || seenUrls.has(href)) continue;
        seenUrls.add(href);

        const cardPriceMatch = cardHtml.match(/(\d{2,3}[\s\u00a0\u202f]\d{3})\s*(?:€|&euro;)/);
        const cardSurfMatch = cardHtml.match(/(\d+(?:[.,]\d+)?)\s*m²/i);
        const cardPrice = cardPriceMatch ? parseInt(cardPriceMatch[1].replace(/\D/g, ''), 10) : null;
        const cardSurf = cardSurfMatch ? parseFloat(cardSurfMatch[1].replace(',', '.')) : null;
        if (cardSurf !== null && (cardSurf < 85 || cardSurf > 150)) continue;
        if (cardPrice !== null && (cardPrice < 250000 || cardPrice > 600000)) continue;
        candidates.push({ url: href, cardPrice, cardSurf });
      }
      if (newOnPage === 0) break;
      await sleep(300);
    } catch (e) {
      console.error(`Error fetching Laforêt page ${page}:`, e.message);
      break;
    }
  }

  console.log(`Found ${candidates.length} Brest candidate(s) in range on Laforêt.`);
  const results = [];

  for (const item of candidates) {
    try {
      await sleep(500);
      console.log(`Fetching Laforêt property: ${item.url}`);
      const res = await fetch(item.url, { headers: { 'User-Agent': AGENCY_UA }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      if (!res.ok) continue;
      const html = await res.text();

      const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
      const titleTagMatch = html.match(/<title>([^<]+)<\/title>/i);
      const title = decodeHtmlEntities((h1Match ? h1Match[1].replace(/<[^>]+>/g, ' ') : (titleTagMatch?.[1] || '')).replace(/\s+/g, ' ').trim());

      const titlePrice = titleTagMatch?.[1]?.match(/(\d{2,3}[\s\u00a0\u202f]\d{3})\s*€/)?.[1];
      const htmlPrice = html.match(/(\d{2,3}[\s\u00a0\u202f]\d{3})\s*(?:€|&euro;)/)?.[1];
      const parsedPrice = parsePrice(titlePrice || htmlPrice || (item.cardPrice ? String(item.cardPrice) : 'Prix sur demande'));

      const lines = htmlToLines(html);
      const descIdx = lines.findIndex(l => /^description$/i.test(l));
      let description = '';
      if (descIdx !== -1) {
        const stopRe = /^(?:référence annonce|honoraires à la charge|montant moyen des charges|pas de procédure|show#toggle|les informations sur les risques|caractéristiques|bilan énergétique|diagnostics)/i;
        const collected = [];
        for (let i = descIdx + 1; i < Math.min(lines.length, descIdx + 35); i++) {
          if (stopRe.test(lines[i])) break;
          collected.push(lines[i]);
        }
        description = collected.join('\n').trim();
      }
      if (!description) {
        const metaDesc = html.match(/<meta[^>]*name="description"[^>]*content="([^"]+)"/i)?.[1];
        description = metaDesc ? decodeHtmlEntities(metaDesc) : '';
      }

      const excluded = isExcluded(title, description, 'Brest');
      if (excluded) {
        logFiltered('Laforêt', item.url, title, parsedPrice, excluded);
        continue;
      }

      const surfaceNum = extractSurface(title, description, item.cardSurf ? `${item.cardSurf} m²` : '');
      if (surfaceNum === null || surfaceNum < 85 || surfaceNum > 150) {
        logFiltered('Laforêt', item.url, title, parsedPrice, `surface ${surfaceNum === null ? 'inconnue' : surfaceNum + ' m²'} hors 85-150 m²`);
        continue;
      }

      if (isOutOfBudget(parsedPrice, item.url)) {
        logFiltered('Laforêt', item.url, title, parsedPrice, `prix ${parsedPrice} € hors 300-600 k€`);
        continue;
      }

      const isMaison = item.url.includes('/maison-') || title.toLowerCase().includes('maison');
      const pieces = (titleTagMatch?.[1] || description).match(/\b(\d+)\s*pi[eè]ce/i)?.[1] || '';
      const chambres = description.match(/\b(\d+)\s*chambre/i)?.[1] || '';
      const floor = description.match(/\b(\d+)(?:er|e|[eè]me)\s*[eé]tage/i)?.[1] || '';

      let photos = extractPhotosFromHtml(html);
      if (photos.length === 0) {
        photos = [...new Set([...html.matchAll(/https:\/\/laforetbusiness\.laforet-intranet\.com\/[^\s"'<>]+\.(?:jpe?g|webp)/gi)].map(m => m[0]))].slice(0, 12);
      }

      results.push({
        source: 'Laforêt',
        url: item.url,
        photos,
        title,
        price: formatPrice(parsedPrice),
        location: 'Brest',
        description,
        type: isMaison ? 'Maison' : 'Appartement',
        specs: {
          surface: surfaceNum + ' m²',
          pieces,
          floor,
          prestations: chambres ? `Chambres: ${chambres}` : ''
        }
      });
    } catch (err) {
      console.error(`Error scraping Laforêt property ${item.url}:`, err.message);
    }
  }

  return results;
}

async function scrapeCentury21() {
  console.log('--- SCRAPING CENTURY 21 BREST ---');
  const candidates = [];
  const seenUids = new Set();

  for (let page = 1; page <= 8; page++) {
    try {
      const pageUrl = page === 1
        ? 'https://www.century21.fr/annonces/f/achat-maison-appartement/v-brest/'
        : `https://www.century21.fr/annonces/f/achat-maison-appartement/v-brest/page-${page}/`;
      console.log(`Fetching Century 21 Brest page ${page}...`);
      const res = await fetch(pageUrl, { headers: { 'User-Agent': AGENCY_UA }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      if (!res.ok) {
        if (page > 1 && res.status === 404) break;
        console.error(`Error fetching Century 21 page ${page}: Status ${res.status}`);
        break;
      }
      const html = await res.text();
      const chunks = html.split(/data-uid="/).slice(1);
      if (chunks.length === 0) break;

      let newOnPage = 0;
      for (const chunk of chunks) {
        const uid = chunk.slice(0, chunk.indexOf('"'));
        if (!/^\d+$/.test(uid) || seenUids.has(uid)) continue;
        seenUids.add(uid);
        newOnPage++;

        const cardText = decodeHtmlEntities(chunk.slice(0, 5000).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));
        const cardSurfMatch = cardText.match(/(\d+(?:[.,]\d+)?)\s*m\s*2\b/i) || cardText.match(/(\d+(?:[.,]\d+)?)\s*m²/i);
        const cardPriceMatch = cardText.match(/(\d{1,3}(?:[\s\u00a0\u202f]\d{3})+)\s*€/);
        const cardSurf = cardSurfMatch ? parseFloat(cardSurfMatch[1].replace(',', '.')) : null;
        const cardPrice = cardPriceMatch ? parseInt(cardPriceMatch[1].replace(/\D/g, ''), 10) : null;
        if (cardSurf !== null && (cardSurf < 85 || cardSurf > 150)) continue;
        if (cardPrice !== null && (cardPrice < 250000 || cardPrice > 600000)) continue;

        candidates.push({
          url: `https://www.century21.fr/trouver_logement/detail/${uid}/`,
          cardPrice,
          cardSurf
        });
      }
      if (newOnPage === 0) break;
      await sleep(300);
    } catch (e) {
      console.error(`Error fetching Century 21 page ${page}:`, e.message);
      break;
    }
  }

  console.log(`Found ${candidates.length} Brest candidate(s) in range on Century 21.`);
  const results = [];

  for (const item of candidates) {
    try {
      await sleep(500);
      console.log(`Fetching Century 21 property: ${item.url}`);
      const res = await fetch(item.url, { headers: { 'User-Agent': AGENCY_UA }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      if (!res.ok) continue;
      const html = await res.text();

      const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
      const title = decodeHtmlEntities((h1Match ? h1Match[1].replace(/<[^>]+>/g, ' ') : '').replace(/\s+/g, ' ').trim());

      const priceMatch = html.match(/(\d{1,3}(?:[\s\u00a0\u202f]\d{3})+)\s*(?:€|&euro;)/);
      const parsedPrice = parsePrice(priceMatch?.[1] || (item.cardPrice ? String(item.cardPrice) : 'Prix sur demande'));

      const lines = htmlToLines(html);
      const descIdx = lines.findIndex(l => /^description$/i.test(l));
      let description = '';
      if (descIdx !== -1) {
        const stopRe = /^(?:vue globale|caractéristiques|les plus|performance énergétique|diagnostic|localisation|vous êtes intéressé)/i;
        const collected = [];
        for (let i = descIdx + 1; i < Math.min(lines.length, descIdx + 30); i++) {
          if (stopRe.test(lines[i])) break;
          collected.push(lines[i]);
        }
        description = collected.join('\n').trim();
      }
      if (!description) {
        const ogDesc = html.match(/<meta[^>]*property="og:description"[^>]*content="([^"]+)"/i)?.[1];
        description = ogDesc ? decodeHtmlEntities(ogDesc) : '';
      }

      const excluded = isExcluded(title, description, 'Brest');
      if (excluded) {
        logFiltered('Century 21', item.url, title, parsedPrice, excluded);
        continue;
      }

      const surfaceNum = extractSurface(title, description, item.cardSurf ? `${item.cardSurf} m²` : '');
      if (surfaceNum === null || surfaceNum < 85 || surfaceNum > 150) {
        logFiltered('Century 21', item.url, title, parsedPrice, `surface ${surfaceNum === null ? 'inconnue' : surfaceNum + ' m²'} hors 85-150 m²`);
        continue;
      }

      if (isOutOfBudget(parsedPrice, item.url)) {
        logFiltered('Century 21', item.url, title, parsedPrice, `prix ${parsedPrice} € hors 300-600 k€`);
        continue;
      }

      const isMaison = title.toLowerCase().includes('maison');
      const fullLines = lines.join('\n');
      const pieces = (title + '\n' + fullLines).match(/\b(\d+)\s*pi[eè]ce/i)?.[1] || '';
      const chambres = fullLines.match(/\b(\d+)\s*chambre/i)?.[1] || '';
      const floor = fullLines.match(/\b(\d+)(?:er|e|[eè]me)\s*[eé]tage/i)?.[1] || '';

      const prestIdx = lines.findIndex(l => /^les plus$/i.test(l));
      const prestItems = [];
      if (chambres) prestItems.push(`Chambres: ${chambres}`);
      if (prestIdx !== -1) {
        for (let i = prestIdx + 1; i < Math.min(lines.length, prestIdx + 12); i++) {
          if (/^(?:général|à savoir|diagnostic|performance|vue globale)/i.test(lines[i])) break;
          if (lines[i].length > 2) prestItems.push(lines[i]);
        }
      }

      let photos = extractPhotosFromHtml(html);
      if (photos.length === 0) {
        photos = [...new Set([...html.matchAll(/https:\/\/www\.century21\.fr\/imagesBien\/[^\s"'<>]+\.(?:jpe?g|webp)/gi)].map(m => m[0]))].slice(0, 12);
      }

      results.push({
        source: 'Century 21',
        url: item.url,
        photos,
        title,
        price: formatPrice(parsedPrice),
        location: 'Brest',
        description,
        type: isMaison ? 'Maison' : 'Appartement',
        specs: {
          surface: surfaceNum + ' m²',
          pieces,
          floor,
          prestations: prestItems.join(', ')
        }
      });
    } catch (err) {
      console.error(`Error scraping Century 21 property ${item.url}:`, err.message);
    }
  }

  return results;
}

async function scrapeEspacesAtypiques() {
  console.log('--- SCRAPING ESPACES ATYPIQUES FINISTÈRE (BREST) ---');
  const links = new Set();

  try {
    const res = await fetch('https://www.espaces-atypiques.com/finistere/', {
      headers: { 'User-Agent': AGENCY_UA },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    });
    if (!res.ok) {
      throw new Error(`Status ${res.status}`);
    }
    const html = await res.text();
    const re = /href="(https:\/\/www\.espaces-atypiques\.com\/ventes\/29200-brest[^"]+)"/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
      links.add(m[1]);
    }
  } catch (e) {
    console.error('Error fetching Espaces Atypiques Finistère page:', e.message);
    return [];
  }

  console.log(`Found ${links.size} Brest property link(s) on Espaces Atypiques.`);
  const results = [];

  for (const url of links) {
    try {
      await sleep(500);
      console.log(`Fetching Espaces Atypiques property: ${url}`);
      const res = await fetch(url, { headers: { 'User-Agent': AGENCY_UA }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      if (!res.ok) continue;
      const html = await res.text();

      const lds = extractJsonLdObjects(html);
      const listing = lds.find(o => o['@type'] === 'RealEstateListing') || {};
      const entity = listing.mainEntity || {};

      const title = decodeHtmlEntities(listing.name || html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '');
      const rawPrice = listing.offers?.price ?? html.match(/(\d[\d\s\u00a0\u202f]{4,10})\s*(?:€|&euro;)/)?.[1];
      const parsedPrice = typeof rawPrice === 'number' ? rawPrice : parsePrice(String(rawPrice || 'Prix sur demande'));
      const description = decodeHtmlEntities(listing.description || '');

      const excluded = isExcluded(title, description, 'Brest');
      if (excluded) {
        logFiltered('Espaces Atypiques', url, title, parsedPrice, excluded);
        continue;
      }

      const ldSurface = entity.floorSize?.value ? Number(entity.floorSize.value) : null;
      const surfaceNum = (Number.isFinite(ldSurface) && ldSurface > 0) ? ldSurface : extractSurface(title, description, '');
      if (surfaceNum === null || surfaceNum < 85 || surfaceNum > 150) {
        logFiltered('Espaces Atypiques', url, title, parsedPrice, `surface ${surfaceNum === null ? 'inconnue' : surfaceNum + ' m²'} hors 85-150 m²`);
        continue;
      }

      if (isOutOfBudget(parsedPrice, url)) {
        logFiltered('Espaces Atypiques', url, title, parsedPrice, `prix ${parsedPrice} € hors 300-600 k€`);
        continue;
      }

      const entityType = String(entity['@type'] || '').toLowerCase();
      const isMaison = entityType.includes('house') || entityType.includes('residence') || title.toLowerCase().includes('maison') || title.toLowerCase().includes('manoir');
      const pieces = entity.numberOfRooms ? String(entity.numberOfRooms) : '';
      const chambres = description.match(/\b(\d+|deux|trois|quatre|cinq)\s*chambre/i)?.[1] || '';
      const floor = description.match(/\b(\d+)(?:er|e|[eè]me)\s*[eé]tage/i)?.[1] || '';

      const ldImages = Array.isArray(listing.image) ? listing.image : (listing.image ? [listing.image] : []);
      const htmlPhotos = extractPhotosFromHtml(html);
      const photos = [...new Set([...ldImages, ...htmlPhotos])]
        .filter(u => typeof u === 'string' && !u.includes('/images/nego/'))
        .slice(0, 12);

      results.push({
        source: 'Espaces Atypiques',
        url,
        photos,
        title,
        price: formatPrice(parsedPrice),
        location: 'Brest',
        description,
        type: isMaison ? 'Maison' : 'Appartement',
        publicationDate: listing.datePosted || null,
        specs: {
          surface: surfaceNum + ' m²',
          pieces,
          floor,
          prestations: chambres ? `Chambres: ${chambres}` : ''
        }
      });
    } catch (err) {
      console.error(`Error scraping Espaces Atypiques property ${url}:`, err.message);
    }
  }

  return results;
}

async function scrapeFoncia() {
  console.log('--- SCRAPING FONCIA BREST ---');
  const candidates = [];
  const seenUrls = new Set();

  for (let page = 1; page <= 6; page++) {
    try {
      const pageUrl = page === 1
        ? 'https://fr.foncia.com/achat/brest-29200'
        : `https://fr.foncia.com/achat/brest-29200/page-${page}`;
      console.log(`Fetching Foncia Brest page ${page}...`);
      const res = await fetch(pageUrl, { headers: { 'User-Agent': AGENCY_UA }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      if (!res.ok) {
        if (page > 1 && res.status === 404) break;
        console.error(`Error fetching Foncia page ${page}: Status ${res.status}`);
        break;
      }
      const html = await res.text();
      const parts = html.split(/href="(\/achat\/brest-29200\/(?:appartement|maison)\/\d+\.htm)"/i);
      if (parts.length < 3) break;

      let newOnPage = 0;
      for (let i = 1; i < parts.length; i += 2) {
        const rel = parts[i];
        const fullUrl = 'https://fr.foncia.com' + rel;
        if (seenUrls.has(fullUrl)) continue;
        seenUrls.add(fullUrl);
        newOnPage++;

        const ctx = (parts[i - 1]?.slice(-400) || '') + (parts[i + 1]?.slice(0, 600) || '');
        const pMatch = ctx.match(/(\d{2,3}[\s\u00a0\u202f]\d{3})\s*(?:&nbsp;)?(?:€|&euro;)/);
        const sMatch = ctx.match(/(\d+(?:[.,]\d+)?)\s*m²/i);
        const cardPrice = pMatch ? parseInt(pMatch[1].replace(/\D/g, ''), 10) : null;
        const cardSurf = sMatch ? parseFloat(sMatch[1].replace(',', '.')) : null;
        if (cardSurf !== null && (cardSurf < 85 || cardSurf > 150)) continue;
        if (cardPrice !== null && (cardPrice < 250000 || cardPrice > 600000)) continue;
        candidates.push({ url: fullUrl, cardPrice, cardSurf });
      }
      if (newOnPage === 0) break;
      await sleep(300);
    } catch (e) {
      console.error(`Error fetching Foncia page ${page}:`, e.message);
      break;
    }
  }

  console.log(`Found ${candidates.length} Brest candidate(s) in range on Foncia.`);
  const results = [];

  for (const item of candidates) {
    try {
      await sleep(500);
      console.log(`Fetching Foncia property: ${item.url}`);
      const res = await fetch(item.url, { headers: { 'User-Agent': AGENCY_UA }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      if (!res.ok) continue;
      const html = await res.text();

      const lds = extractJsonLdObjects(html);
      const prop = lds.find(o => /^(?:apartment|house|singlefamilyresidence|residence)$/i.test(String(o['@type'] || ''))) || {};

      const titleTag = html.match(/<title>([^<]+)<\/title>/i)?.[1] || '';
      const title = decodeHtmlEntities(prop.name || html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || titleTag);
      const titlePrice = titleTag.match(/-\s*([\d\s\u00a0\u202f]+)\s*€/)?.[1];
      const parsedPrice = parsePrice(titlePrice || (item.cardPrice ? String(item.cardPrice) : 'Prix sur demande'));
      const description = decodeHtmlEntities(prop.description || '');

      const excluded = isExcluded(title, description, 'Brest');
      if (excluded) {
        logFiltered('Foncia', item.url, title, parsedPrice, excluded);
        continue;
      }

      const ldSurf = prop.floorSize?.value ? Number(prop.floorSize.value) : null;
      const surfaceNum = (Number.isFinite(ldSurf) && ldSurf > 0) ? ldSurf : extractSurface(title, description, item.cardSurf ? `${item.cardSurf} m²` : '');
      if (surfaceNum === null || surfaceNum < 85 || surfaceNum > 150) {
        logFiltered('Foncia', item.url, title, parsedPrice, `surface ${surfaceNum === null ? 'inconnue' : surfaceNum + ' m²'} hors 85-150 m²`);
        continue;
      }

      if (isOutOfBudget(parsedPrice, item.url)) {
        logFiltered('Foncia', item.url, title, parsedPrice, `prix ${parsedPrice} € hors 300-600 k€`);
        continue;
      }

      const isMaison = item.url.includes('/maison/') || String(prop['@type'] || '').toLowerCase().includes('house') || title.toLowerCase().includes('maison');
      const pieces = prop.numberOfRooms ? String(prop.numberOfRooms) : '';
      const floor = prop.floorLevel !== undefined && prop.floorLevel !== null ? String(prop.floorLevel) : '';
      const chambres = description.match(/\b(\d+)\s*chambre/i)?.[1] || '';

      results.push({
        source: 'Foncia',
        url: item.url,
        photos: extractPhotosFromHtml(html),
        title,
        price: formatPrice(parsedPrice),
        location: 'Brest',
        description,
        type: isMaison ? 'Maison' : 'Appartement',
        specs: {
          surface: surfaceNum + ' m²',
          pieces,
          floor,
          prestations: chambres ? `Chambres: ${chambres}` : ''
        }
      });
    } catch (err) {
      console.error(`Error scraping Foncia property ${item.url}:`, err.message);
    }
  }

  return results;
}

async function scrapeHuman() {
  console.log('--- SCRAPING HUMAN IMMOBILIER ---');
  const searchUrl = 'https://www.human-immobilier.fr/achat-maison-appartement-brest?quartiers=&surface=85&surfaceMax=150&prix=300000-600000&typebien=1-2&nbpieces=4-5&where=Brest-__29200_&ids=29019';
  
  let targets = await waitForPort(9222);
  let target = targets.find(t => t.type === 'page' && t.url.includes('human-immobilier.fr'));
  
  let tab;
  if (target) {
    console.log('Connecting to existing Human tab...');
    tab = target;
  } else {
    console.log('Opening Human search in a new tab...');
    const res = await fetch('http://127.0.0.1:9222/json/new?' + encodeURIComponent(searchUrl), { method: 'PUT' });
    tab = await res.json();
    console.log('Waiting 6 seconds for Human to load...');
    await sleep(6000);
  }
  
  // Extract all detail links in Chrome tab
  const pageData = await evaluateInTab(tab.webSocketDebuggerUrl, `(() => {
    const links = Array.from(document.querySelectorAll('a'))
      .map(a => a.href)
      .filter(href => href && href.includes('/annonce-'));
    return [...new Set(links)];
  })()`);
  
  if (!target) {
    await fetch(`http://127.0.0.1:9222/json/close/${tab.id}`);
  }
  
  console.log(`Found ${pageData.length} property links on Human search page.`);
  const results = [];
  
  for (const url of pageData) {
    try {
      await sleep(500); // Polite delay
      console.log(`Fetching Human property: ${url}`);
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' } });
      if (res.status !== 200) {
        console.error(`Error fetching Human property ${url}: Status ${res.status}`);
        continue;
      }
      const html = await res.text();
      
      // Decode HTML entities helper
      const decode = (str) => {
        if (!str) return '';
        return str
          .replace(/&#xE8;/gi, 'è')
          .replace(/&#xE9;/gi, 'é')
          .replace(/&#xE0;/gi, 'à')
          .replace(/&#xEB;/gi, 'ë')
          .replace(/&#xFB;/gi, 'û')
          .replace(/&#xFA;/gi, 'ú')
          .replace(/&#xB2;/gi, '²')
          .replace(/&#x20AC;/gi, '€')
          .replace(/&#x27;/gi, "'")
          .replace(/&rsquo;/g, "'")
          .replace(/&lsquo;/g, "'")
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, '&')
          .replace(/\r?\n/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
      };
      
      // Title
      const ogTitleMatch = html.match(/<meta property="og:title" content="([^"]+)"/i);
      let title = '';
      if (ogTitleMatch) {
        const rawTitle = decode(ogTitleMatch[1]);
        const match = rawTitle.match(/^([\s\S]*?)\s+Brest/i);
        title = match ? match[1].trim() : rawTitle;
      }
      
      // Price
      const priceMatch = html.match(/<span class="prix">([\s\S]*?)<\/span>/i);
      let parsedPrice = 'Prix sur demande';
      if (priceMatch) {
        let cleanPrice = decode(priceMatch[1]);
        cleanPrice = cleanPrice.replace(/<[^>]+>/g, '').replace(/[\s\u00a0\u202f]/g, '').trim();
        const num = parseInt(cleanPrice.replace(/[^\d]/g, ''), 10);
        parsedPrice = isNaN(num) ? 'Prix sur demande' : num;
      }
      
      // Helper to extract specs
      const extractSpec = (labelPattern) => {
        const regex = new RegExp(`<span>\\s*${labelPattern}\\s*:\\s*</span>\\s*<span class="span-2">([\\s\\S]*?)</span>`, 'i');
        const m = html.match(regex);
        return m ? decode(m[1].replace(/<[^>]+>/g, '')).trim() : null;
      };
      
      const surfaceStr = extractSpec("Surface habitable");
      const surfaceNum = surfaceStr ? parseFloat(surfaceStr.replace(/[^\d.]/g, '')) : null;
      const pieces = extractSpec("Pièce\\(s\\)");
      const chambres = extractSpec("Chambre\\(s\\)");
      const exposition = extractSpec("Exposition séjour");
      const garage = extractSpec("Garage\\(s\\)");
      const parking = extractSpec("Parking\\(s\\)");
      const terrasse = extractSpec("Terrasse");
      const cellier = extractSpec("Cellier");
      
      // Type
      const type = title.toLowerCase().includes('maison') ? 'Maison' : 'Appartement';
      
      // Location / Quartier
      const quartierMatch = html.match(/<p class="quartiers"><span>Quartier\s+([^<]+)<\/span><\/p>/i);
      const quartier = quartierMatch ? decode(quartierMatch[1]).trim() : '';
      const location = quartier ? `Brest - ${quartier}` : 'Brest';
      
      // Description
      const descMatch = html.match(/<p style="white-space: pre-line">([\s\S]*?)<\/p>/i);
      const description = descMatch ? decode(descMatch[1]).trim() : '';
      
      // Build prestations
      const prestParts = [];
      if (chambres) prestParts.push(`Chambres: ${chambres}`);
      if (exposition) prestParts.push(`Exposition: ${exposition}`);
      if (terrasse && terrasse.toLowerCase().includes('oui')) prestParts.push('Terrasse');
      if (cellier && cellier.toLowerCase().includes('oui')) prestParts.push('Cellier');
      if (garage) prestParts.push(`Garage: ${garage}`);
      if (parking) prestParts.push(`Parking: ${parking}`);
      const prestations = prestParts.join(', ');
      
      // Strict filters and Exclusions
      const excluded = isExcluded(title, description, location);
      if (excluded) {
        logFiltered('Human', url, title, parsedPrice, excluded);
        continue;
      }
      
      if (surfaceNum === null || surfaceNum < 85 || surfaceNum > 150) {
        logFiltered('Human', url, title, parsedPrice, `surface ${surfaceNum === null ? 'inconnue' : surfaceNum + ' m²'} hors 85-150 m²`);
        continue;
      }
      
      if (isOutOfBudget(parsedPrice, url)) {
        logFiltered('Human', url, title, parsedPrice, `prix ${parsedPrice} € hors 300-600 k€`);
        continue;
      }
      
      const priceStr = formatPrice(parsedPrice);
      
      results.push({
        source: 'Human',
        url,
        photos: extractPhotosFromHtml(html),
        title,
        price: priceStr,
        location,
        description,
        type,
        specs: {
          surface: (surfaceNum || '') + ' m²',
          pieces: pieces || '',
          floor: '',
          prestations
        }
      });
    } catch (err) {
      console.error(`Error scraping Human property ${url}:`, err.message);
    }
  }
  
  return results;
}


// ---------------------------------------------------------------------------
// Dédoublonnage : un même bien est souvent publié par plusieurs agences, avec des textes et des
// surfaces qui diffèrent (98 / 103 m² pour la même maison). On compare des caractéristiques
// extraites de chaque annonce ; une contradiction franche (étage, terrain, chambres) l'emporte.
// ---------------------------------------------------------------------------

// Lieux assez précis pour rapprocher deux annonces (texte normalisé par normalizeString).
const DUP_PLACES = ['siam', 'triangle', 'wilson', 'saint louis', 'saint michel', 'gambetta', 'pasteur', 'saint martin',
  'linois', 'saint marc', 'guelmeur', 'capucin', 'branda', 'liberte', 'kerinou', 'lanredec', 'harteloire', 'pilier rouge',
  'port de commerce', 'recouvrance', 'quartz', 'morvan'];

// Surface du terrain (« Surface totale du terrain 152 m² » sur Leboncoin, « terrain de 152 m² » ailleurs).
function landSurfaceOf(description) {
  const m = (description || '').match(/(?:Surface totale du terrain|terrain(?: clos)?(?: de| d'environ| d'une surface de)?)\s*:?\s*(\d[\d   ]{0,5})\s*m/i);
  return m ? parseInt(m[1].replace(/\D/g, ''), 10) || null : null;
}

function priceNumberOfDup(p) {
  return p.price ? parseInt(String(p.price).replace(/[^\d]/g, ''), 10) || null : null;
}

function intOrNull(value) {
  const n = parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) ? n : null;
}

// Étage d'un appartement : champ structuré, sinon « au 4ème étage » dans le texte. 0 = rez-de-chaussée.
function floorOfDup(p) {
  if (/maison/i.test(p.type || '')) return null;
  const raw = String(p.specs?.floor ?? p.floor ?? '');
  if (/rez|rdc/i.test(raw)) return 0;
  const fromField = raw.match(/\d+/);
  if (fromField) return parseInt(fromField[0], 10);
  const text = p.description || '';
  if (/\bau rez[- ]de[- ]chauss[ée]e\b/i.test(text)) return 0;
  const m = text.match(/\b(\d{1,2})\s*(?:er|e|è|ème|eme|ième|ieme)\s+(?:et dernier\s+)?[ée]tage\b/i);
  return m ? parseInt(m[1], 10) : null;
}

function bedroomsOfDup(p) {
  const direct = intOrNull(p.chambres);
  if (direct) return direct;
  const m = String(p.specs?.prestations || p.prestations || '').match(/Chambres?\s*:\s*(\d+)/i);
  return m ? parseInt(m[1], 10) : null;
}

// Année de construction citée dans le texte (« maison de 1932 », « construite en 1930 »).
function buildYearOfDup(description) {
  const m = (description || '').match(/\b(?:de|construite?s? en|datant de|bâtie? en)\s+((?:18|19)\d\d)\b/i);
  return m ? parseInt(m[1], 10) : null;
}

function dupFeatures(p) {
  const text = normalizeString([p.location, p.description, p.url].filter(Boolean).join(' '));
  return {
    surface: parseFloat(p.specs?.surface),
    price: priceNumberOfDup(p),
    pieces: intOrNull(p.specs?.pieces),
    bedrooms: bedroomsOfDup(p),
    floor: floorOfDup(p),
    land: landSurfaceOf(p.description),
    year: buildYearOfDup(p.description),
    places: new Set(DUP_PLACES.filter(place => text.includes(place)))
  };
}

const relativeGap = (a, b) => (a && b ? Math.abs(a - b) / Math.max(a, b) : null);

// Un passage de 100 caractères commun aux deux descriptions : même texte d'agence, repris ailleurs.
function shareDescriptionText(desc1, desc2) {
  const d1 = normalizeForDup(desc1);
  const d2 = normalizeForDup(desc2);
  const minLen = Math.min(d1.length, d2.length);
  if (minLen <= 50) return false;
  const matchSize = Math.min(100, Math.floor(minLen * 0.8));
  const shorter = d1.length <= d2.length ? d1 : d2;
  const longer = d1.length <= d2.length ? d2 : d1;
  const step = Math.max(1, Math.floor((shorter.length - matchSize) / 5));
  for (let i = 0; i <= shorter.length - matchSize; i += step) {
    if (longer.includes(shorter.substring(i, i + matchSize))) return true;
  }
  return false;
}

function areDuplicates(p1, p2) {
  if (p1.type !== p2.type) return false;
  const a = dupFeatures(p1);
  const b = dupFeatures(p2);
  if (isNaN(a.surface) || isNaN(b.surface)) return false;

  // Contradictions : deux biens différents, quelles que soient les ressemblances.
  if (a.floor !== null && b.floor !== null && a.floor !== b.floor) return false;
  if (a.land && b.land && relativeGap(a.land, b.land) > 0.03) return false;
  if (a.bedrooms && b.bedrooms && Math.abs(a.bedrooms - b.bedrooms) > 1) return false;
  if (a.pieces && b.pieces && Math.abs(a.pieces - b.pieces) > 1) return false;

  const surfaceGap = relativeGap(a.surface, b.surface);
  const priceGap = relativeGap(a.price, b.price);

  // 1. Même texte d'annonce, surfaces proches (le prix peut avoir bougé entre deux publications).
  if (surfaceGap <= 0.10 && shareDescriptionText(p1.description, p2.description)) return true;

  if (priceGap === null || priceGap >= 0.03) return false;

  // 2. Même terrain au m² près : une maison est identifiée par sa parcelle.
  if (a.land && a.land === b.land && surfaceGap <= 0.10) return true;

  const sharedPlace = [...a.places].some(place => b.places.has(place));
  if (!sharedPlace) return false;

  // 3. Même surface au m² près dans le même secteur.
  if (Math.abs(a.surface - b.surface) <= 1) return true;

  // 4. Surfaces mesurées différemment (≤ 6 %) : il faut deux indices concordants de plus.
  if (surfaceGap <= 0.06) {
    const clues = [
      a.bedrooms && a.bedrooms === b.bedrooms,
      a.pieces && a.pieces === b.pieces,
      a.year && b.year && Math.abs(a.year - b.year) <= 3,
      a.floor !== null && a.floor === b.floor
    ].filter(Boolean).length;
    if (clues >= 2) return true;
  }

  return false;
}

// Ressemblance trop forte pour être ignorée mais pas assez pour fusionner d'office : on la signale
// dans le sas et l'utilisateur tranche. Renvoie la liste des ressemblances, ou null.
function duplicateSuspicion(p1, p2) {
  if (p1.type !== p2.type) return null;
  const a = dupFeatures(p1);
  const b = dupFeatures(p2);
  if (isNaN(a.surface) || isNaN(b.surface) || !a.price || !b.price) return null;
  if (a.land && b.land && relativeGap(a.land, b.land) > 0.03) return null;
  if (a.bedrooms && b.bedrooms && Math.abs(a.bedrooms - b.bedrooms) > 1) return null;

  const surfaceGap = relativeGap(a.surface, b.surface);
  const priceGap = relativeGap(a.price, b.price);
  if (surfaceGap > 0.10 || priceGap > 0.06) return null;

  const sameText = shareDescriptionText(p1.description, p2.description);
  const sameLand = a.land && a.land === b.land;
  const places = [...a.places].filter(place => b.places.has(place));
  // Deux étages différents : ce n'est le même bien que si le texte est le même (étage mal renseigné).
  if (a.floor !== null && b.floor !== null && a.floor !== b.floor && !sameText) return null;
  const sameBedrooms = a.bedrooms && a.bedrooms === b.bedrooms;
  const samePieces = a.pieces && a.pieces === b.pieces;
  const sameFloor = a.floor !== null && a.floor === b.floor;
  const closeYear = a.year && b.year && Math.abs(a.year - b.year) <= 3;
  // Un secteur commun ne suffit pas (le Triangle d'Or compte beaucoup de T5 de 110 m²) :
  // il faut des mesures proches et au moins un indice concordant.
  if (!sameText && !sameLand) {
    if (places.length === 0 || surfaceGap > 0.06 || priceGap > 0.05) return null;
    if (!sameBedrooms && !samePieces && !sameFloor && !closeYear) return null;
  }

  const fmtEuro = n => `${Math.round(n / 1000)} k€`;
  const reasons = [
    a.price === b.price ? `même prix (${fmtEuro(a.price)})` : `prix ${fmtEuro(a.price)} / ${fmtEuro(b.price)}`,
    a.surface === b.surface ? `même surface (${a.surface} m²)` : `${a.surface} / ${b.surface} m²`
  ];
  if (sameText) reasons.push('même texte d\'annonce');
  if (sameLand) reasons.push(`même terrain (${a.land} m²)`);
  if (places.length) reasons.push(`secteur ${places.join(', ')}`);
  if (sameBedrooms) reasons.push(`${a.bedrooms} chambres`);
  else if (samePieces) reasons.push(`${a.pieces} pièces`);
  if (sameFloor) reasons.push(a.floor === 0 ? 'rez-de-chaussée' : `étage ${a.floor}`);
  if (closeYear) reasons.push(`construit en ${a.year === b.year ? a.year : `${a.year} / ${b.year}`}`);
  return reasons.join(', ');
}

// Après le relevé : pour chaque annonce du sas, liste les annonces connues qui lui ressemblent
// (base active, sas, corbeille sauf rejets automatiques), hors celles déjà jugées différentes.
async function flagDuplicateSuspects() {
  const sample = store.all()[0];
  if (sample && !('duplicate_suspects' in sample)) {
    console.warn('[DOUBLONS] Colonne duplicate_suspects absente : exécuter la migration 20261111150000 dans Supabase.');
    return;
  }
  // Les fiches Castorus sont un ancien import, archivé en corbeille : on ne s'y compare pas.
  const candidates = store.all().filter(r => !r.id.startsWith('castorus_') && (r.review_status !== 'rejected' || r.decided_by !== 'auto'));
  let flagged = 0;
  for (const row of store.byReviewStatus('sas')) {
    const dismissed = new Set(row.duplicate_dismissed || []);
    const suspects = [];
    for (const other of candidates) {
      if (other.id === row.id || dismissed.has(other.id)) continue;
      const reason = duplicateSuspicion(rowToDupInput(row), rowToDupInput(other));
      if (reason) suspects.push({ id: other.id, reason });
    }
    if (JSON.stringify(suspects) !== JSON.stringify(row.duplicate_suspects || [])) {
      await store.update(row.id, { duplicate_suspects: suspects });
    }
    if (suspects.length) {
      flagged++;
      console.log(`[DOUBLON POSSIBLE] ${row.id} ~ ${suspects.map(s => `${s.id} (${s.reason})`).join(' ; ')}`);
    }
  }
  console.log(`[DOUBLONS] ${flagged} annonce(s) du sas avec un doublon possible.`);
}

async function checkUrlIs404(url) {
  if (!url || url.includes('leboncoin.fr')) return false;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    });
    if (res.status === 404) return true;
    return false;
  } catch (e) {
    return false;
  }
}

// Annonce de la corbeille revue en ligne : on ne l'ingère pas, mais on note qu'elle est toujours là.
async function touchRejected(row) {
  store.stats.skippedTrashed++;
  store.audit({ type: 'trashed', source: row.source, id: row.id, url: row.url, title: row.title, price: row.price, detail: row.reject_reason || 'rejetée à la main' });
  await store.update(row.id, { last_seen_at: new Date().toISOString() });
}

function isCoveredByRun(row, sourcesRun, leboncoinTypeFilter = null) {
  return Object.keys(linksFromRow(row)).some(key => {
    const site = siteOfLinkKey(key);
    if (!sourcesRun.has(site)) return false;
    if (site === 'leboncoin' && leboncoinTypeFilter && row.type !== leboncoinTypeFilter) return false;
    return true;
  });
}

// Les annonces écartées pour note ≤ 5 ne servent qu'à ne pas être reproposées : une fois disparues
// des sites (non revues depuis 14 jours), elles sont supprimées, sans archive.
async function purgeLowScoreRejects(sourcesRun, leboncoinTypeFilter = null) {
  const fourteenDaysAgo = Date.now() - 14 * 24 * 60 * 60 * 1000;
  for (const row of store.byReviewStatus('rejected')) {
    if (row.decided_by !== 'auto' || !(row.reject_reason || '').startsWith(LOW_SCORE_REASON)) continue;
    if (!isCoveredByRun(row, sourcesRun, leboncoinTypeFilter)) continue;
    const lastSeenMs = row.last_seen_at ? new Date(row.last_seen_at).getTime() : 0;
    if (lastSeenMs >= fourteenDaysAgo) continue;
    await store.remove(row.id);
    store.stats.purged = (store.stats.purged || 0) + 1;
    store.audit({ type: 'purged', source: row.source, url: row.url, title: row.title, price: row.price, detail: `${row.reject_reason}, non revue depuis plus de 14 jours` });
    console.log(`[PURGED] ${row.id} (${row.reject_reason}) non revue depuis plus de 14 jours : supprimée.`);
  }
}

async function markSoldProperties(seenIds, sourcesRun, leboncoinTypeFilter = null) {
  console.log('\nChecking for sold/removed properties...');
  const fourteenDaysAgo = Date.now() - 14 * 24 * 60 * 60 * 1000; // 2 semaines (14 jours)

  for (const row of store.byReviewStatus('approved')) {
    if (seenIds.has(row.id)) continue;
    if (row.market_status === SOLD_STATUS) continue;

    // Une annonce n'est jugée que si l'une de ses sources (et son type pour Leboncoin) a été interrogée avec succès.
    const links = linksFromRow(row);
    if (!isCoveredByRun(row, sourcesRun, leboncoinTypeFilter)) continue;

    let reason = '';

    // 1. Non vue depuis plus de 14 jours
    const lastSeenMs = row.last_seen_at ? new Date(row.last_seen_at).getTime() : 0;
    if (lastSeenMs < fourteenDaysAgo) {
      reason = 'non vu depuis plus de 2 semaines (14 jours)';
    }

    // 2. Page 404 sur un lien d'agence
    if (!reason) {
      for (const [key, url] of Object.entries(links)) {
        if (siteOfLinkKey(key) === 'leboncoin') continue;
        if (await checkUrlIs404(url)) {
          reason = `page 404 sur ${url}`;
          break;
        }
      }
    }

    if (reason) {
      await store.update(row.id, { market_status: SOLD_STATUS });
      store.stats.markedSold++;
      store.audit({ type: 'sold', source: row.source, id: row.id, url: row.url, title: row.title, price: row.price, detail: reason });
      console.log(`[MARKED SOLD] Property ${row.id} marked as sold/removed (${reason}).`);
    } else {
      store.audit({ type: 'missing', source: row.source, id: row.id, url: row.url, title: row.title, price: row.price, detail: `absente de ce relevé, vue pour la dernière fois le ${formatFrenchDateTime(row.last_seen_at)}` });
    }
  }
}


function priceNumberOf(priceStr) {
  const digits = String(priceStr || '').replace(/[^\d]/g, '');
  return digits ? parseInt(digits, 10) : null;
}

// Identifiant stable d'une annonce, dérivé de son lien (repli : empreinte du lien).
function extractListingId(url) {
  const match = url.match(/\/(\d+)(?:\.htm)?$/)
    || url.match(/\/(\d+)\/?$/)
    || url.match(/\+(\d+)/)
    || url.match(/\/bien\/([^\/]+)\/?$/)
    || url.match(/_(\d+-\d+)\/?$/)
    || url.match(/annonce-(\d+)/)
    || url.match(/ref(\d+)/)
    || url.match(/-(\d+eaf(?:-\d+)?)\/?$/i)
    || url.match(/-(\d{5,})\/?$/);
  if (match) return match[1];
  return 'h' + crypto.createHash('sha1').update(url).digest('hex').slice(0, 10);
}

function saveScreenshot(id, buffer) {
  if (store.dryRun) return;
  const dir = path.join(SCREENSHOTS_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'latest_screenshot.jpg'), buffer);
}

// Suit le changement d'identifiant d'une annonce (fusion vers Leboncoin) pour sa capture d'écran.
function moveScreenshotFolder(oldId, newId) {
  if (store.dryRun) return;
  const from = path.join(SCREENSHOTS_DIR, oldId);
  const to = path.join(SCREENSHOTS_DIR, newId);
  if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to);
}

async function saveOrUpdateProperty(p) {
  const sourceKey = sourceKeyOf(p.source);
  const id = extractListingId(p.url);
  const nowIso = new Date().toISOString();
  const priceNum = priceNumberOf(p.price);

  // Annonce déjà connue (base active, sas ou corbeille), par lien puis par caractéristiques.
  let existing = store.findDuplicate(p, areDuplicates);
  if (existing && existing.review_status === 'rejected') {
    console.log(`[SKIPPED - TRASHED] Property is in corbeille (${existing.id})`);
    await touchRejected(existing);
    return null;
  }
  // Lien rattaché à une annonce gardée (doublon confirmé) : c'est elle qu'on met à jour, même si
  // la fiche d'origine de ce lien est en corbeille.
  const linkedToExisting = existing && Object.values(linksFromRow(existing)).includes(p.url);
  for (const key of linkedToExisting ? [] : Object.keys(LINK_LABELS)) {
    const sameId = store.get(`${key}_${id}`);
    if (sameId && sameId.review_status === 'rejected') {
      console.log(`[SKIPPED - TRASHED] Property is in corbeille (${sameId.id})`);
      await touchRejected(sameId);
      return null;
    }
  }
  if (!existing) existing = store.get(`${sourceKey}_${id}`);

  let targetId = existing ? existing.id : `${sourceKey}_${id}`;

  // Leboncoin devient la référence d'une annonce publiée sur plusieurs portails.
  // Sauf si cet identifiant est déjà pris (annonce Leboncoin mise en corbeille comme doublon de celle-ci).
  if (existing && p.source === 'Leboncoin' && !targetId.startsWith('leboncoin_') && !store.get(`leboncoin_${id}`)) {
    const newId = `leboncoin_${id}`;
    console.log(`Migrating duplicate listing from ${targetId} to ${newId} (Leboncoin is primary)`);
    try {
      await store.rename(targetId, newId);
      moveScreenshotFolder(targetId, newId);
      targetId = newId;
      existing = store.get(newId);
    } catch (err) {
      console.error('Listing id migration failed:', err.message);
    }
  }

  // Tous les liens sont gardés : ceux déjà connus, celui de l'annonce relevée, ceux de ses doublons du relevé.
  // Un second lien du même site prend la clé « leboncoin~1 » au lieu de remplacer le premier.
  const extraLinks = Object.values(p.otherLinks || {}).map(url => ({ source: '', url }));
  const allLinks = existing
    ? linksFromRow({ url: existing.url, additional_links: [...(existing.additional_links || []), { source: '', url: p.url }, ...extraLinks] })
    : linksFromRow({ url: p.url, additional_links: extraLinks });
  const linkFields = buildLinkFields(allLinks);
  // last_seen_at = dernier relevé où l'annonce était en ligne ; published_at = date de publication annoncée par la source.
  const publishedIso = parseFrenchDateToIso(p.publicationDate) || (existing ? existing.published_at : null) || null;
  const photos = Array.isArray(p.photos) && p.photos.length > 0 ? p.photos : null;

  // Source affichée : Leboncoin, puis Agence Henry, sinon la source de l'annonce.
  let titlePrefix = p.source;
  if (allLinks.leboncoin) titlePrefix = 'Leboncoin';
  else if (allLinks.henry) titlePrefix = 'Agence Henry';

  // Même prix qu'au dernier relevé : on rafraîchit seulement la dernière vue et les liens.
  if (existing && existing.price === priceNum) {
    const patch = {
      source: titlePrefix,
      last_seen_at: nowIso,
      published_at: publishedIso,
      url: linkFields.url,
      additional_links: linkFields.additional_links
    };
    if (photos && !(existing.photos || []).length) patch.photos = photos;
    const currentDesc = (existing.description || '').trim();
    if (p.description && (p.description.length > currentDesc.length + 20 || currentDesc.endsWith('et') || currentDesc.endsWith('...'))) {
      patch.description = p.description;
      console.log(`[UPDATED DESCRIPTION] ${p.title} | Updated description in ${targetId}`);
    }
    await store.update(targetId, patch);
    store.stats.unchanged++;
    const refreshed = [patch.description && 'description', patch.photos && 'photos'].filter(Boolean);
    store.audit({
      type: refreshed.length > 0 ? 'updated' : 'unchanged',
      source: p.source, id: targetId, url: p.url, title: existing.title, price: priceNum,
      detail: refreshed.length > 0 ? `mise à jour : ${refreshed.join(', ')}` : 'revue en ligne, rien de changé'
    });
    console.log(`[UPDATED LAST SEEN & LINKS] ${p.title} (${p.price}) | Updated listing ${targetId}`);
    return targetId;
  }

  let screenshotBuffer = p.screenshotBuffer;
  const quickScore = p.quickScore || quickScoreProperty(p.title, p.description, p.location, p.type);
  if (!screenshotBuffer && quickScore >= 5.0 && p.source !== 'Leboncoin' && p.source !== 'Luxior') {
    if (await isChromeDebugReady()) {
      console.log(`High score listing needs a screenshot (quickScore: ${quickScore}). Capturing...`);
      screenshotBuffer = await captureHenryScreenshot(p.url);
    }
  }

  // Les statuts « vendu / compromis / offre » sont conservés d'un relevé à l'autre.
  let marketStatus = 'Actif';
  if (existing) {
    const prev = (existing.market_status || '').toLowerCase();
    if (prev.includes('vendu') || prev.includes('compromis') || prev.includes('offre')) {
      marketStatus = existing.market_status;
    }
  }

  const surfaceNum = p.specs.surface ? parseFloat(String(p.specs.surface).replace(',', '.').replace(/[^\d.]/g, '')) : null;
  const piecesNum = p.specs.pieces ? (parseInt(String(p.specs.pieces).replace(/[^\d]/g, ''), 10) || null) : null;
  const effectiveDescription = (p.description && p.description.trim()) ? p.description : (existing?.description || null);
  const effectiveType = (!p.description && existing?.type) ? existing.type : p.type;
  const effectiveSurface = Number.isFinite(surfaceNum) ? surfaceNum : (existing?.surface ?? null);
  const effectiveQuartier = detectQuartier(p.title, effectiveDescription || '', p.location)?.name
    || (existing ? detectQuartier(existing.title, existing.description || '', existing.location)?.name || '' : '');
  const hasExactAddress = s => /\b\d+[a-z]?\s+(?:rue|avenue|boulevard|place|impasse|all[eé]e|quai|cours|square|passage|route|chemin|venelle)\b/i.test(String(s || ''));
  const fields = {
    source: titlePrefix,
    market_status: marketStatus,
    title: buildHeadline({
      type: effectiveType,
      surface: effectiveSurface,
      quartier: effectiveQuartier,
      complement: existing?.ai_analysis ? existing.ai_analysis.complement_titre : keywordComplement(effectiveType, p.title, effectiveDescription || '', p.location)
    }),
    type: effectiveType,
    location: hasExactAddress(existing?.location) ? existing.location : (p.location || existing?.location || 'Brest'),
    price: priceNum,
    surface: effectiveSurface,
    pieces: piecesNum ?? existing?.pieces ?? null,
    floor: existing?.floor || p.specs.floor || null,
    prestations: p.specs.prestations || existing?.prestations || null,
    description: effectiveDescription,
    url: linkFields.url,
    additional_links: linkFields.additional_links,
    last_seen_at: nowIso,
    published_at: publishedIso,
    ...(photos ? { photos } : {})
  };
  const historyEntry = { listing_id: targetId, seen_at: nowIso, price: priceNum, score: null, market_status: marketStatus };

  if (existing) {
    const oldPrice = existing.price;
    await store.update(targetId, fields);
    await store.addHistory(historyEntry);
    store.stats.priceChanged++;
    store.audit({ type: 'price', source: p.source, id: targetId, url: p.url, title: existing.title, price: priceNum, detail: `${oldPrice === null ? 'sur demande' : oldPrice + ' €'} → ${priceNum === null ? 'sur demande' : priceNum + ' €'}` });
    console.log(`[PRICE CHANGED] ${p.title} (New Price: ${p.price}, Old Price: ${oldPrice === null ? 'sur_demande' : oldPrice}) -> Updated listing ${targetId}`);
  } else {
    await store.insert({
      id: targetId,
      review_status: 'sas',
      first_seen_at: nowIso,
      notified_at: null,
      score: null,
      score_criteria: [],
      ...fields
    }, historyEntry);
    store.stats.new++;
    store.audit({ type: 'new', source: p.source, id: targetId, url: p.url, title: p.title, price: priceNum, detail: 'nouvelle annonce, placée dans le sas' });
    console.log(`[NEW PROPERTY - SAS STAGING] Property "${p.title}" (${p.price}) placed in SAS: ${targetId}`);
  }

  if (screenshotBuffer) saveScreenshot(targetId, screenshotBuffer);
  return targetId;
}

const AGENCY_SOURCES = ['henry', 'barraine', 'luxior', 'laforet', 'century21', 'espaces_atypiques', 'foncia'];
const HTTP_AGENCY_SOURCES = ['henry', 'barraine', 'laforet', 'century21', 'espaces_atypiques', 'foncia'];

function parseOptionalInt(argv, prefix) {
  const arg = argv.find(a => a.startsWith(prefix));
  if (!arg) return null;
  const val = parseInt(arg.slice(prefix.length).trim(), 10);
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error(`Valeur numérique invalide pour ${prefix} : ${arg.slice(prefix.length)}`);
  }
  return val;
}

function parseArgs(argv) {
  const all = ['leboncoin', ...AGENCY_SOURCES, 'human'];
  const sourcesArg = argv.find(a => a.startsWith('--sources='));
  const rawSources = sourcesArg
    ? sourcesArg.slice('--sources='.length).split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    : ['leboncoin', ...AGENCY_SOURCES];
  const expanded = [];
  for (const s of rawSources) {
    if (s === 'agencies') expanded.push(...AGENCY_SOURCES);
    else if (s === 'http_agencies') expanded.push(...HTTP_AGENCY_SOURCES);
    else expanded.push(s);
  }
  const unknown = expanded.filter(s => !all.includes(s));
  if (unknown.length > 0) {
    throw new Error(`Sources inconnues : ${unknown.join(', ')} (valeurs possibles : ${all.join(', ')}, agencies, http_agencies)`);
  }
  const typeArg = argv.find(a => a.startsWith('--real-estate-type='));
  const rawType = typeArg ? typeArg.slice('--real-estate-type='.length).trim().toLowerCase() : 'all';
  const typeMap = {
    all: 'all', '1,2': 'all', '1%2c2': 'all',
    maisons: 'maisons', maison: 'maisons', '1': 'maisons',
    appartements: 'appartements', appartement: 'appartements', '2': 'appartements'
  };
  const realEstateType = typeMap[rawType];
  if (!realEstateType) {
    throw new Error(`Type de bien inconnu : ${rawType} (valeurs possibles : all, maisons, appartements)`);
  }
  const modeArg = argv.find(a => a.startsWith('--mode='));
  const mode = modeArg ? modeArg.slice('--mode='.length).trim().toLowerCase() : 'full';
  if (mode !== 'full' && mode !== 'recent') {
    throw new Error(`Mode inconnu : ${mode} (valeurs possibles : full, recent)`);
  }
  const priceMin = parseOptionalInt(argv, '--price-min=');
  const priceMax = parseOptionalInt(argv, '--price-max=');
  const maxPagesLimit = parseOptionalInt(argv, '--max-pages=');
  return { sources: new Set(expanded), dryRun: argv.includes('--dry-run'), realEstateType, mode, priceMin, priceMax, maxPagesLimit };
}

function pipelineName(sources, realEstateType = 'all', mode = 'full') {
  const typeSuffix = realEstateType !== 'all' && sources.has('leboncoin') ? `-${realEstateType}` : '';
  const modeSuffix = mode === 'recent' && sources.has('leboncoin') ? '-recent' : '';
  if (sources.has('leboncoin')) return (sources.size === 1 ? 'fetch-leboncoin' : 'fetch-all') + typeSuffix + modeSuffix;
  return 'fetch-agencies';
}

function printNewListings() {
  const created = store.createdIds.map(id => store.get(id)).filter(r => r && r.review_status === 'sas');
  console.log(`\n================ NOUVELLES ANNONCES DANS LE SAS (${created.length}) ================`);
  for (const row of created) {
    const parsed = rowToParsed(row);
    console.log(`[${row.source}] ${row.type || '?'} ${parsed.quartier || 'quartier ?'} - ${parsed.surfaceStr || 'surface ?'} - ${parsed.priceClean} - Score ${parsed.score}/10`);
    console.log(`      ${row.title}`);
    console.log(`      Lien : ${row.url || 'non disponible'}`);
  }
  console.log('==============================================================');
}

async function run() {
  const { sources, dryRun, realEstateType, mode, priceMin, priceMax, maxPagesLimit } = parseArgs(process.argv.slice(2));
  const leboncoinTypeFilter = realEstateType === 'maisons' ? 'Maison' : realEstateType === 'appartements' ? 'Appartement' : null;
  console.log(`Starting Brest real estate fetch scraper (sources: ${[...sources].join(', ')}${realEstateType !== 'all' ? `, type: ${realEstateType}` : ''}${sources.has('leboncoin') ? `, mode: ${mode}` : ''}${dryRun ? ', DRY-RUN' : ''})...`);

  store = new ListingStore({ dryRun });
  await store.load();
  console.log(`${store.rows.size} annonces connues en base.`);
  await store.startRun(pipelineName(sources, realEstateType, mode));

  const failures = [];
  const sourceRuns = {};
  let leboncoinBlocked = false;
  let leboncoinCaptcha = false;
  let leboncoinDiagScreenshot = null;
  try {
    const lastSearchTime = sources.has('leboncoin') ? await store.lastLeboncoinSearch() : 0;

    const scrapers = [
      ['henry', () => scrapeHenry()],
      ['leboncoin', () => scrapeLeboncoin(lastSearchTime, dryRun, { realEstateType, mode, priceMin, priceMax, maxPagesLimit })],
      ['luxior', () => scrapeLuxior()],
      ['barraine', () => scrapeBarraine()],
      ['laforet', () => scrapeLaforet()],
      ['century21', () => scrapeCentury21()],
      ['espaces_atypiques', () => scrapeEspacesAtypiques()],
      ['foncia', () => scrapeFoncia()],
      ['human', () => scrapeHuman()]
    ];

    const allResults = [];
    const succeeded = new Set();
    const foundBySource = {};
    for (const [key, scrape] of scrapers) {
      if (!sources.has(key)) continue;
      const started_at = new Date().toISOString();
      try {
        const raw = await scrape();
        const isLbcObj = key === 'leboncoin' && raw && !Array.isArray(raw);
        const results = isLbcObj ? raw.results : raw;
        const rawCount = isLbcObj ? (raw.rawCount ?? results.length) : results.length;
        const partial = isLbcObj ? Boolean(raw.partial) : false;
        const blocked = isLbcObj ? Boolean(raw.blocked) : false;
        const captcha = isLbcObj ? Boolean(raw.captchaDetected) : false;
        const skipSoldDetection = isLbcObj ? Boolean(raw.skipSoldDetection) : false;
        if (blocked) leboncoinBlocked = true;
        if (captcha) leboncoinCaptcha = true;
        if (isLbcObj && raw.diagScreenshot) leboncoinDiagScreenshot = raw.diagScreenshot;

        allResults.push(...results);
        foundBySource[key] = results.length;
        const lbcEmptyOrBlocked = isLbcObj && (blocked || rawCount === 0);
        sourceRuns[key] = {
          started_at,
          finished_at: new Date().toISOString(),
          found: results.length,
          status: lbcEmptyOrBlocked ? 'empty' : (partial ? 'partial' : (results.length === 0 && !isLbcObj ? 'empty' : 'ok'))
        };
        if (lbcEmptyOrBlocked) {
          console.warn(`[WARNING] Aucune annonce récupérée sur ${key} : source ignorée pour la détection des ventes.`);
          store.audit({ type: 'warning', source: key, title: key, detail: 'aucune annonce récupérée (blocage ou page vide)' });
          leboncoinBlocked = true;
          failures.push(`${key}: aucune annonce récupérée (blocage anti-bot ou page vide)`);
        } else if (!isLbcObj && results.length === 0) {
          // Une agence avec 0 bien correspondant aux critères stricts ne doit pas servir à déclarer des annonces vendues.
          console.warn(`[WARNING] Aucune annonce retenue sur ${key} : source ignorée pour la détection des ventes.`);
          store.audit({ type: 'warning', source: key, title: key, detail: 'aucune annonce retenue (hors critères ou page vide)' });
        } else if (partial) {
          console.warn(`[WARNING] Relevé ${key} incomplet (pagination interrompue par le coupe-circuit) : source ignorée pour la détection des ventes.`);
          store.audit({ type: 'warning', source: key, title: key, detail: 'relevé partiel (pagination interrompue)' });
          failures.push(`${key}: relevé partiel (pagination interrompue par blocage)`);
        } else if (skipSoldDetection) {
          console.log(`[INFO] Relevé ${key} en mode léger/tranche (${results.length} annonce(s) retenue(s) sur ${rawCount} lue(s)) : détection des ventes ignorée sur cette passe.`);
        } else {
          succeeded.add(key);
        }
      } catch (err) {
        if (key === 'leboncoin') leboncoinBlocked = true;
        failures.push(`${key}: ${err.message}`);
        sourceRuns[key] = { started_at, finished_at: new Date().toISOString(), found: 0, status: 'error', error: err.message };
        console.error(`[ERROR] Scraper ${key} en échec :`, err.message);
      }
    }

    // Deduplicate
    const uniqueResults = [];
    for (const p of allResults) {
      let isDup = false;
      for (const u of uniqueResults) {
        if (areDuplicates(p, u)) {
          isDup = true;
          store.audit({ type: 'duplicate', source: p.source, url: p.url, title: p.title, price: priceNumberOf(p.price), detail: `même bien que « ${u.title} » (${u.source})` });
          console.log(`[DEDUPLICATED] Skipped ${p.source} listing: "${p.title}" (${p.price}) as duplicate of "${u.title}" (${u.price})`);

          // Merge links
          // Deux annonces du même site pour un même bien : la seconde prend la clé « leboncoin~1 ».
          if (!u.otherLinks) u.otherLinks = {};
          const known = new Set([u.url, ...Object.values(u.otherLinks)]);
          for (const [key, url] of Object.entries({ [sourceKeyOf(p.source)]: p.url, ...(p.otherLinks || {}) })) {
            if (!url || known.has(url)) continue;
            let unique = key;
            for (let i = 1; u.otherLinks[unique] || (unique === sourceKeyOf(u.source)); i++) unique = `${siteOfLinkKey(key)}~${i}`;
            u.otherLinks[unique] = url;
            known.add(url);
          }
          break;
        }
      }
      if (!isDup) {
        uniqueResults.push(p);
      }
    }

    console.log('\n================ FETCH SUMMARY ================');
    console.log(`${uniqueResults.length} unique properties found (out of ${allResults.length} raw results).`);
    console.log('==============================================');

    const seenIds = new Set();
    for (const p of uniqueResults) {
      try {
        const savedId = await saveOrUpdateProperty(p);
        if (savedId) seenIds.add(savedId);
      } catch (err) {
        failures.push(`save ${p.url}: ${err.message}`);
        console.error(`Error saving property ${p.url}:`, err.message);
      }
    }

    try {
      await markSoldProperties(seenIds, succeeded, leboncoinTypeFilter);
      await purgeLowScoreRejects(succeeded, leboncoinTypeFilter);
    } catch (err) {
      console.error('Error marking sold properties:', err.message);
    }

    // Photos manquantes, analyse IA des annonces nouvelles ou modifiées, titres : avant le scoring qui s'en sert.
    const aiEnabled = !process.argv.includes('--no-ai') && process.env.IMMO_NO_AI !== '1';
    console.log(`\nEnriching listings (photos, ${aiEnabled ? 'AI analysis, ' : 'no-ai, '}titles)...`);
    try {
      await enrichAll(store, { ai: aiEnabled, leboncoinPhotos: !leboncoinBlocked });
    } catch (err) {
      failures.push(`enrichment: ${err.message}`);
      console.error('Error enriching listings:', err.message);
    }

    console.log('\nRunning automated scoring on active and staged listings...');
    try {
      await scoreAll(store);
    } catch (err) {
      failures.push(`scoring: ${err.message}`);
      console.error('Error running automated scoring:', err.message);
    }

    // Après le scoring : les annonces écartées d'office ont quitté le sas et ne sont pas signalées.
    try {
      await flagDuplicateSuspects();
    } catch (err) {
      failures.push(`doublons: ${err.message}`);
      console.error('Error flagging duplicate suspects:', err.message);
    }

    printNewListings();
    await store.finishRun(failures.length > 0 ? 'error' : 'success', { sources: [...sources], foundBySource, sourceRuns, failures }, failures.join(' | ') || null);
    try {
      const statusFile = path.resolve(__dirname, '../../../../logs/last_fetch_status.json');
      fs.mkdirSync(path.dirname(statusFile), { recursive: true });
      const lbcStatus = !sources.has('leboncoin')
        ? 'skipped'
        : (leboncoinCaptcha ? 'captcha' : (leboncoinBlocked ? 'blocked' : (sourceRuns.leboncoin?.status || 'unknown')));
      fs.writeFileSync(statusFile, JSON.stringify({
        timestamp: new Date().toISOString(),
        sources: [...sources],
        realEstateType,
        mode,
        dryRun,
        ok: failures.length === 0,
        leboncoinStatus: lbcStatus,
        leboncoinCaptcha,
        leboncoinBlocked,
        diagScreenshot: leboncoinDiagScreenshot,
        uniqueCount: uniqueResults.length,
        newCount: store.stats.new,
        priceChangedCount: store.stats.priceChanged,
        markedSoldCount: store.stats.markedSold,
        failures
      }, null, 2));
    } catch (statusErr) {
      console.warn(`[WARNING] Impossible d'écrire last_fetch_status.json : ${statusErr.message}`);
    }
    console.log(failures.length > 0 ? `\nFetch completed with ${failures.length} error(s).` : '\nFetch completed successfully.');
    if (failures.length > 0) process.exitCode = 1;
  } catch (err) {
    await store.finishRun('error', { sourceRuns, failures }, err.message).catch(() => {});
    throw err;
  }
}
if (require.main === module) {
  run().catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  areDuplicates,
  duplicateSuspicion,
  flagDuplicateSuspects,
  saveOrUpdateProperty,
  scrapeLeboncoin,
  useStore(nextStore) {
    store = nextStore;
  }
};
