/** Public aggregate-only endpoint for the owner's homepage.
 * Target: Umami v3.4.0 / PostgreSQL. Disabled until explicitly configured.
 * No arbitrary site/date/filter parameters or visitor-level data are exposed.
 */
import prisma from '@/lib/prisma';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const DOMAIN = 'hcmx1994.github.io';
const SITE_ID = process.env.HOMEPAGE_WEBSITE_ID || '';
const ENABLED = process.env.HOMEPAGE_PUBLIC_SUMMARY === '1';
const HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
};

// The collector role has SELECT on the fixed aggregate view only.
// It cannot read the underlying event and session rows.
const QUERY = 'SELECT summary FROM public.home_map_totals';

type Summary = {
  schema_version: number;
  source: string;
  website_id: string;
  domain: string;
  captured_at: string;
  started_at: string | null;
  timezone: string;
  current_month: string;
  current_month_visitors: number;
  totals: {visits: number; pageviews: number};
  countries: {code: string | null; visits: number}[];
  cities: {country: string | null; name: string | null; visits: number}[];
};

let cached: {at: number; body: string} | undefined;
let inFlight: Promise<string> | undefined;

function validateSummary(data: Summary): void {
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  const code = (v: string | null) => v === null || /^[A-Z]{2}$/.test(v);
  if (!data || data.website_id !== SITE_ID || data.domain !== DOMAIN
    || !count(data.totals.visits) || !count(data.totals.pageviews)
    || data.totals.visits > data.totals.pageviews
    || !count(data.current_month_visitors) || data.current_month_visitors > data.totals.visits) {
    throw new Error('Invalid aggregate');
  }
  const countries = new Map<string | null, number>();
  for (const row of data.countries) {
    if (!code(row.code) || !count(row.visits) || countries.has(row.code)) throw new Error('Invalid country');
    countries.set(row.code, row.visits);
  }
  const cities = new Map<string | null, number>();
  const seen = new Set<string>();
  for (const row of data.cities) {
    const key = JSON.stringify([row.country, row.name]);
    if (!code(row.country) || !count(row.visits) || seen.has(key)
      || (row.name !== null && (typeof row.name !== 'string' || row.name.length > 160 || /[\u0000-\u001f]/.test(row.name)))) {
      throw new Error('Invalid city');
    }
    seen.add(key);
    cities.set(row.country, (cities.get(row.country) || 0) + row.visits);
  }
  if ([...countries.values()].reduce((a, b) => a + b, 0) !== data.totals.visits
    || countries.size !== cities.size
    || [...countries].some(([key, visits]) => visits !== cities.get(key))) {
    throw new Error('Geography does not reconcile');
  }
}

async function loadSummary(): Promise<string> {
  const rows = await prisma.rawQuery(QUERY, {}, 'homepage-public-summary');
  const data: Summary = rows?.[0]?.summary;
  validateSummary(data);
  const body = JSON.stringify(data);
  cached = {at: Date.now(), body};
  return body;
}

export async function GET(request: Request) {
  if (!ENABLED || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(SITE_ID)) {
    return new Response('Not configured', {status: 404});
  }
  // Fixed public resource; no query strings that can bypass the CDN cache.
  if (new URL(request.url).search) return new Response('No query parameters supported', {status: 400});
  try {
    let body: string;
    if (cached && Date.now() - cached.at < 60_000) body = cached.body;
    else {
      inFlight ||= loadSummary().finally(() => {inFlight = undefined;});
      body = await inFlight;
    }
    return new Response(body, {headers: {
      ...HEADERS,
      'Cache-Control': 'public, max-age=30, s-maxage=60, stale-while-revalidate=60',
    }});
  } catch (error) {
    // Log a diagnostic category only, never SQL, credentials or visitor data.
    const code = (error as {code?: string})?.code;
    console.error('homepage-summary failed', code && /^P\d{4}$/.test(code) ? code : 'aggregate-validation');
    // The homepage keeps its last verified snapshot instead of replacing it with zero.
    return new Response(JSON.stringify({error: 'Summary temporarily unavailable'}), {
      status: 503, headers: {...HEADERS, 'Cache-Control': 'no-store'},
    });
  }
}
