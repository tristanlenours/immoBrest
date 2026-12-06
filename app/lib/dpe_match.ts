import 'server-only';
import quartiers from './quartiers.json';
import type { Listing } from './listings';

export type DpeCandidate = {
  numero: string;
  date: string;
  adresse: string;
  surface: number;
  etiquetteDpe: string;
  etiquetteGes: string;
  type: string;
  annee: number | null;
  chauffage: string | null;
  etage: number | null;
  distanceKm: number | null;
  confidence: 'fort' | 'moyen' | 'faible';
  reasons: string[];
};

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const a =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

// Croise une annonce (surface, type, DPE IA, quartier) avec l'Open Data ADEME DPE
// pour proposer les adresses probables d'un bien dont l'agence ne donne pas l'adresse.
export async function findDpeAddressCandidates(listing: Listing): Promise<DpeCandidate[]> {
  if (!listing.surface || Number(listing.surface) < 20) return [];

  const targetSurf = Number(listing.surface);
  const isHouse = (listing.type || '').toLowerCase().includes('maison');
  const typeBat = isHouse ? 'maison' : 'appartement';
  const minS = Math.max(10, Math.floor((targetSurf - 2.5) * 10) / 10);
  const maxS = Math.ceil((targetSurf + 2.5) * 10) / 10;

  const qs = `code_insee_ban:29019 AND type_batiment:${typeBat} AND surface_habitable_logement:[${minS} TO ${maxS}]`;
  const url = `https://data.ademe.fr/data-fair/api/v1/datasets/dpe03existant/lines?qs=${encodeURIComponent(qs)}&size=100&sort=-date_etablissement_dpe`;

  let results: Record<string, unknown>[] = [];
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'ImmoBrest-DpeMatch/1.0' },
      signal: AbortSignal.timeout(7000),
      next: { revalidate: 3600 }
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { results?: Record<string, unknown>[] };
    results = data.results ?? [];
  } catch {
    return [];
  }

  if (results.length === 0) return [];

  const quartier = quartiers.find(q => q.name === listing.quartier) ?? null;
  const aiDpe = (listing.ai_analysis?.dpe || '').toUpperCase().trim();
  const validAiDpe = /^[A-G]$/.test(aiDpe) ? aiDpe : null;

  const scored: (DpeCandidate & { _score: number })[] = [];
  const seenAddr = new Set<string>();

  for (const r of results) {
    const adresse = String(r.adresse_ban || '').trim();
    if (!adresse) continue;
    const surf = Number(r.surface_habitable_logement || 0);
    const dpe = String(r.etiquette_dpe || '?').toUpperCase();
    const ges = String(r.etiquette_ges || '?').toUpperCase();
    const date = String(r.date_etablissement_dpe || '');

    // Coordonnées depuis _geopoint ("lat,lon")
    let distKm: number | null = null;
    if (quartier && typeof r._geopoint === 'string') {
      const [la, lo] = r._geopoint.split(',').map(Number);
      if (Number.isFinite(la) && Number.isFinite(lo)) {
        distKm = Math.round(haversineKm(quartier.lat, quartier.lon, la, lo) * 100) / 100;
      }
    }

    // Exclure si clairement trop loin du quartier annoncé (> 2.5 km)
    if (quartier && distKm !== null && distKm > Math.max(1.8, quartier.radiusKm * 2.5)) {
      continue;
    }

    const diffSurf = Math.abs(surf - targetSurf);
    let score = 0;
    const reasons: string[] = [];

    if (diffSurf <= 0.6) {
      score += 45;
      reasons.push(`surface quasi identique (${surf} m²)`);
    } else if (diffSurf <= 1.5) {
      score += 25;
      reasons.push(`surface proche (${surf} m²)`);
    } else {
      score += 10;
    }

    if (validAiDpe && dpe === validAiDpe) {
      score += 25;
      reasons.push(`même DPE (${dpe})`);
    } else if (validAiDpe && dpe !== validAiDpe) {
      score -= 15;
    }

    if (quartier && distKm !== null) {
      if (distKm <= quartier.radiusKm) {
        score += 30;
        reasons.push(`dans ${quartier.name} (${Math.round(distKm * 1000)} m)`);
      } else {
        score += 12;
        reasons.push(`à ${distKm} km de ${quartier.name}`);
      }
    }

    // Bonus récence DPE (les DPE récents correspondent souvent aux mises en vente en cours)
    if (date >= '2025-01-01') {
      score += 12;
      reasons.push('DPE récent');
    } else if (date >= '2023-01-01') {
      score += 5;
    }

    const addrKey = `${adresse.toUpperCase()}_${Math.round(surf)}`;
    if (seenAddr.has(addrKey)) continue;
    seenAddr.add(addrKey);

    const confidence: DpeCandidate['confidence'] = score >= 70 ? 'fort' : score >= 45 ? 'moyen' : 'faible';
    scored.push({
      numero: String(r.numero_dpe || ''),
      date,
      adresse,
      surface: surf,
      etiquetteDpe: dpe,
      etiquetteGes: ges,
      type: String(r.type_batiment || typeBat),
      annee: r.annee_construction != null ? Number(r.annee_construction) : null,
      chauffage: (r.type_energie_principale_chauffage as string) || null,
      etage: r.numero_etage_appartement != null ? Number(r.numero_etage_appartement) : null,
      distanceKm: distKm,
      confidence,
      reasons,
      _score: score
    });
  }

  return scored
    .sort((a, b) => b._score - a._score)
    .slice(0, 5)
    .map(({ _score: _, ...rest }) => rest);
}
