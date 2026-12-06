import 'server-only';
import rawData from './market_benchmarks.json';

export type VefaProgramme = {
  nom: string;
  promoteur: string | null;
  secteur: string;
  prixMin: number | null;
  prixMax: number | null;
  surfaceMax: number | null;
  prixM2: number | null;
  url: string | null;
};

export type MarketBenchmarks = {
  updatedAt: string;
  dvfLatest: {
    period: string;
    appartM2: number | null;
    maisonM2: number | null;
  };
  dvfByYear: Record<string, { total: number; appartM2: number | null; maisonM2: number | null }>;
  loyers: {
    appartM2: number | null;
    appart3pM2: number | null;
    maisonM2: number | null;
    source: string;
  };
  vefa: {
    sampleAds: number;
    medianM2: number | null;
    medianAllBrestM2: number | null;
    minM2: number | null;
    maxM2: number | null;
    programmes: VefaProgramme[];
  };
  askingAncien: {
    appart85_150: { count: number; medianM2: number | null };
    maison85_150: { count: number; medianM2: number | null };
  };
};

export async function getMarketBenchmarks(): Promise<MarketBenchmarks | null> {
  return rawData as MarketBenchmarks;
}
