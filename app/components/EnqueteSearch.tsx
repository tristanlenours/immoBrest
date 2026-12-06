'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

type Suggestion = { label: string; id: string };

const PRESETS = [
  { label: '34 rue Monge', hint: 'Siam · visité' },
  { label: '23 rue de Glasgow', hint: 'Maison Tristan' },
  { label: '25 rue de Glasgow', hint: 'Calves Promotion' }
];

export default function EnqueteSearch({ initialQuery = '' }: { initialQuery?: string }) {
  const router = useRouter();
  const [query, setQuery] = useState(initialQuery);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setQuery(initialQuery);
    setLoading(false);
  }, [initialQuery]);

  function onChange(val: string) {
    setQuery(val);
    if (timerRef.current) clearTimeout(timerRef.current);
    if (val.trim().length < 3) {
      setSuggestions([]);
      setOpen(false);
      return;
    }
    timerRef.current = setTimeout(async () => {
      try {
        const res = await fetch(
          `https://api-adresse.data.gouv.fr/search/?q=${encodeURIComponent(val)}&citycode=29019&limit=5`
        );
        if (!res.ok) return;
        const data = (await res.json()) as { features?: { properties: { label: string; id: string } }[] };
        const list = (data.features ?? []).map(f => ({ label: f.properties.label, id: f.properties.id }));
        setSuggestions(list);
        setOpen(list.length > 0);
      } catch {
        setSuggestions([]);
      }
    }, 220);
  }

  function submit(target?: string) {
    const q = (target ?? query).trim();
    if (!q) return;
    setOpen(false);
    setLoading(true);
    router.push(`/enquete?q=${encodeURIComponent(q)}`);
  }

  return (
    <div className="space-y-3">
      <form
        onSubmit={e => {
          e.preventDefault();
          submit();
        }}
        className="relative flex gap-2"
      >
        <div className="relative flex-1">
          <input
            type="text"
            value={query}
            onChange={e => onChange(e.target.value)}
            onFocus={() => suggestions.length > 0 && setOpen(true)}
            onBlur={() => setTimeout(() => setOpen(false), 180)}
            placeholder="Ex. 34 rue Monge, 23 rue de Glasgow, 12 rue de Siam..."
            className="input"
            aria-label="Adresse à Brest"
          />
          {open && suggestions.length > 0 && (
            <ul className="absolute left-0 right-0 top-full z-30 mt-1 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-lg dark:border-slate-700 dark:bg-slate-900">
              {suggestions.map(s => (
                <li key={s.id}>
                  <button
                    type="button"
                    onMouseDown={() => {
                      setQuery(s.label);
                      submit(s.label);
                    }}
                    className="w-full px-3 py-2.5 text-left text-sm hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    {s.label}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <button type="submit" disabled={loading || !query.trim()} className="btn-primary shrink-0">
          {loading ? 'Analyse…' : 'Enquêter'}
        </button>
      </form>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-slate-500 dark:text-slate-400">Repères rapides :</span>
        {PRESETS.map(p => (
          <button
            key={p.label}
            type="button"
            onClick={() => {
              setQuery(p.label);
              submit(p.label);
            }}
            className="chip bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            {p.label} <span className="ml-1 opacity-60">({p.hint})</span>
          </button>
        ))}
      </div>
    </div>
  );
}
