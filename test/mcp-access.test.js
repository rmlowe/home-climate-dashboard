import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import worker from '../src/index.js';

const { privateKey, publicKey } = await generateKeyPair('RS256');
const forgedKey = (await generateKeyPair('RS256')).privateKey;
const jwk = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256', use: 'sig' };
const originalFetch = globalThis.fetch;
const originalCaches = globalThis.caches;
afterEach(() => { globalThis.fetch = originalFetch; globalThis.caches = originalCaches; });
let counter = 0;
function fixture() {
  const env = { MCP_AUTH_MODE: 'access', MCP_ACCESS_TEAM_DOMAIN: `https://test-${++counter}.cloudflareaccess.com`, MCP_ACCESS_AUD: 'expected-app-audience' };
  let keyRequests = 0;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), `${env.MCP_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`);
    keyRequests++;
    return Response.json({ keys: [jwk] });
  };
  return { env, keyRequests: () => keyRequests };
}
async function token(env, changes = {}, key = privateKey, header = {}) {
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: env.MCP_ACCESS_TEAM_DOMAIN, aud: [env.MCP_ACCESS_AUD], sub: 'test-user', iat: now - 10, exp: now + 300, ...changes };
  for (const name of Object.keys(claims)) if (claims[name] === undefined) delete claims[name];
  return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'test-key', ...header }).sign(key);
}
function call(env, assertion, extraHeaders = {}, method = 'tools/list', tool = 'get_current_conditions') {
  return worker.fetch(new Request('http://localhost/mcp', {
    method: 'POST', headers: { Host: 'localhost', 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25',
      ...(assertion ? { 'Cf-Access-Jwt-Assertion': assertion } : {}), ...extraHeaders },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method,
      params: method === 'tools/call' ? { name: tool, arguments: {} } : {} }),
  }), env, { waitUntil(p) { return p; } });
}

test('Access mode accepts signed assertions, discovers the tool and caches public keys', async () => {
  const f = fixture();
  const jwt = await token(f.env);
  for (let i = 0; i < 2; i++) {
    const r = await call(f.env, jwt, { Authorization: 'Bearer oauth:opaque-access-token' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('Cache-Control'), 'private, no-store');
    const body = await r.text();
    assert.match(body, /get_current_conditions/);
    assert.doesNotMatch(body, /test-user|opaque-access-token/);
  }
  assert.equal(f.keyRequests(), 1);
});

test('Access-authorized tool calls reach the shared reading implementation', async () => {
  const f = fixture();
  const keyFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/user/devices')) return keyFetch(url);
    const headers = new Headers(init.headers);
    assert.equal(headers.get('Govee-API-Key'), 'mock-key');
    assert.equal(headers.has('Cf-Access-Jwt-Assertion'), false);
    assert.equal(headers.has('Authorization'), false);
    return Response.json({ code: 200, data: [] });
  };
  globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
  const r = await call({ ...f.env, GOVEE_API_KEY: 'mock-key' }, await token(f.env),
    { Authorization: 'Bearer oauth:opaque-access-token' }, 'tools/call');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /"rooms":\[\]/);
});

test('wrong issuer/audience, expired/future/missing claims, forged signatures and unknown keys are rejected', async (t) => {
  const f = fixture();
  const now = Math.floor(Date.now() / 1000);
  const cases = [
    ['issuer', { iss: 'https://other.cloudflareaccess.com' }],
    ['audience', { aud: 'another-app' }], ['expired', { exp: now - 10 }],
    ['not yet valid', { nbf: now + 300 }], ['future issue', { iat: now + 300 }],
    ['missing expiry', { exp: undefined }], ['missing issued-at', { iat: undefined }],
    ['missing subject', { sub: undefined }], ['empty subject', { sub: '' }],
    ['forged', {}, forgedKey], ['unknown key', {}, privateKey, { kid: 'unknown' }],
  ];
  for (const [name, changes, key, header] of cases) await t.test(name, async () => {
    const r = await call(f.env, await token(f.env, changes, key, header), {}, 'tools/call');
    assert.equal(r.status, 401);
    assert.equal(await r.text(), 'Unauthorized');
  });
});

test('opaque, unsigned and malformed tokens cannot substitute for a verified assertion', async () => {
  const f = fixture();
  for (const value of ['oauth:opaque', 'not-a-jwt', 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyIn0.', 'x'.repeat(16385)]) {
    assert.equal((await call(f.env, value)).status, 401);
  }
  const bearer = 'legacy-token-at-least-32-characters';
  assert.equal((await call({ ...f.env, MCP_AUTH_TOKEN: bearer }, null, { Authorization: `Bearer ${bearer}` })).status, 401);
  assert.equal((await call(f.env, null, { 'Cf-Access-Authenticated-User-Email': 'user@example.com' })).status, 401);
  assert.equal(f.keyRequests(), 0);
});

test('incomplete or invalid config stays disabled, even with a legacy token', async () => {
  const f = fixture();
  for (const change of [
    { MCP_AUTH_MODE: 'disabled' }, { MCP_AUTH_MODE: 'typo' },
    { MCP_ACCESS_AUD: '' }, { MCP_ACCESS_AUD: undefined },
    { MCP_ACCESS_TEAM_DOMAIN: undefined }, { MCP_ACCESS_TEAM_DOMAIN: 'http://test.cloudflareaccess.com' },
    { MCP_ACCESS_TEAM_DOMAIN: 'https://evil.example' },
    { MCP_ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com.evil.example' },
    { MCP_ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com/path' },
  ]) {
    assert.equal((await call({ ...f.env, MCP_AUTH_TOKEN: 'legacy-token-at-least-32-characters', ...change }, null)).status, 404);
  }
  assert.equal(f.keyRequests(), 0);
});

test('key endpoint failure fails closed without leaking errors', async () => {
  const f = fixture();
  globalThis.fetch = async () => { throw new Error('sensitive upstream details'); };
  const r = await call(f.env, await token(f.env));
  assert.equal(r.status, 401);
  assert.equal(await r.text(), 'Unauthorized');
});

test('cross-origin requests remain denied with a valid Access assertion', async () => {
  const f = fixture();
  assert.equal((await call(f.env, await token(f.env), { Origin: 'https://evil.example' })).status, 403);
  assert.equal(f.keyRequests(), 0);
});


test('Project Health can discover and call only collection health', async () => {
  const { env } = fixture();
  const clientId = 'health-client.access';
  const claims = { sub: '', common_name: clientId };
  const jwt = await token(env, claims);
  assert.equal((await call(env, jwt)).status, 401);
  env.MCP_PROJECT_HEALTH_CLIENT_ID = clientId;
  for (const changes of [{ common_name: 'other.access' }, { sub: 'ambiguous' }, { aud: 'wrong' }]) {
    assert.equal((await call(env, await token(env, { ...claims, ...changes }))).status, 401);
  }
  const parse = async response => {
    assert.equal(response.status, 200);
    const body = await response.text();
    const data = body.split('\n').find(line => line.startsWith('data:'));
    return JSON.parse(data ? data.slice(5) : body);
  };
  const user = await token(env);
  const [listed, household] = await Promise.all([call(env, jwt).then(parse), call(env, user).then(parse)]);
  assert.deepEqual(listed.result.tools.map(tool => tool.name), ['get_collection_health']);
  const householdOnly = ['get_current_conditions', 'get_history_summary', 'get_outdoor_comparison',
    'get_history_comparison', 'get_ventilation_guidance'];
  assert.deepEqual(household.result.tools.map(tool => tool.name).sort(),
    [...householdOnly, 'get_collection_health'].sort());
  for (const name of householdOnly) {
    const denied = await parse(await call(env, jwt, {}, 'tools/call', name));
    assert.match(JSON.stringify(denied), /not found|unknown tool|unrecognized tool/i, name);
  }
  env.DB = { prepare: () => ({ bind() { return this; }, async first() { return null; },
    async all() { return { results: [] }; } }) };
  const health = await parse(await call(env, jwt, {}, 'tools/call', 'get_collection_health'));
  assert.equal(health.result.structuredContent.collectionStatus, 'no_data');
});
