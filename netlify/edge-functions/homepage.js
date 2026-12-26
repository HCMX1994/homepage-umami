// This deployment is only the public collector and aggregate map, not an admin UI.
const origin = 'https://hcmx1994.github.io';
// Allow for shared university networks. This app serves no page assets.
export const config = {
  path: '/*',
  rateLimit: { windowLimit: 600, windowSize: 60, aggregateBy: ['ip', 'domain'] },
};
const preflight = {
  'Access-Control-Allow-Origin': origin,
  'Access-Control-Allow-Headers': 'Content-Type, X-Umami-Website-Id, X-Umami-Hostname, X-Umami-Cache',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
};

export default function homepage(request, context) {
  const { pathname, search } = new URL(request.url);
  const { method } = request;
  const read = method === 'HEAD' || method === 'GET';
  const geo = context.geo || {};
  const code = geo.country?.code;
  const country = /^[A-Z]{2}$/.test(code) ? code : '';

  // Read-only connectivity check for probes. Never log IPs or write an event.
  if (pathname === '/' && read) {
    return new Response(null, { headers: {
      'Cache-Control': 'no-store',
      'X-Homepage-Country': country || 'unknown',
    } });
  }
  if (pathname === '/api/homepage-summary' && read && !search) {
    return context.next();
  }
  if (pathname !== '/api/send' || search || request.headers.get('origin') !== origin) {
    return new Response(null, { status: 404 });
  }
  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: preflight });
  }
  if (method !== 'POST' || !context.ip) {
    return new Response(null, { status: 400 });
  }

  // Only use Netlify's connection data. Never rely on forwarded client values.
  const headers = new Headers(request.headers);
  headers.set('x-homepage-client-ip', context.ip);
  headers.set('x-homepage-country', country);
  headers.set('x-homepage-region', encodeURIComponent(geo.subdivision?.code || ''));
  headers.set('x-homepage-city', encodeURIComponent(geo.city || ''));
  return context.next(new Request(request, { headers }));
}
