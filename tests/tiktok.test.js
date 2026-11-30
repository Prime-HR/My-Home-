/* Tests for /api/tiktok/* against a fake TikTok. Run: node --test tests/ */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

process.env.TIKTOK_CLIENT_KEY = 'test-key';
process.env.TIKTOK_CLIENT_SECRET = 'test-secret';
delete process.env.TIKTOK_REDIRECT_URI;
delete process.env.SESSION_SECRET;

const handler = require('../api/tiktok/[action].js');
const tt = require('../api/_lib/tiktok.js');

const CREATOR = {
  creator_nickname: 'AI For Ghana', creator_username: 'aiforghana',
  privacy_level_options: ['FOLLOWER_OF_CREATOR', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'],
  comment_disabled: false, duet_disabled: true, stitch_disabled: false, max_video_post_duration_sec: 600,
};

let calls = [];
let fake = {};

function reply(status, json) {
  return { ok: status >= 200 && status < 300, status, json: async () => json };
}

global.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const body = opts.body instanceof URLSearchParams ? Object.fromEntries(opts.body)
    : typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body;
  calls.push({ url: u.origin + u.pathname, method: opts.method || 'GET', headers: opts.headers || {}, body });
  const key = u.origin + u.pathname;
  if (fake[key]) return fake[key](body, opts);
  if (key === 'https://open.tiktokapis.com/v2/oauth/token/') {
    if (body.grant_type === 'authorization_code' && body.code === 'good-code') {
      return reply(200, { access_token: 'at-1', refresh_token: 'rt-1', open_id: 'oid', scope: tt.SCOPES,
        expires_in: 7200, refresh_expires_in: 15552000, token_type: 'Bearer' });
    }
    if (body.grant_type === 'refresh_token' && body.refresh_token === 'rt-1') {
      return reply(200, { access_token: 'at-2', refresh_token: 'rt-2', open_id: 'oid', scope: tt.SCOPES,
        expires_in: 7200, refresh_expires_in: 15552000 });
    }
    return reply(400, { error: 'invalid_grant', error_description: 'Authorization code is expired.' });
  }
  if (key === 'https://open.tiktokapis.com/v2/user/info/') {
    return reply(200, { data: { user: { open_id: 'oid', display_name: 'AI For Ghana', avatar_url: 'https://x/a.jpg' } },
      error: { code: 'ok' } });
  }
  if (key === 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/') {
    return reply(200, { data: CREATOR, error: { code: 'ok' } });
  }
  if (key === 'https://open.tiktokapis.com/v2/post/publish/video/init/'
      || key === 'https://open.tiktokapis.com/v2/post/publish/inbox/video/init/') {
    return reply(200, { data: { publish_id: 'v_pub_1', upload_url: 'https://open-upload.tiktokapis.com/video/?upload_id=1' },
      error: { code: 'ok' } });
  }
  if (key === 'https://open.tiktokapis.com/v2/post/publish/status/fetch/') {
    return reply(200, { data: { status: 'PUBLISH_COMPLETE' }, error: { code: 'ok' } });
  }
  if (key === 'https://open.tiktokapis.com/v2/oauth/revoke/') return reply(200, {});
  if (u.hostname.endsWith('tiktokapis.com') && opts.method === 'PUT') return { ok: true, status: 201, json: async () => ({}) };
  throw new Error('unexpected fetch ' + url);
};

function request(method, action, { body, headers = {}, cookies = {}, raw } = {}) {
  const payload = raw !== undefined ? raw : body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
  const req = Readable.from(payload.length ? [payload] : []);
  req.method = method;
  req.url = '/api/tiktok/' + action;
  req.query = { action };
  const cookie = Object.entries(cookies).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
  req.headers = { host: 'www.raufhusein.site', ...(cookie ? { cookie } : {}), ...headers };
  return req;
}

async function run(method, action, opts) {
  const headers = {};
  const res = {
    statusCode: 200,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    getHeader(k) { return headers[k.toLowerCase()]; },
    end(b) { this.body = b; this.done = true; },
  };
  await handler(request(method, action, opts), res);
  const setCookies = [].concat(headers['set-cookie'] || []);
  const jar = {};
  for (const c of setCookies) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    jar[pair.slice(0, i)] = decodeURIComponent(pair.slice(i + 1));
  }
  let json = null;
  try { json = res.body ? JSON.parse(res.body) : null; } catch (e) { /* redirect */ }
  return { status: res.statusCode, headers, json, setCookies, jar };
}

function sessionCookie(overrides = {}) {
  const cfg = tt.config();
  const s = { ...tt.sessionFromTokens({ access_token: 'at-1', refresh_token: 'rt-1', open_id: 'oid', scope: tt.SCOPES,
    expires_in: 7200, refresh_expires_in: 15552000 }), ...overrides };
  return tt.seal(s, cfg.sessionKey);
}

test.beforeEach(() => { calls = []; fake = {}; });

test('login sends the visitor to TikTok with the right settings and a state cookie', async () => {
  const r = await run('GET', 'login');
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.location);
  assert.equal(loc.origin + loc.pathname, 'https://www.tiktok.com/v2/auth/authorize/');
  assert.equal(loc.searchParams.get('client_key'), 'test-key');
  assert.equal(loc.searchParams.get('scope'), 'user.info.basic,video.publish,video.upload');
  assert.equal(loc.searchParams.get('response_type'), 'code');
  assert.equal(loc.searchParams.get('redirect_uri'), 'https://www.raufhusein.site/tiktok-tool');
  assert.match(loc.searchParams.get('state'), /^[0-9a-f]{32}$/);
  assert.equal(r.jar.tt_state, loc.searchParams.get('state'));
  assert.match(r.setCookies[0], /HttpOnly; Secure; SameSite=Lax; Max-Age=600/);
});

test('callback refuses a missing or wrong state', async () => {
  let r = await run('POST', 'callback', { body: { code: 'good-code', state: 'abc' } });
  assert.equal(r.status, 400); assert.equal(r.json.code, 'bad_state');
  r = await run('POST', 'callback', { body: { code: 'good-code', state: 'abc' }, cookies: { tt_state: 'xyz' } });
  assert.equal(r.status, 400); assert.equal(r.json.code, 'bad_state');
  assert.equal(calls.length, 0, 'no token request was made');
});

test('callback swaps the code on the server and stores an encrypted session', async () => {
  const r = await run('POST', 'callback', { body: { code: 'good-code', state: 's1' }, cookies: { tt_state: 's1' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.connected, true);
  assert.equal(r.json.user.display_name, 'AI For Ghana');
  const tok = calls.find(c => c.url.endsWith('/v2/oauth/token/'));
  assert.deepEqual(tok.body, { client_key: 'test-key', client_secret: 'test-secret', code: 'good-code',
    grant_type: 'authorization_code', redirect_uri: 'https://www.raufhusein.site/tiktok-tool' });
  assert.equal(tok.headers['Content-Type'], 'application/x-www-form-urlencoded');
  const sealed = r.jar.tt_session;
  assert.ok(sealed && !sealed.includes('at-1'), 'the token is not readable in the cookie');
  assert.equal(tt.unseal(sealed, tt.config().sessionKey).access_token, 'at-1');
  assert.equal(r.jar.tt_state, '', 'state cookie cleared');
  assert.ok(!JSON.stringify(r.json).includes('at-1'), 'the token never goes to the browser');
});

test('callback reports a code TikTok rejects', async () => {
  const r = await run('POST', 'callback', { body: { code: 'old-code', state: 's1' }, cookies: { tt_state: 's1' } });
  assert.equal(r.status, 401);
  assert.match(r.json.error, /Authorization code is expired/);
});

test('me: signed out, signed in, and an expired token is refreshed', async () => {
  let r = await run('GET', 'me');
  assert.deepEqual(r.json, { ok: true, connected: false });
  r = await run('GET', 'me', { cookies: { tt_session: sessionCookie() } });
  assert.equal(r.json.connected, true);
  assert.equal(calls.filter(c => c.url.endsWith('/oauth/token/')).length, 0);
  r = await run('GET', 'me', { cookies: { tt_session: sessionCookie({ expires_at: Date.now() - 1000 }) } });
  assert.equal(r.json.connected, true);
  const refresh = calls.find(c => c.url.endsWith('/oauth/token/'));
  assert.equal(refresh.body.grant_type, 'refresh_token');
  assert.equal(tt.unseal(r.jar.tt_session, tt.config().sessionKey).refresh_token, 'rt-2', 'the new refresh token is kept');
  assert.equal(calls.filter(c => c.url.endsWith('/user/info/')).pop().headers.Authorization, 'Bearer at-2');
});

test('me: a tampered cookie or an expired refresh token means signed out', async () => {
  let r = await run('GET', 'me', { cookies: { tt_session: 'garbage' } });
  assert.equal(r.json.connected, false);
  r = await run('GET', 'me', { cookies: { tt_session: sessionCookie({ expires_at: 0, refresh_expires_at: Date.now() - 1 }) } });
  assert.equal(r.json.connected, false);
  assert.equal(r.jar.tt_session, '', 'the dead session is cleared');
});

test('creator info comes from TikTok', async () => {
  const r = await run('POST', 'creator', { body: {}, cookies: { tt_session: sessionCookie() } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.creator, CREATOR);
  const c = calls[0];
  assert.equal(c.headers['Content-Type'], 'application/json; charset=UTF-8');
  assert.equal(c.headers.Authorization, 'Bearer at-1');
});

test('posting actions need a sign-in', async () => {
  for (const a of ['creator', 'init', 'status', 'upload']) {
    const r = await run('POST', a, { body: {} });
    assert.equal(r.status, 401, a);
    assert.equal(r.json.code, 'not_signed_in');
  }
});

test('direct post: privacy is required and must be one of the creator options', async () => {
  const cookies = { tt_session: sessionCookie() };
  let r = await run('POST', 'init', { cookies, body: { mode: 'direct', video_size: 1000, post: { title: 'x' } } });
  assert.equal(r.status, 400); assert.equal(r.json.code, 'privacy_missing');
  r = await run('POST', 'init', { cookies, body: { mode: 'direct', video_size: 1000, post: { privacy_level: 'PUBLIC_TO_EVERYONE' } } });
  assert.equal(r.status, 400); assert.equal(r.json.code, 'privacy_level_option_mismatch');
  assert.ok(!calls.some(c => c.url.endsWith('/video/init/')), 'nothing was sent to TikTok');
});

test('direct post: commercial content rules', async () => {
  const cookies = { tt_session: sessionCookie() };
  let r = await run('POST', 'init', { cookies, body: { mode: 'direct', video_size: 1000,
    post: { privacy_level: 'SELF_ONLY', disclose: true } } });
  assert.equal(r.json.code, 'disclosure_missing');
  r = await run('POST', 'init', { cookies, body: { mode: 'direct', video_size: 1000,
    post: { privacy_level: 'SELF_ONLY', disclose: true, brand_content_toggle: true } } });
  assert.equal(r.json.code, 'branded_private');
});

test('direct post: sends the right post_info and chunk plan', async () => {
  const cookies = { tt_session: sessionCookie() };
  const r = await run('POST', 'init', { cookies, body: { mode: 'direct', video_size: 150000123, post: {
    title: 'AI is like a market woman #AIForGhana', privacy_level: 'SELF_ONLY',
    allow_comment: true, allow_duet: true, allow_stitch: false, is_aigc: true } } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const init = calls.find(c => c.url.endsWith('/v2/post/publish/video/init/'));
  assert.deepEqual(init.body.post_info, {
    title: 'AI is like a market woman #AIForGhana', privacy_level: 'SELF_ONLY',
    disable_comment: false, disable_duet: true /* the creator turned duet off */, disable_stitch: true,
    brand_content_toggle: false, brand_organic_toggle: false, is_aigc: true });
  assert.deepEqual(init.body.source_info, { source: 'FILE_UPLOAD', video_size: 150000123, chunk_size: 10000000,
    total_chunk_count: 15 });
  assert.equal(r.json.publish_id, 'v_pub_1');
  assert.equal(r.json.ranges.length, 15);
  assert.deepEqual(r.json.ranges[0], [0, 9999999]);
  assert.deepEqual(r.json.ranges[14], [140000000, 150000122]);
});

test('draft (inbox) upload uses the inbox endpoint with no post_info', async () => {
  const r = await run('POST', 'init', { cookies: { tt_session: sessionCookie() }, body: { mode: 'draft', video_size: 4194304 } });
  assert.equal(r.status, 200);
  const init = calls.find(c => c.url.endsWith('/v2/post/publish/inbox/video/init/'));
  assert.deepEqual(init.body, { source_info: { source: 'FILE_UPLOAD', video_size: 4194304, chunk_size: 4194304, total_chunk_count: 1 } });
  assert.ok(!calls.some(c => c.url.endsWith('creator_info/query/')));
});

test('chunk plan follows TikTok rules for every size', () => {
  assert.throws(() => tt.chunkPlan(0));
  assert.throws(() => tt.chunkPlan(5 * 1024 ** 3));
  for (const size of [1, 4194304, 5242880, 64000000, 64000001, 99999999, 150000123, 4 * 1024 ** 3]) {
    const p = tt.chunkPlan(size);
    const ranges = tt.chunkRanges(p);
    assert.equal(p.total_chunk_count, ranges.length);
    assert.ok(p.total_chunk_count >= 1 && p.total_chunk_count <= 1000, 'count ' + size);
    assert.equal(p.total_chunk_count, Math.floor(size / p.chunk_size), 'count is size / chunk rounded down');
    assert.equal(ranges[0][0], 0);
    assert.equal(ranges[ranges.length - 1][1], size - 1);
    for (let i = 1; i < ranges.length; i++) assert.equal(ranges[i][0], ranges[i - 1][1] + 1, 'no gaps');
    if (p.total_chunk_count > 1) {
      assert.ok(p.chunk_size >= 5 * 1024 * 1024 && p.chunk_size <= 64000000);
      const last = ranges[ranges.length - 1];
      assert.ok(last[1] - last[0] + 1 <= 128000000, 'final piece at most 128 MB');
    } else {
      assert.ok(size <= 64000000);
    }
  }
});

test('TikTok errors come back in plain words', async () => {
  fake['https://open.tiktokapis.com/v2/post/publish/video/init/'] = () => reply(403,
    { error: { code: 'unaudited_client_can_only_post_to_private_accounts', message: 'x' } });
  const r = await run('POST', 'init', { cookies: { tt_session: sessionCookie() }, body: { mode: 'direct', video_size: 1000,
    post: { privacy_level: 'SELF_ONLY' } } });
  assert.equal(r.status, 403);
  assert.match(r.json.error, /PRIVATE TikTok account/);
});

test('status asks TikTok about the right publish_id', async () => {
  const r = await run('POST', 'status', { cookies: { tt_session: sessionCookie() }, body: { publish_id: 'v_pub_1' } });
  assert.equal(r.json.status.status, 'PUBLISH_COMPLETE');
  assert.deepEqual(calls[0].body, { publish_id: 'v_pub_1' });
});

test('upload fallback only ever forwards to TikTok', async () => {
  const cookies = { tt_session: sessionCookie() };
  const raw = Buffer.from('videobytes');
  const base = { 'content-type': 'application/octet-stream', 'x-content-range': 'bytes 0-9/10', 'x-video-type': 'video/mp4' };
  let r = await run('POST', 'upload', { cookies, raw, headers: { ...base, 'x-upload-url': 'https://evil.example.com/x' } });
  assert.equal(r.json.code, 'bad_upload_url');
  r = await run('POST', 'upload', { cookies, raw, headers: { ...base, 'x-upload-url': 'http://open-upload.tiktokapis.com/x' } });
  assert.equal(r.json.code, 'bad_upload_url');
  r = await run('POST', 'upload', { cookies, raw, headers: { ...base, 'x-upload-url': 'https://open-upload.tiktokapis.com/video/?upload_id=1' } });
  assert.equal(r.status, 200); assert.equal(r.json.upload_status, 201);
  const put = calls.find(c => c.method === 'PUT');
  assert.equal(put.headers['Content-Range'], 'bytes 0-9/10');
  assert.equal(put.headers['Content-Type'], 'video/mp4');
});

test('other websites cannot call it; wrong methods and unknown actions are refused', async () => {
  let r = await run('POST', 'logout', { body: {}, headers: { origin: 'https://evil.example.com' } });
  assert.equal(r.status, 403);
  r = await run('POST', 'logout', { body: {}, headers: { origin: 'https://www.raufhusein.site' } });
  assert.equal(r.status, 200);
  r = await run('GET', 'init');
  assert.equal(r.status, 405);
  r = await run('POST', 'login', { body: {} });
  assert.equal(r.status, 405);
  r = await run('GET', 'nothing');
  assert.equal(r.status, 404);
  r = await run('GET', 'constructor');
  assert.equal(r.status, 404);
});

test('logout revokes the token and clears the cookie', async () => {
  const r = await run('POST', 'logout', { body: {}, cookies: { tt_session: sessionCookie() } });
  assert.equal(r.json.connected, false);
  assert.equal(r.jar.tt_session, '');
  assert.equal(calls.find(c => c.url.endsWith('/oauth/revoke/')).body.token, 'at-1');
});

test('missing secrets give a clear setup message', async () => {
  const key = process.env.TIKTOK_CLIENT_KEY;
  delete process.env.TIKTOK_CLIENT_KEY;
  try {
    const r = await run('GET', 'me');
    assert.equal(r.status, 500);
    assert.equal(r.json.code, 'not_configured');
  } finally {
    process.env.TIKTOK_CLIENT_KEY = key;
  }
});

test('Vercel-parsed bodies work too (req.body already an object or a Buffer)', async () => {
  const headers = {};
  const res = { statusCode: 200, setHeader(k, v) { headers[k.toLowerCase()] = v; }, getHeader(k) { return headers[k.toLowerCase()]; },
    end(b) { this.body = b; } };
  const req = request('POST', 'status', { cookies: { tt_session: sessionCookie() } });
  req.body = { publish_id: 'v_pub_9' };
  await handler(req, res);
  assert.equal(JSON.parse(res.body).status.status, 'PUBLISH_COMPLETE');
  assert.deepEqual(calls[0].body, { publish_id: 'v_pub_9' });
});
