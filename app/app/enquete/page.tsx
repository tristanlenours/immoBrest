import Link from 'next/link';
import Nav from '@/components/Nav';
import EnqueteSearch from '@/components/EnqueteSearch';
import { runAddressEnquete } from '@/lib/enquete';
import { formatDate, formatEuro } from '@/lib/listings';
import { getMarketBenchmarks } from '@/lib/benchmarks';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Enquête adresse · ImmoBrest' };

const DPE_COLORS: Record<string, string> = {
  A: 'bg-emerald-600 text-white',
  B: 'bg-emerald-500 text-white',
  C: 'bg-lime-500 text-slate-900',
  D: 'bg-amber-400 text-slate-900',
  E: 'bg-orange-500 text-white',
  F: 'bg-rose-600 text-white',
  G: 'bg-red-700 text-white'
};

export default async function EnquetePage({ searchParams }: { searchParams: { q?: string } }) {
  const q = (searchParams.q || '').trim();
  const [result, benchmarks] = await Promise.all([
    q ? runAddressEnquete(q) : Promise.resolve(null),
    getMarketBenchmarks()
  ]);

  return (
    <>
      <Nav current="/enquete" />
      <main className="mx-auto max-w-5xl space-y-5 px-4 py-6">
        <section className="card p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h1 className="text-xl font-bold tracking-tight">Enquête adresse &amp; parcelle (Brest)</h1>
              <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                Croise en direct <strong>BDNB</strong> (immeuble, copro, SCI/promoteurs), <strong>DVF</strong>,{' '}
                <strong>DPE ADEME</strong>, <strong>PLU (IGN)</strong>, <strong>Sitadel</strong> et <strong>Géorisques</strong>.
              </p>
            </div>
            <Link href="/permis" className="text-sm font-medium text-brand-700 hover:underline dark:text-brand-100">
              Voir tous les permis de construire Brest →
            </Link>
          </div>
          <div className="mt-4">
            <EnqueteSearch initialQuery={q} />
          </div>
        </section>

        {q && !result && (
          <section className="card p-6 text-center">
            <p className="font-semibold">Adresse introuvable sur Brest</p>
            <p className="mt-1 text-sm text-slate-500">
              Vérifie l&apos;orthographe de la rue ou sélectionne une suggestion dans la liste déroulante.
            </p>
          </section>
        )}

        {result && (
          <>
            {/* En-tête synthèse */}
            <section className="card p-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {result.plu.zone && (
                      <span className="chip bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200">
                        PLU {result.plu.zone}
                        {result.plu.maxLevels ? ` · max ${result.plu.maxLevels} niv.` : ''}
                      </span>
                    )}
                    {result.building.anneeConstruction && (
                      <span className="chip bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                        Construit ~{result.building.anneeConstruction}
                      </span>
                    )}
                    {result.building.nbNiveaux && (
                      <span className="chip bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                        {result.building.nbNiveaux} niveaux{result.building.hauteurM ? ` (~${result.building.hauteurM} m)` : ''}
                      </span>
                    )}
                    {result.building.classeDpePrincipale && (
                      <span className={`chip font-bold ${DPE_COLORS[result.building.classeDpePrincipale] || 'bg-slate-200'}`}>
                        DPE immeuble {result.building.classeDpePrincipale}
                      </span>
                    )}
                  </div>
                  <h2 className="mt-2 text-2xl font-bold">{result.address.label}</h2>
                  {result.building.adresses.length > 1 && (
                    <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
                      Double adresse / même bâtiment :{' '}
                      <strong>{result.building.adresses.join(' · ')}</strong>
                    </p>
                  )}
                  <p className="mt-1 text-xs text-slate-500">
                    Parcelles :{' '}
                    {result.building.parcelles.length > 0
                      ? result.building.parcelles
                          .map(p => `${p.idu.slice(-6)}${p.contenanceM2 ? ` (${p.contenanceM2} m²)` : ''}`)
                          .join(', ')
                      : 'non rattachée'}
                    {' · '}
                    <a
                      href={`https://www.google.com/maps/@${result.address.lat},${result.address.lon},18z`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-brand-700 hover:underline dark:text-brand-100"
                    >
                      Google Maps ↗
                    </a>
                    {' · '}
                    <a
                      href={`https://app.dvf.etalab.gouv.fr/?lat=${result.address.lat}&lon=${result.address.lon}&zoom=17`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-brand-700 hover:underline dark:text-brand-100"
                    >
                      Carte DVF Etalab ↗
                    </a>
                  </p>
                </div>

                {/* Repères prix 300m */}
                <div className="grid grid-cols-2 gap-2 text-center">
                  <div className="rounded-xl bg-slate-50 px-3 py-2 dark:bg-slate-800/60">
                    <div className="text-[11px] text-slate-500">Médiane appart (300 m)</div>
                    <div className="text-base font-bold">
                      {result.dvf.radiusMedianAppartM2
                        ? `${result.dvf.radiusMedianAppartM2.toLocaleString('fr-FR')} €/m²`
                        : '—'}
                    </div>
                  </div>
                  <div className="rounded-xl bg-slate-50 px-3 py-2 dark:bg-slate-800/60">
                    <div className="text-[11px] text-slate-500">Médiane maison (300 m)</div>
                    <div className="text-base font-bold">
                      {result.dvf.radiusMedianMaisonM2
                        ? `${result.dvf.radiusMedianMaisonM2.toLocaleString('fr-FR')} €/m²`
                        : '—'}
                    </div>
                  </div>
                </div>
              </div>
            </section>

            {/* Grille Bâtiment + Copro + Propriétaires PM */}
            <div className="grid gap-4 md:grid-cols-2">
              <section className="card p-5">
                <h3 className="font-semibold">Bâtiment &amp; Copropriété (BDNB / RNIC)</h3>
                <dl className="mt-3 divide-y divide-slate-100 text-sm dark:divide-slate-800">
                  <Row label="Usage" value={result.building.usage} />
                  <Row
                    label="Emprise au sol"
                    value={result.building.empriseM2 ? `${result.building.empriseM2} m²` : null}
                  />
                  <Row label="Structure murs" value={result.building.materiauxMur} />
                  <Row
                    label="Logements"
                    value={result.building.nbLogements != null ? String(result.building.nbLogements) : null}
                  />
                  {result.building.copro && (
                    <>
                      <Row
                        label="Copropriété"
                        value={`${result.building.copro.nom}${
                          result.building.copro.immatriculation ? ` (${result.building.copro.immatriculation})` : ''
                        }`}
                      />
                      <Row
                        label="Lots"
                        value={[
                          result.building.copro.nbLotsTotal != null ? `${result.building.copro.nbLotsTotal} total` : null,
                          result.building.copro.nbParkings ? `${result.building.copro.nbParkings} parkings` : null,
                          result.building.copro.nbTertiaire ? `${result.building.copro.nbTertiaire} commerces/bureaux` : null
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      />
                      <Row
                        label="Syndic"
                        value={
                          result.building.copro.syndicNom || result.building.copro.syndicSiret || 'Non renseigné'
                        }
                      />
                    </>
                  )}
                </dl>

                {Object.keys(result.building.dpeDistribution).length > 0 && (
                  <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="text-slate-500">Répartition DPE immeuble :</span>
                    {Object.entries(result.building.dpeDistribution).map(([k, v]) => (
                      <span key={k} className={`chip font-bold ${DPE_COLORS[k] || 'bg-slate-200'}`}>
                        {k} : {v}
                      </span>
                    ))}
                  </div>
                )}
              </section>

              <section className="card p-5">
                <h3 className="font-semibold">Propriétaires personnes morales (SCI / Promoteurs)</h3>
                {result.building.proprietairesPm.length === 0 ? (
                  <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">
                    Aucune personne morale (SCI, SAS, promoteur) détectée sur cette parcelle dans les fichiers fonciers BDNB
                    — bien probablement détenu en nom propre par un particulier.
                  </p>
                ) : (
                  <ul className="mt-3 divide-y divide-slate-100 text-sm dark:divide-slate-800">
                    {result.building.proprietairesPm.map(c => (
                      <li key={c.siren} className="py-2">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <span className="font-semibold">{c.nom}</span>
                          <a
                            href={`https://annuaire-entreprises.data.gouv.fr/entreprise/${c.siren}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-mono text-xs text-brand-700 hover:underline dark:text-brand-100"
                          >
                            SIREN {c.siren} ↗
                          </a>
                        </div>
                        <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                          {[
                            c.activite ? `NAF ${c.activite}` : null,
                            c.dateCreation ? `créée ${c.dateCreation}` : null,
                            c.dirigeant ? `dirigeant : ${c.dirigeant}` : null,
                            c.ville
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                {result.building.bdnbDvfStats && result.building.bdnbDvfStats.nbMutations > 0 && (
                  <div className="mt-4 rounded-xl bg-slate-50 p-3 text-xs dark:bg-slate-800/60">
                    <div className="font-semibold text-slate-700 dark:text-slate-200">
                      Synthèse BDNB historique de l&apos;immeuble ({result.building.bdnbDvfStats.nbMutations} mutations)
                    </div>
                    <div className="mt-1 text-slate-600 dark:text-slate-300">
                      Médian :{' '}
                      <strong>
                        {result.building.bdnbDvfStats.prixM2Median
                          ? `${result.building.bdnbDvfStats.prixM2Median.toLocaleString('fr-FR')} €/m²`
                          : '—'}
                      </strong>
                      {result.building.bdnbDvfStats.prixM2Max && (
                        <> · Max : {result.building.bdnbDvfStats.prixM2Max.toLocaleString('fr-FR')} €/m²</>
                      )}
                      {result.building.bdnbDvfStats.valeurMax && (
                        <> · Vente max : {formatEuro(result.building.bdnbDvfStats.valeurMax)}</>
                      )}
                    </div>
                  </div>
                )}
              </section>
            </div>

            {/* Urbanisme PLU + Potentiel Promoteur */}
            <section className="card p-5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="font-semibold">Urbanisme (PLU Brest Métropole) &amp; Potentiel foncier</h3>
                {result.plu.reglementUrl && (
                  <a
                    href={result.plu.reglementUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-sm font-medium text-brand-700 hover:underline dark:text-brand-100"
                  >
                    Ouvrir le règlement PLU PDF ↗
                  </a>
                )}
              </div>
              <div className="mt-2 flex flex-wrap gap-2 text-sm">
                {result.plu.zoneLong && <span className="font-medium">{result.plu.zoneLong}</span>}
                {result.plu.maxLevelsLabel && (
                  <span className="chip bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                    {result.plu.maxLevelsLabel}
                  </span>
                )}
              </div>
              {result.plu.prescriptions.length > 0 && (
                <ul className="mt-2 list-disc pl-5 text-xs text-slate-600 dark:text-slate-400">
                  {result.plu.prescriptions.map(p => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              )}

              {result.promoterPotential && (
                <div className="mt-4 rounded-xl border border-indigo-200 bg-indigo-50/60 p-4 text-sm dark:border-indigo-900 dark:bg-indigo-950/30">
                  <div className="font-semibold text-indigo-900 dark:text-indigo-200">
                    Estimation indicative « Valeur foncière promoteur » (parcelle seule)
                  </div>
                  <p className="mt-1 text-xs text-indigo-900/80 dark:text-indigo-200/80">
                    Sur {result.promoterPotential.surfaceTerrainM2} m² en zone {result.plu.zone} (gabarit max{' '}
                    {result.promoterPotential.maxLevelsNum} niveaux), la surface de plancher (SDP) théorique se situe autour de{' '}
                    <strong>
                      {result.promoterPotential.estimatedSdpMin}–{result.promoterPotential.estimatedSdpMax} m²
                    </strong>
                    . Sur une base VEFA Brest centre à ~{result.promoterPotential.vefaRefM2.toLocaleString('fr-FR')} €/m² (charge
                    foncière 13–17 %), cela représente un ordre de grandeur de{' '}
                    <strong>
                      {formatEuro(result.promoterPotential.chargeFonciereMin)} à{' '}
                      {formatEuro(result.promoterPotential.chargeFonciereMax)}
                    </strong>{' '}
                    *(hors remembrement avec une parcelle voisine qui augmente fortement la faisabilité technique)*.
                  </p>
                </div>
              )}
            </section>

            {/* Transactions DVF */}
            <section className="card p-5">
              <h3 className="font-semibold">
                Ventes réelles DVF — sur ce bâtiment ({result.dvf.buildingSales.length})
              </h3>
              {result.dvf.buildingSales.length === 0 ? (
                <p className="mt-2 text-sm text-slate-500">Aucune vente résidentielle enregistrée (2021–2026 S1) à cette adresse.</p>
              ) : (
                <DvfTable sales={result.dvf.buildingSales} />
              )}

              {result.dvf.streetSales.length > 0 && (
                <details className="mt-4">
                  <summary className="cursor-pointer text-sm font-medium text-brand-700 hover:underline dark:text-brand-100">
                    Voir les {result.dvf.streetSales.length} dernières ventes dans la même rue ({result.address.street})
                  </summary>
                  <div className="mt-2">
                    <DvfTable sales={result.dvf.streetSales} />
                  </div>
                </details>
              )}
            </section>

            {/* DPE ADEME */}
            <section className="card p-5">
              <h3 className="font-semibold">DPE recensés à cette adresse ({result.dpes.length} — ADEME)</h3>
              {result.dpes.length === 0 ? (
                <p className="mt-2 text-sm text-slate-500">Aucun DPE post-2021 recensé à cette adresse.</p>
              ) : (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="text-xs uppercase text-slate-500">
                      <tr>
                        <th className="py-1 pr-3">Date</th>
                        <th className="py-1 pr-3">DPE / GES</th>
                        <th className="py-1 pr-3 text-right">Surface</th>
                        <th className="py-1 pr-3">Type</th>
                        <th className="py-1 pr-3">Étage</th>
                        <th className="py-1 pr-3">Chauffage</th>
                        <th className="py-1 text-right">Conso</th>
                      </tr>
                    </thead>
                    <tbody>
                      {result.dpes.map(d => (
                        <tr key={d.numero} className="border-t border-slate-100 dark:border-slate-800">
                          <td className="py-1.5 pr-3 whitespace-nowrap">{formatDate(d.date)}</td>
                          <td className="py-1.5 pr-3 whitespace-nowrap">
                            <span className={`chip font-bold ${DPE_COLORS[d.etiquetteDpe] || 'bg-slate-200'}`}>
                              {d.etiquetteDpe}
                            </span>{' '}
                            <span className="text-xs text-slate-500">GES {d.etiquetteGes}</span>
                          </td>
                          <td className="py-1.5 pr-3 text-right whitespace-nowrap">
                            {d.surface ? `${d.surface} m²` : '—'}
                          </td>
                          <td className="py-1.5 pr-3 capitalize">{d.type || '—'}</td>
                          <td className="py-1.5 pr-3">{d.etage != null ? (d.etage === 0 ? 'RDC / n.p.' : `Ét. ${d.etage}`) : '—'}</td>
                          <td className="py-1.5 pr-3">{d.chauffage || '—'}</td>
                          <td className="py-1.5 text-right whitespace-nowrap">
                            {d.consoEp ? `${d.consoEp} kWh/m²` : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Permis de construire Sitadel + Risques */}
            <div className="grid gap-4 md:grid-cols-2">
              <section className="card p-5">
                <h3 className="font-semibold">
                  Permis de construire / démolir dans la rue ({result.permits.street.length} — Sitadel)
                </h3>
                {result.permits.street.length === 0 ? (
                  <p className="mt-2 text-sm text-slate-500">Aucun permis recensé dans cette rue.</p>
                ) : (
                  <ul className="mt-3 divide-y divide-slate-100 text-sm dark:divide-slate-800">
                    {result.permits.street.slice(0, 8).map(p => (
                      <li key={p.num} className="py-2">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="font-medium">
                            {p.kind} · {p.adresse}
                          </span>
                          <span className="text-xs text-slate-500">{p.dateAutorisation ? formatDate(p.dateAutorisation) : '—'}</span>
                        </div>
                        <div className="text-xs text-slate-600 dark:text-slate-400">
                          {p.nbLogementsCrees > 0 ? `${p.nbLogementsCrees} log.` : ''}
                          {p.surfaceCreee > 0 ? ` · ${p.surfaceCreee} m²` : ''}
                          {p.demandeur ? ` · ${p.demandeur}` : ''}
                          {' · '}
                          {p.etatLabel}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                {result.permits.owner.length > 0 && (
                  <div className="mt-4 border-t border-slate-100 pt-3 dark:border-slate-800">
                    <h4 className="text-xs font-semibold uppercase text-slate-500">
                      Autres permis déposés par les propriétaires PM identifiés
                    </h4>
                    <ul className="mt-2 space-y-1.5 text-xs">
                      {result.permits.owner.map(p => (
                        <li key={p.num} className="flex justify-between gap-2">
                          <span>
                            <strong>{p.demandeur}</strong> — {p.adresse} ({p.nbLogementsCrees} log., {p.etatLabel})
                          </span>
                          <span className="shrink-0 text-slate-500">{p.dateAutorisation || ''}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>

              <section className="card p-5">
                <h3 className="font-semibold">Risques naturels &amp; technologiques (Géorisques)</h3>
                <dl className="mt-3 divide-y divide-slate-100 text-sm dark:divide-slate-800">
                  <Row
                    label="Potentiel radon"
                    value={result.risques.radonClasse ? `Classe ${result.risques.radonClasse} / 3` : null}
                  />
                  <Row label="Zone sismique" value={result.risques.sismique} />
                  <Row label="Retrait-gonflement argiles" value={result.risques.argile} />
                </dl>
                {result.risques.risquesMajeurs.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1">
                    {result.risques.risquesMajeurs.slice(0, 8).map(r => (
                      <span key={r} className="chip bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                        {r}
                      </span>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </>
        )}

        {/* Repères marché Brest (DVF 2021-2026 S1 + VEFA neuf + Loyers ANIL) */}
        {benchmarks && (
          <section className="card p-5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="font-semibold">Repères marché Brest (DVF · Neuf VEFA · Loyers)</h2>
              <span className="text-xs text-slate-500">Mis à jour le {formatDate(benchmarks.updatedAt)}</span>
            </div>
            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Kpi
                label="Ancien Appart (DVF récent)"
                value={benchmarks.dvfLatest.appartM2 ? `${benchmarks.dvfLatest.appartM2.toLocaleString('fr-FR')} €/m²` : '—'}
                hint={
                  benchmarks.askingAncien.appart85_150.medianM2
                    ? `${benchmarks.dvfLatest.period} · affiché 85–150 m² : ${benchmarks.askingAncien.appart85_150.medianM2.toLocaleString('fr-FR')} €`
                    : benchmarks.dvfLatest.period
                }
              />
              <Kpi
                label="Ancien Maison (DVF récent)"
                value={benchmarks.dvfLatest.maisonM2 ? `${benchmarks.dvfLatest.maisonM2.toLocaleString('fr-FR')} €/m²` : '—'}
                hint={
                  benchmarks.askingAncien.maison85_150.medianM2
                    ? `${benchmarks.dvfLatest.period} · affiché 85–150 m² : ${benchmarks.askingAncien.maison85_150.medianM2.toLocaleString('fr-FR')} €`
                    : benchmarks.dvfLatest.period
                }
              />
              <Kpi
                label="Neuf VEFA Brest centre"
                value={
                  benchmarks.vefa.medianM2
                    ? `${benchmarks.vefa.medianM2.toLocaleString('fr-FR')} €/m²`
                    : '—'
                }
                hint={
                  benchmarks.vefa.minM2 && benchmarks.vefa.maxM2
                    ? `Fourchette ${benchmarks.vefa.minM2.toLocaleString('fr-FR')}–${benchmarks.vefa.maxM2.toLocaleString('fr-FR')} € (${benchmarks.vefa.programmes.length} prog.)`
                    : 'Programmes recensés'
                }
              />
              <Kpi
                label="Loyer médian Brest (ANIL)"
                value={
                  benchmarks.loyers.appartM2
                    ? `${benchmarks.loyers.appartM2.toFixed(1)} €/m²`
                    : '—'
                }
                hint={
                  benchmarks.loyers.maisonM2
                    ? `Maison : ${benchmarks.loyers.maisonM2.toFixed(1)} €/m²`
                    : 'Carte des loyers ANIL'
                }
              />
            </div>

            {benchmarks.vefa.programmes.length > 0 && (
              <details className="mt-4">
                <summary className="cursor-pointer text-sm font-medium text-brand-700 hover:underline dark:text-brand-100">
                  Voir les {benchmarks.vefa.programmes.length} programmes neufs VEFA relevés sur Brest
                </summary>
                <div className="mt-2 overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="text-xs uppercase text-slate-500">
                      <tr>
                        <th className="py-1 pr-3">Programme / Promoteur</th>
                        <th className="py-1 pr-3">Secteur</th>
                        <th className="py-1 pr-3 text-right">Prix / m² estimé</th>
                        <th className="py-1 text-right">Prix d&apos;appel</th>
                      </tr>
                    </thead>
                    <tbody>
                      {benchmarks.vefa.programmes.map(p => (
                        <tr key={p.nom} className="border-t border-slate-100 dark:border-slate-800">
                          <td className="py-1.5 pr-3">
                            {p.url ? (
                              <a href={p.url} target="_blank" rel="noopener noreferrer" className="font-medium text-brand-700 hover:underline dark:text-brand-100">
                                {p.nom} ↗
                              </a>
                            ) : (
                              <span className="font-medium">{p.nom}</span>
                            )}
                            {p.promoteur && <span className="ml-2 text-xs text-slate-500">{p.promoteur}</span>}
                          </td>
                          <td className="py-1.5 pr-3 text-slate-600 dark:text-slate-400">{p.secteur || 'Brest'}</td>
                          <td className="py-1.5 pr-3 text-right whitespace-nowrap font-medium">
                            {p.prixM2 ? `${p.prixM2.toLocaleString('fr-FR')} €/m²` : '—'}
                          </td>
                          <td className="py-1.5 text-right whitespace-nowrap text-slate-600 dark:text-slate-400">
                            {p.prixMin ? `dès ${formatEuro(p.prixMin)}` : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            )}
          </section>
        )}
      </main>
    </>
  );
}

function Row({ label, value }: { label: string; value: string | null | undefined }) {
  if (!value) return null;
  return (
    <div className="flex justify-between gap-3 py-1.5">
      <dt className="text-slate-500 dark:text-slate-400">{label}</dt>
      <dd className="text-right font-medium">{value}</dd>
    </div>
  );
}

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl bg-slate-50 p-3 dark:bg-slate-800/60">
      <div className="text-xs text-slate-500 dark:text-slate-400">{label}</div>
      <div className="mt-0.5 text-lg font-bold">{value}</div>
      {hint && <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">{hint}</div>}
    </div>
  );
}

function DvfTable({ sales }: { sales: { id: string; date: string; type: string; adresse: string; surface: number | null; surfaceCarrez: number | null; prix: number; prixM2: number | null }[] }) {
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="text-xs uppercase text-slate-500">
          <tr>
            <th className="py-1 pr-3">Date</th>
            <th className="py-1 pr-3">Type</th>
            <th className="py-1 pr-3">Adresse</th>
            <th className="py-1 pr-3 text-right">Surface</th>
            <th className="py-1 pr-3 text-right">Prix</th>
            <th className="py-1 text-right">€/m²</th>
          </tr>
        </thead>
        <tbody>
          {sales.map(s => {
            const surf = s.surfaceCarrez || s.surface;
            return (
              <tr key={s.id} className="border-t border-slate-100 dark:border-slate-800">
                <td className="py-1.5 pr-3 whitespace-nowrap">{formatDate(s.date)}</td>
                <td className="py-1.5 pr-3 whitespace-nowrap">{s.type}</td>
                <td className="py-1.5 pr-3">{s.adresse}</td>
                <td className="py-1.5 pr-3 text-right whitespace-nowrap">
                  {surf ? `${Math.round(surf)} m²` : '—'}
                </td>
                <td className="py-1.5 pr-3 text-right whitespace-nowrap font-medium">{formatEuro(s.prix)}</td>
                <td className="py-1.5 text-right whitespace-nowrap">
                  {s.prixM2 ? s.prixM2.toLocaleString('fr-FR') : '—'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
