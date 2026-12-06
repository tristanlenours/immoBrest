import 'server-only';
import { db } from './supabase';
import { getPermitsForAddress, type SitadelPermit } from './sitadel';
import { getMarketBenchmarks } from './benchmarks';

export type EnqueteCompany = {
  siren: string;
  nom: string;
  activite: string | null;
  dateCreation: string | null;
  ville: string | null;
  dirigeant: string | null;
};

export type EnqueteDpe = {
  numero: string;
  date: string;
  etiquetteDpe: string;
  etiquetteGes: string;
  surface: number | null;
  type: string | null;
  annee: number | null;
  periode: string | null;
  chauffage: string | null;
  etage: number | null;
  consoEp: number | null;
  adresse: string;
};

export type EnqueteDvfSale = {
  id: string;
  date: string;
  type: string;
  adresse: string;
  prix: number;
  surface: number | null;
  surfaceCarrez: number | null;
  pieces: number | null;
  prixM2: number | null;
  nbLots: number | null;
};

export type EnqueteResult = {
  query: string;
  address: {
    label: string;
    banId: string;
    housenumber: string | null;
    street: string;
    postcode: string;
    lat: number;
    lon: number;
  };
  building: {
    batimentGroupeId: string | null;
    adresses: string[];
    parcelles: { idu: string; contenanceM2: number | null }[];
    anneeConstruction: number | null;
    nbNiveaux: number | null;
    hauteurM: number | null;
    empriseM2: number | null;
    nbLogements: number | null;
    usage: string | null;
    materiauxMur: string | null;
    classeDpePrincipale: string | null;
    dpeDistribution: Record<string, number>;
    copro: {
      nom: string;
      immatriculation: string | null;
      nbLogements: number | null;
      nbParkings: number | null;
      nbTertiaire: number | null;
      nbLotsTotal: number | null;
      syndicSiret: string | null;
      syndicNom: string | null;
    } | null;
    proprietairesPm: EnqueteCompany[];
    bdnbDvfStats: {
      nbMutations: number;
      prixM2Median: number | null;
      prixM2Min: number | null;
      prixM2Max: number | null;
      valeurMax: number | null;
    } | null;
  };
  plu: {
    zone: string | null;
    zoneLong: string | null;
    maxLevels: string | null;
    maxLevelsLabel: string | null;
    prescriptions: string[];
    reglementUrl: string | null;
  };
  dpes: EnqueteDpe[];
  dvf: {
    buildingSales: EnqueteDvfSale[];
    streetSales: EnqueteDvfSale[];
    radiusMedianAppartM2: number | null;
    radiusMedianMaisonM2: number | null;
    radiusSampleCount: number;
  };
  permits: {
    street: SitadelPermit[];
    owner: SitadelPermit[];
  };
  risques: {
    radonClasse: string | null;
    sismique: string | null;
    argile: string | null;
    risquesMajeurs: string[];
  };
  promoterPotential: {
    surfaceTerrainM2: number;
    maxLevelsNum: number;
    estimatedSdpMin: number;
    estimatedSdpMax: number;
    chargeFonciereMin: number;
    chargeFonciereMax: number;
    vefaRefM2: number;
  } | null;
};

async function fetchJson<T>(url: string, timeoutMs = 8000): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'ImmoBrest-Enquete/1.0' },
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store'
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const a =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

function median(values: number[]): number | null {
  const valid = values.filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!valid.length) return null;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 ? valid[mid] : Math.round((valid[mid - 1] + valid[mid]) / 2);
}

async function resolveCompany(sirenOrSiret: string): Promise<EnqueteCompany | null> {
  type EntResp = {
    results?: {
      siren?: string;
      nom_complet?: string;
      activite_principale?: string;
      date_creation?: string;
      siege?: { libelle_commune?: string };
      dirigeants?: { nom?: string; prenoms?: string; denomination?: string }[];
    }[];
  };
  const data = await fetchJson<EntResp>(
    `https://recherche-entreprises.api.gouv.fr/search?q=${encodeURIComponent(sirenOrSiret)}&per_page=1`,
    5000
  );
  const r = data?.results?.[0];
  if (!r) return null;
  const d = r.dirigeants?.[0];
  const dirigeant = d ? (d.denomination || [d.prenoms, d.nom].filter(Boolean).join(' ') || null) : null;
  return {
    siren: r.siren || sirenOrSiret.slice(0, 9),
    nom: r.nom_complet || sirenOrSiret,
    activite: r.activite_principale || null,
    dateCreation: r.date_creation || null,
    ville: r.siege?.libelle_commune || null,
    dirigeant
  };
}

function normalizeAddr(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\b29200\b|\bBREST\b/g, '')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

export async function runAddressEnquete(rawQuery: string): Promise<EnqueteResult | null> {
  const query = rawQuery.trim();
  if (!query) return null;

  // 1. Géocodage BAN sur Brest (29019)
  type BanResp = {
    features?: {
      geometry: { coordinates: [number, number] };
      properties: {
        label: string;
        id: string;
        housenumber?: string;
        street?: string;
        name?: string;
        postcode?: string;
      };
    }[];
  };
  const ban = await fetchJson<BanResp>(
    `https://api-adresse.data.gouv.fr/search/?q=${encodeURIComponent(query)}&citycode=29019&limit=1`
  );
  const feat = ban?.features?.[0];
  if (!feat) return null;

  const [lon, lat] = feat.geometry.coordinates;
  const banId = feat.properties.id;
  const street = feat.properties.street || feat.properties.name || query;
  const housenumber = feat.properties.housenumber || null;

  const geomPt = encodeURIComponent(JSON.stringify({ type: 'Point', coordinates: [lon, lat] }));
  const dLat = 0.0003;
  const dLon = 0.00045;
  const poly = encodeURIComponent(
    JSON.stringify({
      type: 'Polygon',
      coordinates: [[
        [lon - dLon, lat - dLat],
        [lon + dLon, lat - dLat],
        [lon + dLon, lat + dLat],
        [lon - dLon, lat + dLat],
        [lon - dLon, lat - dLat]
      ]]
    })
  );

  // 2. Requêtes parallèles : BDNB rel, GPU PLU, Cadastre, Géorisques, DPE BAN
  type BdnbRel = { batiment_groupe_id: string; libelle_adresse?: string }[];
  type GeoFeatures = { features?: { properties: Record<string, unknown> }[] };
  type AdemeResp = { results?: Record<string, unknown>[] };

  const [bdnbRel, gpuZone, gpuPresc, cadastre, radon, sismique, risques, dpeMain] = await Promise.all([
    fetchJson<BdnbRel>(
      `https://api.bdnb.io/v1/bdnb/donnees/rel_batiment_groupe_adresse?code_departement_insee=eq.29&cle_interop_adr=eq.${encodeURIComponent(banId)}`
    ),
    fetchJson<GeoFeatures>(`https://apicarto.ign.fr/api/gpu/zone-urba?geom=${geomPt}`),
    fetchJson<GeoFeatures>(`https://apicarto.ign.fr/api/gpu/prescription-surf?geom=${geomPt}`),
    fetchJson<GeoFeatures>(`https://apicarto.ign.fr/api/cadastre/parcelle?geom=${poly}`),
    fetchJson<{ data?: { classe_potentiel?: string }[] }>(`https://georisques.gouv.fr/api/v1/radon?code_insee=29019`),
    fetchJson<{ data?: { zone_sismicite?: string }[] }>(`https://georisques.gouv.fr/api/v1/zonage_sismique?code_insee=29019`),
    fetchJson<{ data?: { risques_detail?: { libelle_risque_long?: string }[] }[] }>(
      `https://georisques.gouv.fr/api/v1/gaspar/risques?latlon=${lon},${lat}&rayon=200`
    ),
    fetchJson<AdemeResp>(
      `https://data.ademe.fr/data-fair/api/v1/datasets/dpe03existant/lines?qs=${encodeURIComponent(`identifiant_ban:"${banId}"`)}&size=50`
    )
  ]);

  const bgId = bdnbRel?.[0]?.batiment_groupe_id ?? null;

  // 3. Détails BDNB si bâtiment identifié
  type BdnbComplet = Record<string, unknown>[];
  const [bdnbCompletArr, bdnbRncArr, bdnbFfoArr, bdnbDvfArr] = bgId
    ? await Promise.all([
        fetchJson<BdnbComplet>(
          `https://api.bdnb.io/v1/bdnb/donnees/batiment_groupe_complet?code_departement_insee=eq.29&batiment_groupe_id=eq.${encodeURIComponent(bgId)}`
        ),
        fetchJson<BdnbComplet>(
          `https://api.bdnb.io/v1/bdnb/donnees/batiment_groupe_rnc?code_departement_insee=eq.29&batiment_groupe_id=eq.${encodeURIComponent(bgId)}`
        ),
        fetchJson<BdnbComplet>(
          `https://api.bdnb.io/v1/bdnb/donnees/batiment_groupe_ffo_bat?code_departement_insee=eq.29&batiment_groupe_id=eq.${encodeURIComponent(bgId)}`
        ),
        fetchJson<BdnbComplet>(
          `https://api.bdnb.io/v1/bdnb/donnees/batiment_groupe_dvf_open_statistique?code_departement_insee=eq.29&batiment_groupe_id=eq.${encodeURIComponent(bgId)}`
        )
      ])
    : [null, null, null, null];

  const bc = bdnbCompletArr?.[0] ?? null;
  const rnc = bdnbRncArr?.[0] ?? null;
  const ffo = bdnbFfoArr?.[0] ?? null;
  const bDvf = bdnbDvfArr?.[0] ?? null;

  // Parcelles avec surface cadastrale
  const cadMap = new Map<string, number>();
  for (const pf of cadastre?.features ?? []) {
    const idu = String(pf.properties.idu || '');
    const cont = Number(pf.properties.contenance || 0);
    if (idu && cont > 0) cadMap.set(idu, cont);
  }
  const bdnbParcelles = ((bc?.l_parcelle_id as string[]) || []).map(idu => ({
    idu,
    contenanceM2: cadMap.get(idu) ?? null
  }));

  // Double adresse éventuelle (ex: 34 rue Monge + 13 rue de Siam)
  const buildingAdrs = ((bc?.l_libelle_adr as string[]) || [feat.properties.label]).filter(Boolean);
  const otherBanIds = ((bc?.l_cle_interop_adr as string[]) || []).filter(id => id && id !== banId);

  // Résoudre syndic + propriétaires personnes morales + DPE adresses secondaires + Sitadel + DVF Supabase en parallèle
  const ownerSirens = ((bc?.l_siren as string[]) || []).slice(0, 6);
  const ownerNames = (bc?.l_denomination_proprietaire as string[]) || [];
  const syndicSiret = ((rnc?.l_siret as string[]) || [])[0] ?? null;

  const since2y = new Date();
  since2y.setFullYear(since2y.getFullYear() - 2);

  const [syndicInfo, ownerInfos, extraDpes, permits, dvfRowsRes] = await Promise.all([
    syndicSiret ? resolveCompany(syndicSiret) : Promise.resolve(null),
    Promise.all(
      ownerSirens.map(async (siren, idx) => {
        const info = await resolveCompany(siren);
        return (
          info || {
            siren,
            nom: ownerNames[idx] || siren,
            activite: null,
            dateCreation: null,
            ville: null,
            dirigeant: null
          }
        );
      })
    ),
    Promise.all(
      otherBanIds.slice(0, 2).map(id =>
        fetchJson<AdemeResp>(
          `https://data.ademe.fr/data-fair/api/v1/datasets/dpe03existant/lines?qs=${encodeURIComponent(`identifiant_ban:"${id}"`)}&size=30`
        )
      )
    ),
    getPermitsForAddress(street, ownerSirens),
    db()
      .from('immo_dvf_sales')
      .select('id, sale_date, type, adresse, prix, surface, surface_carrez, pieces, lat, lon, nb_lots, prix_m2')
      .gte('sale_date', '2021-01-01')
      .order('sale_date', { ascending: false })
  ]);

  // Fusionner les DPE (dédupliqués par numéro)
  const dpeSeen = new Set<string>();
  const dpes: EnqueteDpe[] = [];
  for (const resp of [dpeMain, ...extraDpes]) {
    for (const x of resp?.results ?? []) {
      const num = String(x.numero_dpe || '');
      if (!num || dpeSeen.has(num)) continue;
      dpeSeen.add(num);
      dpes.push({
        numero: num,
        date: String(x.date_etablissement_dpe || ''),
        etiquetteDpe: String(x.etiquette_dpe || '?'),
        etiquetteGes: String(x.etiquette_ges || '?'),
        surface: x.surface_habitable_logement != null ? Number(x.surface_habitable_logement) : null,
        type: (x.type_batiment as string) || null,
        annee: x.annee_construction != null ? Number(x.annee_construction) : null,
        periode: (x.periode_construction as string) || null,
        chauffage: (x.type_energie_principale_chauffage as string) || null,
        etage: x.numero_etage_appartement != null ? Number(x.numero_etage_appartement) : null,
        consoEp: x.conso_5_usages_par_m2_ep != null ? Math.round(Number(x.conso_5_usages_par_m2_ep)) : null,
        adresse: String(x.adresse_ban || feat.properties.label)
      });
    }
  }
  dpes.sort((a, b) => b.date.localeCompare(a.date));

  // Traitement DVF depuis Supabase
  type DbSale = {
    id: string;
    sale_date: string;
    type: string | null;
    adresse: string | null;
    prix: number | null;
    surface: number | null;
    surface_carrez: number | null;
    pieces: number | null;
    lat: number | null;
    lon: number | null;
    nb_lots: number | null;
    prix_m2: number | null;
  };
  const allSales = ((dvfRowsRes.data ?? []) as DbSale[]);
  const targetAddrs = new Set(buildingAdrs.map(normalizeAddr));
  const streetKey = normalizeAddr(street).replace(/^(RUE|AVENUE|BOULEVARD|PLACE|IMPASSE|ALLEE|QUAI|COURS)\s+/, '');

  const toSale = (s: DbSale): EnqueteDvfSale => ({
    id: s.id,
    date: s.sale_date,
    type: s.type || 'Inconnu',
    adresse: s.adresse || 'Brest',
    prix: s.prix ?? 0,
    surface: s.surface != null ? Number(s.surface) : null,
    surfaceCarrez: s.surface_carrez != null ? Number(s.surface_carrez) : null,
    pieces: s.pieces ?? null,
    prixM2: s.prix_m2 != null ? Number(s.prix_m2) : null,
    nbLots: s.nb_lots ?? null
  });

  const buildingSales: EnqueteDvfSale[] = [];
  const streetSales: EnqueteDvfSale[] = [];
  const nearAppartsM2: number[] = [];
  const nearMaisonsM2: number[] = [];
  const since2yStr = since2y.toISOString().slice(0, 10);

  for (const s of allSales) {
    const norm = normalizeAddr(s.adresse || '');
    const distKm = s.lat && s.lon ? haversineKm(lat, lon, s.lat, s.lon) : 99;
    const isSameBuilding = targetAddrs.has(norm) || (distKm <= 0.02 && housenumber && norm.startsWith(housenumber + ' '));

    if (isSameBuilding) {
      buildingSales.push(toSale(s));
    }
    if (streetKey.length >= 3 && norm.includes(streetKey)) {
      streetSales.push(toSale(s));
    }
    if (distKm <= 0.3 && s.sale_date >= since2yStr && s.prix_m2 && s.prix_m2 > 500 && s.prix_m2 < 15000) {
      if (s.type === 'Appartement') nearAppartsM2.push(Number(s.prix_m2));
      if (s.type === 'Maison') nearMaisonsM2.push(Number(s.prix_m2));
    }
  }

  // PLU parsing
  const zProps = gpuZone?.features?.[0]?.properties;
  const prescList = (gpuPresc?.features ?? []).map(p => ({
    libelle: String(p.properties.libelle || ''),
    txt: String(p.properties.txt || '')
  }));
  const levelPresc = prescList.find(p => /nombre maximum de niveaux|hauteur/i.test(p.libelle));

  // Distribution DPE bâtiment (BDNB)
  const dpeDist: Record<string, number> = {};
  for (const letter of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) {
    const count = Number(bc?.[`nb_classe_bilan_dpe_${letter}`] || 0);
    if (count > 0) dpeDist[letter.toUpperCase()] = count;
  }

  // Simulateur indicatif potentiel promoteur (si terrain connu en zone U avec hauteur max PLU)
  const totalTerrainM2 = bdnbParcelles.reduce((acc, p) => acc + (p.contenanceM2 || 0), 0);
  const maxLevelsMatch = (levelPresc?.txt || levelPresc?.libelle || '').match(/(\d+)/);
  const maxLevelsNum = maxLevelsMatch ? parseInt(maxLevelsMatch[1], 10) : null;
  const hasAttique = /attique|comble/i.test(levelPresc?.libelle || levelPresc?.txt || '');
  const isZoneU = String(zProps?.typezone || '').startsWith('U');

  let promoterPotential: EnqueteResult['promoterPotential'] = null;
  if (isZoneU && totalTerrainM2 >= 80 && maxLevelsNum && maxLevelsNum >= 3) {
    const bm = await getMarketBenchmarks();
    const effectiveLevels = maxLevelsNum + (hasAttique ? 0.5 : 0);
    const vefaRefM2 = bm?.vefa.medianM2 || 4200;
    const sdpMin = Math.round(totalTerrainM2 * 0.45 * effectiveLevels);
    const sdpMax = Math.round(totalTerrainM2 * 0.62 * effectiveLevels);
    promoterPotential = {
      surfaceTerrainM2: totalTerrainM2,
      maxLevelsNum,
      estimatedSdpMin: sdpMin,
      estimatedSdpMax: sdpMax,
      chargeFonciereMin: Math.round((sdpMin * vefaRefM2 * 0.13) / 1000) * 1000,
      chargeFonciereMax: Math.round((sdpMax * vefaRefM2 * 0.17) / 1000) * 1000,
      vefaRefM2
    };
  }

  return {
    query,
    address: {
      label: feat.properties.label,
      banId,
      housenumber,
      street,
      postcode: feat.properties.postcode || '29200',
      lat,
      lon
    },
    building: {
      batimentGroupeId: bgId,
      adresses: buildingAdrs,
      parcelles: bdnbParcelles,
      anneeConstruction: ffo?.annee_construction ? Number(ffo.annee_construction) : (dpes[0]?.annee ?? null),
      nbNiveaux: ffo?.nb_niveau ? Number(ffo.nb_niveau) : null,
      hauteurM: bc?.hauteur_mean != null ? Math.round(Number(bc.hauteur_mean)) : null,
      empriseM2: bc?.s_geom_groupe != null ? Math.round(Number(bc.s_geom_groupe)) : null,
      nbLogements: rnc?.nb_log != null ? Number(rnc.nb_log) : ffo?.nb_log != null ? Number(ffo.nb_log) : null,
      usage: (ffo?.usage_niveau_1_txt as string) || null,
      materiauxMur: (bc?.materiaux_structure_mur_exterieur as string) || null,
      classeDpePrincipale: (bc?.classe_bilan_dpe as string) || null,
      dpeDistribution: dpeDist,
      copro: rnc
        ? {
            nom: ((rnc.l_nom_copro as string[]) || [])[0] || 'Copropriété immatriculée',
            immatriculation: (rnc.numero_immat_principal as string) || null,
            nbLogements: rnc.nb_log != null ? Number(rnc.nb_log) : null,
            nbParkings: rnc.nb_lot_garpark != null ? Number(rnc.nb_lot_garpark) : null,
            nbTertiaire: rnc.nb_lot_tertiaire != null ? Number(rnc.nb_lot_tertiaire) : null,
            nbLotsTotal: rnc.nb_lot_tot != null ? Math.round(Number(rnc.nb_lot_tot)) : null,
            syndicSiret,
            syndicNom: syndicInfo?.nom || null
          }
        : null,
      proprietairesPm: ownerInfos,
      bdnbDvfStats: bDvf
        ? {
            nbMutations: Number(bDvf.nb_mutation || 0),
            prixM2Median: bDvf.prix_m2_local_median != null ? Math.round(Number(bDvf.prix_m2_local_median)) : null,
            prixM2Min: bDvf.prix_m2_local_min != null ? Math.round(Number(bDvf.prix_m2_local_min)) : null,
            prixM2Max: bDvf.prix_m2_local_max != null ? Math.round(Number(bDvf.prix_m2_local_max)) : null,
            valeurMax: bDvf.valeur_fonciere_max != null ? Math.round(Number(bDvf.valeur_fonciere_max)) : null
          }
        : null
    },
    plu: {
      zone: (zProps?.libelle as string) || null,
      zoneLong: (zProps?.libelong as string) || null,
      maxLevels: levelPresc?.txt || null,
      maxLevelsLabel: levelPresc?.libelle || null,
      prescriptions: prescList.map(p => p.libelle).filter(Boolean),
      reglementUrl: (zProps?.urlfic as string) || null
    },
    dpes,
    dvf: {
      buildingSales,
      streetSales: streetSales.slice(0, 20),
      radiusMedianAppartM2: median(nearAppartsM2),
      radiusMedianMaisonM2: median(nearMaisonsM2),
      radiusSampleCount: nearAppartsM2.length + nearMaisonsM2.length
    },
    permits: {
      street: permits.streetPermits,
      owner: permits.ownerPermits
    },
    risques: {
      radonClasse: radon?.data?.[0]?.classe_potentiel || (bc?.alea_radon as string) || null,
      sismique: sismique?.data?.[0]?.zone_sismicite || (bc?.alea_sismique as string) || null,
      argile: (bc?.alea_argile as string) || 'Nul / non exposé',
      risquesMajeurs: (risques?.data?.[0]?.risques_detail || [])
        .map(r => r.libelle_risque_long || '')
        .filter(Boolean)
    },
    promoterPotential
  };
}
