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

// One SQL statement means totals, countries and cities share one DB snapshot.
// Include unknown places; Umami's standard expanded-metrics endpoint omits them.
// Event types 2 and 5 are custom events and performance events in v3.4.0.
const QUERY = `
with events as materialized (
  select e.session_id, e.visit_id, e.created_at,
    nullif(upper(trim(s.country)), '') as country,
    nullif(trim(s.city), '') as city
  from website_event e
  join website w on w.website_id = e.website_id
  left join session s on s.session_id = e.session_id and s.website_id = e.website_id
  where e.website_id = {{websiteId::uuid}}
    and w.domain = {{domain}} and w.deleted_at is null
    and e.created_at <= {{cutoff}}
    and e.event_type not in (2, 5)
), country_counts as (
  select country, count(distinct visit_id) as visits from events group by country
), city_counts as (
  select country, city, count(distinct visit_id) as visits from events group by country, city
), totals as (
  select count(distinct visit_id) as visits, count(*) as pageviews,
    min(created_at) as started_at,
    count(distinct session_id) filter (
      where created_at >= date_trunc('month', {{cutoff}}::timestamptz at time zone 'Europe/London') at time zone 'Europe/London'
    ) as current_month_visitors
  from events
)
select json_build_object(
  'schema_version', 1,
  'source', 'Umami',
  'website_id', {{websiteId::uuid}},
  'domain', {{domain::text}},
  'captured_at', {{cutoff}}::timestamptz,
  'started_at', totals.started_at,
  'timezone', 'Europe/London',
  'current_month', to_char({{cutoff}}::timestamptz at time zone 'Europe/London', 'YYYY-MM'),
  'current_month_visitors', totals.current_month_visitors,
  'totals', json_build_object('visits', totals.visits, 'pageviews', totals.pageviews),
  'countries', coalesce((select json_agg(json_build_object('code', country, 'visits', visits) order by visits desc, country nulls last) from country_counts), '[]'::json),
  'cities', coalesce((select json_agg(json_build_object('country', country, 'name', city, 'visits', visits) order by visits desc, country nulls last, city nulls last) from city_counts), '[]'::json)
) as summary
from totals
where exists (
  select 1 from website where website_id = {{websiteId::uuid}} and domain = {{domain}} and deleted_at is null
)`;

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
  const rows = await prisma.rawQuery(QUERY, {
    websiteId: SITE_ID, domain: DOMAIN, cutoff: new Date(),
  }, 'homepage-public-summary');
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
