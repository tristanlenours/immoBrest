#!/usr/bin/env node
/**
 * Met à jour app/lib/market_benchmarks.json avec les repères marché de Brest :
 * - Tendances DVF réelles (2021–2026 S1) depuis dvf_data/metadata.json
 * - Loyers médians officiels (Carte des loyers ANIL / data.gouv.fr)
 * - Programmes neufs VEFA actifs sur Brest (API JSON Bien'ici)
 * - Prix affichés temps réel sur l'ancien 85–150 m² (API JSON Bien'ici) pour mesurer l'écart vs DVF
 *
 * Exécution manuelle : node scripts/fetch_market_benchmarks.mjs
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_FILE = path.join(ROOT, 'app', 'lib', 'market_benchmarks.json');
const DVF_META = path.join(ROOT, 'dvf_data', 'metadata.json');

const HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' };

function median(arr) {
  const s = arr.filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!s.length) return null;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${url}`);
  return res.json();
}

async function getAnilLoyers() {
  const resources = [
    ['appart', '55b34088-0964-415f-9df7-d87dd98a09be'],
    ['appart3p', '5e3b28a4-cf56-43a3-ae79-43cceeb27f8c'],
    ['maison', '129f764d-b613-44e4-952c-5ff50a8c9b73']
  ];
  const out = { appartM2: null, appart3pM2: null, maisonM2: null, source: 'Carte des loyers ANIL 2025' };
  for (const [key, rid] of resources) {
    try {
      const d = await fetchJson(`https://tabular-api.data.gouv.fr/api/resources/${rid}/data/?INSEE_C__exact=29019`);
      const val = Number(d?.data?.[0]?.loypredm2);
      if (Number.isFinite(val) && val > 0) {
        out[`${key}M2`] = Math.round(val * 100) / 100;
      }
    } catch (e) {
      console.warn(`ANIL ${key} skipped:`, e.message);
    }
  }
  return out;
}

async function getBieniciZoneId() {
  const z = await fetchJson('https://res.bienici.com/suggest.json?q=Brest');
  const brest = z.find(x => x.insee_code === '29019');
  return brest?.zoneIds || ['-1076124'];
}

function priceRange(v) {
  if (Array.isArray(v)) return [Number(v[0]) || null, Number(v[1]) || null];
  const n = Number(v);
  return [Number.isFinite(n) && n > 0 ? n : null, Number.isFinite(n) && n > 0 ? n : null];
}

async function getBieniciVefa(zoneIds) {
  const filters = {
    size: 100,
    from: 0,
    filterType: 'buy',
    newProperty: true,
    propertyType: ['flat'],
    minPrice: 180000,
    minArea: 55,
    sortBy: 'relevance',
    sortOrder: 'desc',
    onTheMarket: [true],
    zoneIdsByTypes: { zoneIds }
  };
  const d = await fetchJson(`https://www.bienici.com/realEstateAds.json?filters=${encodeURIComponent(JSON.stringify(filters))}`);
  const ads = (d?.realEstateAds || []).filter(a => a.postalCode === '29200');

  const byProgram = new Map();
  const m2All = [];
  const m2Centre = [];

  for (const a of ads) {
    const [pMin, pMax] = priceRange(a.price);
    const [sMin, sMax] = priceRange(a.surfaceArea);
    const [m2Min, m2Max] = priceRange(a.pricePerSquareMeter);
    if (!pMin || !sMin || sMax < 50) continue;

    const refPrice = pMax || pMin;
    const refSurf = sMax || sMin;
    const m2 = m2Max ? Math.round((m2Min + m2Max) / 2) : Math.round(refPrice / refSurf);
    if (m2 < 2800 || m2 > 7500) continue;

    m2All.push(m2);
    const district = a.district?.name || 'Brest';
    if (/centre|siam|port|saint-martin|saint-michel|capucins|recouvrance|pilier|glacier|jaur/i.test(district)) {
      m2Centre.push(m2);
    }

    const rawName = (a.newPropertyName || a.title || '').trim();
    const key = rawName ? rawName.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim() : a.id;
    if (!rawName || /programme immobilier|programme neuf brest/i.test(rawName)) continue;

    const existing = byProgram.get(key);
    if (!existing || (refPrice > (existing.prixMax || 0))) {
      byProgram.set(key, {
        nom: rawName,
        promoteur: a.agencyName || null,
        secteur: district.replace(/^Brest\s*-\s*/i, ''),
        prixMin: pMin,
        prixMax: pMax,
        surfaceMax: Math.round(refSurf),
        prixM2: m2,
        url: `https://www.bienici.com/annonce/${a.id}`
      });
    }
  }

  const programmes = [...byProgram.values()]
    .sort((a, b) => (b.prixM2 || 0) - (a.prixM2 || 0))
    .slice(0, 15);

  const refList = m2Centre.length >= 4 ? m2Centre : m2All;
  const sorted = [...refList].sort((a, b) => a - b);

  return {
    sampleAds: ads.length,
    medianM2: median(refList),
    medianAllBrestM2: median(m2All),
    minM2: sorted.length ? sorted[Math.floor(sorted.length * 0.15)] : null,
    maxM2: sorted.length ? sorted[Math.floor(sorted.length * 0.85)] : null,
    programmes
  };
}

async function getBieniciAncienAsking(zoneIds) {
  const fetchType = async (propertyType) => {
    const filters = {
      size: 100,
      from: 0,
      filterType: 'buy',
      newProperty: false,
      propertyType: [propertyType],
      minPrice: 150000,
      minArea: 85,
      maxArea: 150,
      sortBy: 'relevance',
      sortOrder: 'desc',
      onTheMarket: [true],
      zoneIdsByTypes: { zoneIds }
    };
    const d = await fetchJson(`https://www.bienici.com/realEstateAds.json?filters=${encodeURIComponent(JSON.stringify(filters))}`);
    const m2s = [];
    for (const a of (d?.realEstateAds || [])) {
      if (a.postalCode !== '29200' || a.adType !== 'buy') continue;
      const p = Number(a.price);
      const s = Number(a.surfaceArea);
      if (p >= 150000 && p <= 900000 && s >= 85 && s <= 150) {
        const m2 = Math.round(p / s);
        if (m2 >= 1200 && m2 <= 7000) m2s.push(m2);
      }
    }
    return { count: m2s.length, medianM2: median(m2s) };
  };

  const [appart, maison] = await Promise.all([fetchType('flat'), fetchType('house')]);
  return { appart85_150: appart, maison85_150: maison };
}

function readDvfTrends() {
  if (!fs.existsSync(DVF_META)) {
    return { latest: { period: '—', appartM2: null, maisonM2: null }, byYear: {} };
  }
  const meta = JSON.parse(fs.readFileSync(DVF_META, 'utf8'));
  const years = (meta.years || []).sort((a, b) => a - b);
  const latestYear = years[years.length - 1];
  const latestStats = meta.stats_by_year?.[latestYear] || {};
  const byYear = {};
  for (const y of years) {
    const st = meta.stats_by_year?.[y];
    if (st) {
      byYear[y] = {
        total: st.total,
        appartM2: st.prixM2MedianAppart,
        maisonM2: st.prixM2MedianMaison
      };
    }
  }
  return {
    latest: {
      period: latestYear === 2026 ? 'DVF 2026 S1' : `DVF ${latestYear}`,
      appartM2: latestStats.prixM2MedianAppart ?? null,
      maisonM2: latestStats.prixM2MedianMaison ?? null
    },
    byYear
  };
}

async function main() {
  console.log('Fetching Brest market benchmarks (DVF, ANIL, Bien\'ici VEFA & Ancien)...');
  const dvf = readDvfTrends();
  const zoneIds = await getBieniciZoneId();
  const [loyers, vefa, asking] = await Promise.all([
    getAnilLoyers(),
    getBieniciVefa(zoneIds),
    getBieniciAncienAsking(zoneIds)
  ]);

  const result = {
    updatedAt: new Date().toISOString(),
    dvfLatest: dvf.latest,
    dvfByYear: dvf.byYear,
    loyers,
    vefa,
    askingAncien: asking
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify(result, null, 2), 'utf8');
  console.log(`Saved ${OUT_FILE}`);
  console.log(JSON.stringify({
    dvfLatest: result.dvfLatest,
    loyers: result.loyers,
    vefaSummary: { medianM2: vefa.medianM2, minM2: vefa.minM2, maxM2: vefa.maxM2, programmesCount: vefa.programmes.length },
    askingAncien: result.askingAncien
  }, null, 2));
}

main().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
