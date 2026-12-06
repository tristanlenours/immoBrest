import 'server-only';

const FALLBACK_PC_RESOURCE = '65a9e264-7a20-46a9-9d98-66becb817bc3';
const FALLBACK_PD_RESOURCE = '8f73cf2d-7bc4-4b5a-b912-718d6991f0a0';

export type SitadelPermit = {
  kind: 'PC' | 'PD';
  num: string;
  etatCode: number | null;
  etatLabel: string;
  dateAutorisation: string | null;
  dateDoc: string | null;
  dateDaact: string | null;
  adresse: string;
  parcelles: string[];
  demandeur: string | null;
  siren: string | null;
  nbLogementsCrees: number;
  nbLogementsDemolis: number;
  surfaceCreee: number;
  surfaceDemolie: number;
};

const ETAT_LABELS: Record<number, string> = {
  1: 'Déposé',
  2: 'Autorisé',
  3: 'Annulé / Caduc',
  4: 'Chantier ouvert',
  5: 'Commencé',
  6: 'Achevé'
};

async function fetchJson<T>(url: string, revalidate = 3600): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'ImmoBrest-App/1.0' },
      signal: AbortSignal.timeout(9000),
      next: { revalidate }
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function resolveSitadelResources(): Promise<{ pcId: string; pdId: string; lastModified: string | null }> {
  type DsResp = { resources?: { id: string; title?: string; format?: string; last_modified?: string }[] };
  const ds = await fetchJson<DsResp>(
    'https://www.data.gouv.fr/api/1/datasets/liste-des-permis-de-construire-et-autres-autorisations-durbanisme/',
    86400
  );
  const resources = ds?.resources ?? [];
  const pc = resources.find(r => /logements/i.test(r.title || '') && /csv/i.test(r.format || ''));
  const pd = resources.find(r => /démolir|demolir/i.test(r.title || '') && /csv/i.test(r.format || ''));
  return {
    pcId: pc?.id || FALLBACK_PC_RESOURCE,
    pdId: pd?.id || FALLBACK_PD_RESOURCE,
    lastModified: pc?.last_modified || null
  };
}

function mapRow(r: Record<string, unknown>, kind: 'PC' | 'PD'): SitadelPermit {
  const parcelles: string[] = [];
  for (let i = 1; i <= 6; i++) {
    const sec = String(r[`SEC_CADASTRE${i}`] ?? '').trim();
    const num = String(r[`NUM_CADASTRE${i}`] ?? '').trim();
    if (sec && num) {
      const code = `${sec} ${num}`;
      if (!parcelles.includes(code)) parcelles.push(code);
    }
  }
  const adrParts = [r.ADR_NUM_TER, r.ADR_TYPEVOIE_TER, r.ADR_LIBVOIE_TER]
    .map(v => String(v ?? '').trim())
    .filter(Boolean);
  const etatCode = r.ETAT_DAU != null ? Number(r.ETAT_DAU) : r.ETAT_PD != null ? Number(r.ETAT_PD) : null;

  return {
    kind,
    num: String(r.NUM_DAU || r.NUM_PAU || r.NUM_PD || ''),
    etatCode,
    etatLabel: etatCode != null && ETAT_LABELS[etatCode] ? ETAT_LABELS[etatCode] : kind === 'PD' ? 'Autorisé' : 'Inconnu',
    dateAutorisation: (r.DATE_REELLE_AUTORISATION as string) || null,
    dateDoc: (r.DATE_REELLE_DOC as string) || null,
    dateDaact: (r.DATE_REELLE_DAACT as string) || null,
    adresse: adrParts.join(' ') || String(r.ADR_LIEUDIT_TER || 'Brest'),
    parcelles,
    demandeur: (r.DENOM_DEM as string) || null,
    siren: (r.SIREN_DEM as string) || null,
    nbLogementsCrees: Number(r.NB_LGT_TOT_CREES || 0),
    nbLogementsDemolis: Number(r.NB_LGT_DEMOLIS || 0),
    surfaceCreee: Number(r.SURF_HAB_CREEE || 0),
    surfaceDemolie: Number(r.SURF_HAB_DEMOLIE || 0)
  };
}

export async function searchSitadelBrest(opts: {
  voie?: string;
  demandeur?: string;
  siren?: string;
  minLogements?: number;
  sinceYear?: number;
  includeDemolir?: boolean;
  limit?: number;
}): Promise<{ permits: SitadelPermit[]; lastModified: string | null }> {
  const { pcId, pdId, lastModified } = await resolveSitadelResources();
  const limit = opts.limit ?? 50;

  const pcParams = new URLSearchParams({
    COMM__exact: '29019',
    page_size: String(limit),
    DATE_REELLE_AUTORISATION__sort: 'desc'
  });
  if (opts.voie) pcParams.set('ADR_LIBVOIE_TER__contains', opts.voie.toUpperCase());
  if (opts.demandeur) pcParams.set('DENOM_DEM__contains', opts.demandeur.toUpperCase());
  if (opts.siren) pcParams.set('SIREN_DEM__exact', opts.siren);
  if (opts.minLogements && opts.minLogements > 0) {
    pcParams.set('NB_LGT_TOT_CREES__greater', String(opts.minLogements - 1));
  }
  if (opts.sinceYear) {
    pcParams.set('DATE_REELLE_AUTORISATION__greater', `${opts.sinceYear - 1}-12-31`);
  }

  type TabularResp = { data?: Record<string, unknown>[] };
  const requests: Promise<TabularResp | null>[] = [
    fetchJson<TabularResp>(`https://tabular-api.data.gouv.fr/api/resources/${pcId}/data/?${pcParams.toString()}`, 3600)
  ];

  if (opts.includeDemolir) {
    const pdParams = new URLSearchParams({
      COMM__exact: '29019',
      page_size: String(Math.min(limit, 30)),
      DATE_REELLE_AUTORISATION__sort: 'desc'
    });
    if (opts.voie) pdParams.set('ADR_LIBVOIE_TER__contains', opts.voie.toUpperCase());
    if (opts.demandeur) pdParams.set('DENOM_DEM__contains', opts.demandeur.toUpperCase());
    if (opts.siren) pdParams.set('SIREN_DEM__exact', opts.siren);
    if (opts.sinceYear) pdParams.set('DATE_REELLE_AUTORISATION__greater', `${opts.sinceYear - 1}-12-31`);
    requests.push(
      fetchJson<TabularResp>(`https://tabular-api.data.gouv.fr/api/resources/${pdId}/data/?${pdParams.toString()}`, 3600)
    );
  }

  const [pcData, pdData] = await Promise.all(requests);
  const permits: SitadelPermit[] = [
    ...(pcData?.data ?? []).map(r => mapRow(r, 'PC')),
    ...(pdData?.data ?? []).map(r => mapRow(r, 'PD'))
  ];

  permits.sort((a, b) => (b.dateAutorisation || '').localeCompare(a.dateAutorisation || ''));
  return { permits, lastModified };
}

export async function getPermitsForAddress(streetName: string, sirens: string[] = []): Promise<{
  streetPermits: SitadelPermit[];
  ownerPermits: SitadelPermit[];
}> {
  // Extraire le mot-clé principal de la rue (ex: "Rue de Glasgow" -> "GLASGOW")
  const cleaned = streetName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/^(rue|avenue|boulevard|place|impasse|allee|cours|quai|square|passage)\s+(de\s+la\s+|de\s+l'|des\s+|du\s+|de\s+|d')?/i, '')
    .trim()
    .toUpperCase();

  const tasks: Promise<{ permits: SitadelPermit[] }>[] = [
    cleaned.length >= 3
      ? searchSitadelBrest({ voie: cleaned, includeDemolir: true, limit: 25 })
      : Promise.resolve({ permits: [] })
  ];

  const uniqueSirens = [...new Set(sirens)].slice(0, 3);
  for (const s of uniqueSirens) {
    tasks.push(searchSitadelBrest({ siren: s, includeDemolir: true, limit: 15 }));
  }

  const [streetRes, ...ownerResults] = await Promise.all(tasks);
  const seenOwner = new Set<string>();
  const ownerPermits: SitadelPermit[] = [];
  for (const res of ownerResults) {
    for (const p of res.permits) {
      if (!seenOwner.has(p.num)) {
        seenOwner.add(p.num);
        ownerPermits.push(p);
      }
    }
  }

  return {
    streetPermits: streetRes.permits,
    ownerPermits
  };
}
