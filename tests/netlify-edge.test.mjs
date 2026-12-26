import { test } from 'node:test';
import assert from 'node:assert/strict';
import edge, { config } from '../netlify/edge-functions/homepage.js';

test('all request paths are guarded, with a per-IP rather than a global cap', () => {
  assert.equal(config.path, '/*');
  assert.deepEqual(config.rateLimit, {windowLimit:600, windowSize:60, aggregateBy:['ip','domain']});
});

const base = 'https://example.netlify.app';
const origin = 'https://hcmx1994.github.io';
const context = {
  ip: '192.0.2.1',
  geo: {country:{code:'CN'},subdivision:{code:'BJ'},city:'北京'},
  next(req) { return req || 'summary'; },
};
const check = (path, method = 'GET', headers = {}, ctx = context) =>
  edge(new Request(base+path, {method, headers: {origin,...headers},
    ...(method === 'POST' ? {body:'{"type":"event"}'} : {})}),ctx);

test('HEAD uses the edge location without contacting Umami', () => {
  const response = check('/', 'HEAD');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-homepage-country'), 'CN');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.body, null);
});
test('only the two public routes can reach the app', () => {
  assert.equal(check('/api/homepage-summary'), 'summary');
  for (const path of ['/login','/api/me','/api/homepage-summary?any=1','/api/send/']) {
    assert.equal(check(path).status,404);
  }
  assert.equal(check('/api/homepage-summary','POST').status,404);
  assert.equal(check('/api/send','POST',{origin:'https://other.example'}).status,404);
});
test('preflight does not invoke the server function', () => {
  const response = check('/api/send','OPTIONS');
  assert.equal(response.status,204);
  assert.equal(response.headers.get('access-control-allow-origin'),origin);
  assert.match(response.headers.get('access-control-allow-headers'),/X-Umami-Cache/);
});
test('overwrite untrusted geography, preserve body, never pass through a false location', async () => {
  const headers = {'x-homepage-country':'FR','x-homepage-client-ip':'192.0.2.2'};
  const forward = check('/api/send','POST',headers);
  assert.equal(forward.headers.get('x-homepage-client-ip'),context.ip);
  assert.equal(forward.headers.get('x-homepage-country'),'CN');
  assert.equal(decodeURIComponent(forward.headers.get('x-homepage-city')),'北京');
  assert.deepEqual(await forward.json(),{type:'event'});
  const missing = check('/api/send','POST',headers,{...context,geo:{}});
  assert.equal(missing.headers.get('x-homepage-country'),'');
});
