import Link from 'next/link';
import Nav from '@/components/Nav';
import { searchSitadelBrest } from '@/lib/sitadel';
import { formatDate } from '@/lib/listings';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Permis de construire · ImmoBrest' };

export default async function PermisPage({
  searchParams
}: {
  searchParams: { q?: string; dem?: string; min?: string; year?: string; pd?: string };
}) {
  const voie = (searchParams.q || '').trim();
  const demandeur = (searchParams.dem || '').trim();
  const minLogements = Number(searchParams.min ?? '3') || 0;
  const sinceYear = Number(searchParams.year ?? '2024') || 2024;
  const includeDemolir = searchParams.pd === '1';

  const { permits, lastModified } = await searchSitadelBrest({
    voie: voie || undefined,
    demandeur: demandeur || undefined,
    minLogements: minLogements > 0 ? minLogements : undefined,
    sinceYear,
    includeDemolir,
    limit: 60
  });

  const totalLogements = permits.reduce((sum, p) => sum + p.nbLogementsCrees, 0);

  return (
    <>
      <Nav current="/permis" />
      <main className="mx-auto max-w-5xl space-y-5 px-4 py-6">
        <section className="card p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h1 className="text-xl font-bold tracking-tight">Veille Permis de construire — Brest (Sitadel)</h1>
              <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                Autorisations d&apos;urbanisme officielles (SDES / data.gouv.fr). Permet de repérer les programmes neufs,
                les promoteurs actifs et les futurs immeubles dans tes rues cibles.
              </p>
            </div>
            {lastModified && (
              <span className="text-xs text-slate-500">Base Sitadel au {formatDate(lastModified)}</span>
            )}
          </div>

          <form method="get" action="/permis" className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            <input
              type="text"
              name="q"
              defaultValue={voie}
              placeholder="Rue (ex. GLASGOW, SIAM...)"
              className="input"
            />
            <input
              type="text"
              name="dem"
              defaultValue={demandeur}
              placeholder="Promoteur (ex. CALVES, BOUYGUES...)"
              className="input"
            />
            <select name="min" defaultValue={String(minLogements)} className="input">
              <option value="0">Tous (dès 1 log.)</option>
              <option value="3">Collectifs (≥ 3 log.)</option>
              <option value="10">Programmes (≥ 10 log.)</option>
              <option value="30">Grands projets (≥ 30 log.)</option>
            </select>
            <select name="year" defaultValue={String(sinceYear)} className="input">
              <option value="2026">Depuis 2026</option>
              <option value="2025">Depuis 2025</option>
              <option value="2024">Depuis 2024</option>
              <option value="2021">Depuis 2021</option>
            </select>
            <div className="flex items-center gap-2">
              <label className="flex cursor-pointer items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
                <input type="checkbox" name="pd" value="1" defaultChecked={includeDemolir} />
                + Démolir
              </label>
              <button type="submit" className="btn-primary flex-1">
                Filtrer
              </button>
            </div>
          </form>

          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
            <span className="text-slate-500">Filtres rapides :</span>
            <Link href="/permis?min=10&year=2025" className="chip bg-slate-100 hover:bg-slate-200 dark:bg-slate-800">
              Gros programmes 2025–2026
            </Link>
            <Link href="/permis?q=GLASGOW&min=0&year=2021&pd=1" className="chip bg-slate-100 hover:bg-slate-200 dark:bg-slate-800">
              Rue de Glasgow
            </Link>
            <Link href="/permis?dem=CALVES&min=0&year=2021&pd=1" className="chip bg-slate-100 hover:bg-slate-200 dark:bg-slate-800">
              Calves Promotion
            </Link>
            <Link href="/permis?q=SIAM&min=0&year=2021&pd=1" className="chip bg-slate-100 hover:bg-slate-200 dark:bg-slate-800">
              Rue de Siam
            </Link>
          </div>
        </section>

        <section className="card p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="font-semibold">
              {permits.length} autorisation{permits.length > 1 ? 's' : ''} trouvée{permits.length > 1 ? 's' : ''}
            </h2>
            <span className="text-xs text-slate-500">
              Total logements créés : <strong>{totalLogements.toLocaleString('fr-FR')}</strong>
            </span>
          </div>

          {permits.length === 0 ? (
            <p className="mt-4 text-sm text-slate-500">Aucun permis ne correspond à ces critères.</p>
          ) : (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs uppercase text-slate-500">
                  <tr>
                    <th className="py-1.5 pr-3">Autorisation</th>
                    <th className="py-1.5 pr-3">Adresse &amp; Parcelle</th>
                    <th className="py-1.5 pr-3">Demandeur</th>
                    <th className="py-1.5 pr-3 text-right">Logements</th>
                    <th className="py-1.5 pr-3 text-right">Surface</th>
                    <th className="py-1.5 pr-3">État</th>
                    <th className="py-1.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {permits.map(p => (
                    <tr key={`${p.kind}-${p.num}`} className="border-t border-slate-100 dark:border-slate-800">
                      <td className="py-2 pr-3 whitespace-nowrap">
                        <span
                          className={`chip mr-1.5 font-mono text-[11px] ${
                            p.kind === 'PD'
                              ? 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-200'
                              : 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200'
                          }`}
                        >
                          {p.kind}
                        </span>
                        <span className="text-xs text-slate-600 dark:text-slate-300">
                          {p.dateAutorisation ? formatDate(p.dateAutorisation) : '—'}
                        </span>
                      </td>
                      <td className="py-2 pr-3">
                        <div className="font-medium">{p.adresse}</div>
                        {p.parcelles.length > 0 && (
                          <div className="text-[11px] text-slate-500">Parcelles : {p.parcelles.join(', ')}</div>
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        <div>{p.demandeur || <span className="text-slate-400">Particulier</span>}</div>
                        {p.siren && (
                          <a
                            href={`https://annuaire-entreprises.data.gouv.fr/entreprise/${p.siren}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-mono text-[11px] text-brand-700 hover:underline dark:text-brand-100"
                          >
                            {p.siren} ↗
                          </a>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-right whitespace-nowrap font-semibold">
                        {p.nbLogementsCrees > 0 ? p.nbLogementsCrees : '—'}
                      </td>
                      <td className="py-2 pr-3 text-right whitespace-nowrap text-slate-600 dark:text-slate-300">
                        {p.surfaceCreee > 0 ? `${p.surfaceCreee.toLocaleString('fr-FR')} m²` : '—'}
                      </td>
                      <td className="py-2 pr-3 whitespace-nowrap">
                        <span className="chip bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                          {p.etatLabel}
                        </span>
                      </td>
                      <td className="py-2 text-right whitespace-nowrap">
                        <Link
                          href={`/enquete?q=${encodeURIComponent(p.adresse)}`}
                          className="text-xs font-medium text-brand-700 hover:underline dark:text-brand-100"
                        >
                          Enquêter →
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </main>
    </>
  );
}
