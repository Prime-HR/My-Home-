/*
 * /api/tiktok/<action>  — the server side of raufhusein.site/tiktok-tool
 *
 *   GET  login     start "Sign in with TikTok" (redirects to TikTok)
 *   POST callback  { code, state }  finish sign-in, set the encrypted session cookie
 *   GET  me        who is signed in (refreshes the token when needed)
 *   POST creator   the creator's posting options (TikTok creator_info)
 *   POST init      { mode: "direct" | "draft", video_size, post }  start an upload, returns upload_url + chunk plan
 *   POST upload    small-file fallback: forwards one chunk (max 4 MB) to TikTok's upload_url.
 *                  The page sends it as application/octet-stream (so Vercel hands us the raw bytes);
 *                  the real video type travels in the X-Video-Type header.
 *   POST status    { publish_id }  post progress
 *   POST logout    revoke the token and forget the session
 */
'use strict';

const crypto = require('crypto');
const tt = require('../_lib/tiktok');

const PROXY_MAX = 4 * 1024 * 1024;               // Vercel accepts request bodies up to ~4.5 MB

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

function fail(res, err) {
  const status = err instanceof tt.TikTokError ? err.status : 500;
  const message = err instanceof tt.TikTokError ? err.message : 'Something went wrong on the server. Please try again.';
  if (!(err instanceof tt.TikTokError)) console.error('tiktok api error', err);
  send(res, status, { ok: false, error: message, code: err.code || 'error' });
}

function actionOf(req) {
  if (req.query && req.query.action) return String(req.query.action);
  const m = String(req.url || '').match(/\/api\/tiktok\/([a-z-]+)/i);
  return m ? m[1] : '';
}

async function rawBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body);
  if (req.body && typeof req.body === 'object') return Buffer.from(JSON.stringify(req.body));
  const parts = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > PROXY_MAX + 1024) throw new tt.TikTokError('That piece of the video is too big to send this way.', 413, 'too_big');
    parts.push(c);
  }
  return Buffer.concat(parts);
}

async function jsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  const raw = await rawBody(req);
  if (!raw.length) return {};
  try { return JSON.parse(raw.toString('utf8')); } catch (e) { throw new tt.TikTokError('Bad request.', 400, 'bad_json'); }
}

/* Only this website may call the POST actions (blocks other sites from posting with a visitor's cookie). */
function sameSite(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  try { return new URL(origin).host === host; } catch (e) { return false; }
}

async function session(req, res, cfg) {
  const raw = tt.parseCookies(req)[tt.SESSION_COOKIE];
  const s = raw ? tt.unseal(raw, cfg.sessionKey) : null;
  if (!s || !s.access_token) throw new tt.TikTokError('Please sign in with TikTok first.', 401, 'not_signed_in');
  if (Date.now() < s.expires_at - 5 * 60 * 1000) return s;
  if (!s.refresh_token || Date.now() >= s.refresh_expires_at) {
    tt.clearSession(res);
    throw new tt.TikTokError('Your TikTok sign-in has expired. Please sign in again.', 401, 'not_signed_in');
  }
  try {
    const fresh = tt.sessionFromTokens(await tt.refreshTokens(cfg, s.refresh_token));
    tt.saveSession(res, cfg, fresh);              // TikTok returns a new refresh token every time: keep it
    return fresh;
  } catch (e) {
    tt.clearSession(res);
    throw new tt.TikTokError('Your TikTok sign-in has expired. Please sign in again.', 401, 'not_signed_in');
  }
}

const actions = {
  async login(req, res, cfg) {
    const state = crypto.randomBytes(16).toString('hex');
    tt.addCookie(res, tt.cookie(tt.STATE_COOKIE, state, 600));
    const url = tt.AUTH_URL + '?' + new URLSearchParams({
      client_key: cfg.key, scope: tt.SCOPES, response_type: 'code', redirect_uri: cfg.redirect, state,
    }).toString();
    res.statusCode = 302;
    res.setHeader('Location', url);
    res.setHeader('Cache-Control', 'no-store');
    res.end();
  },

  async callback(req, res, cfg) {
    const { code, state } = await jsonBody(req);
    const expected = tt.parseCookies(req)[tt.STATE_COOKIE];
    tt.addCookie(res, tt.cookie(tt.STATE_COOKIE, '', 0));
    if (!code) throw new tt.TikTokError('TikTok did not send a sign-in code.', 400, 'no_code');
    if (!expected || !state || String(state) !== expected) {
      throw new tt.TikTokError('The sign-in link expired or came from somewhere else. Please press "Sign in with TikTok" again.',
        400, 'bad_state');
    }
    const tokens = await tt.exchangeCode(cfg, String(code));
    const s = tt.sessionFromTokens(tokens);
    tt.saveSession(res, cfg, s);
    let user = {};
    try { user = await tt.userInfo(s.access_token); } catch (e) { /* the page asks again via /me */ }
    send(res, 200, { ok: true, connected: true, user, scope: s.scope });
  },

  async me(req, res, cfg) {
    let s;
    try { s = await session(req, res, cfg); } catch (e) {
      if (e.code === 'not_signed_in') return send(res, 200, { ok: true, connected: false });
      throw e;
    }
    const user = await tt.userInfo(s.access_token);
    send(res, 200, { ok: true, connected: true, user, scope: s.scope });
  },

  async creator(req, res, cfg) {
    const s = await session(req, res, cfg);
    send(res, 200, { ok: true, creator: await tt.api('/v2/post/publish/creator_info/query/', s.access_token, {}) });
  },

  async init(req, res, cfg) {
    const s = await session(req, res, cfg);
    const b = await jsonBody(req);
    const plan = tt.chunkPlan(b.video_size);
    const source_info = { source: 'FILE_UPLOAD', ...plan };
    let data;
    if (b.mode === 'draft') {
      data = await tt.api('/v2/post/publish/inbox/video/init/', s.access_token, { source_info });
    } else if (b.mode === 'direct') {
      // Always check against the creator's options as TikTok has them right now.
      const creator = await tt.api('/v2/post/publish/creator_info/query/', s.access_token, {});
      const post_info = tt.checkPost(b.post, creator);
      data = await tt.api('/v2/post/publish/video/init/', s.access_token, { post_info, source_info });
    } else {
      throw new tt.TikTokError('Choose "Post now" or "Send to my TikTok inbox".', 400, 'bad_mode');
    }
    if (!data.publish_id || !data.upload_url) throw new tt.TikTokError('TikTok did not return an upload address. Please try again.', 502);
    send(res, 200, { ok: true, publish_id: data.publish_id, upload_url: data.upload_url, ...plan,
      ranges: tt.chunkRanges(plan) });
  },

  async upload(req, res, cfg) {
    await session(req, res, cfg);
    const target = String(req.headers['x-upload-url'] || '');
    let u;
    try { u = new URL(target); } catch (e) { throw new tt.TikTokError('Bad upload address.', 400, 'bad_upload_url'); }
    if (u.protocol !== 'https:' || !/(^|\.)tiktokapis\.com$/i.test(u.hostname)) {
      throw new tt.TikTokError('Bad upload address.', 400, 'bad_upload_url');   // only ever forward to TikTok
    }
    const range = String(req.headers['x-content-range'] || '');
    if (!/^bytes \d+-\d+\/\d+$/.test(range)) throw new tt.TikTokError('Bad upload range.', 400, 'bad_range');
    const type = String(req.headers['x-video-type'] || 'video/mp4');
    if (!['video/mp4', 'video/quicktime', 'video/webm'].includes(type)) {
      throw new tt.TikTokError('TikTok accepts MP4, MOV or WebM videos.', 400, 'bad_type');
    }
    const body = await rawBody(req);
    if (body.length > PROXY_MAX) throw new tt.TikTokError('That piece of the video is too big to send this way.', 413, 'too_big');
    let r;
    try {
      r = await fetch(u.toString(), { method: 'PUT', headers: { 'Content-Type': type, 'Content-Range': range,
        'Content-Length': String(body.length) }, body });
    } catch (e) {
      throw new tt.TikTokError('Could not reach TikTok to upload. Please try again.', 502, 'network');
    }
    send(res, r.status === 201 || r.status === 206 ? 200 : 502, { ok: r.status === 201 || r.status === 206,
      upload_status: r.status, error: r.status === 201 || r.status === 206 ? undefined : `TikTok upload failed (HTTP ${r.status}).` });
  },

  async status(req, res, cfg) {
    const s = await session(req, res, cfg);
    const { publish_id } = await jsonBody(req);
    if (!publish_id) throw new tt.TikTokError('Missing publish_id.', 400, 'bad_request');
    send(res, 200, { ok: true, status: await tt.api('/v2/post/publish/status/fetch/', s.access_token, { publish_id }) });
  },

  async logout(req, res, cfg) {
    const raw = tt.parseCookies(req)[tt.SESSION_COOKIE];
    const s = raw ? tt.unseal(raw, cfg.sessionKey) : null;
    if (s && s.access_token) await tt.revoke(cfg, s.access_token);
    tt.clearSession(res);
    send(res, 200, { ok: true, connected: false });
  },
};

const GET_ACTIONS = new Set(['login', 'me']);

module.exports = async function handler(req, res) {
  try {
    const action = actionOf(req);
    const fn = Object.prototype.hasOwnProperty.call(actions, action) ? actions[action] : null;
    if (!fn) return send(res, 404, { ok: false, error: 'Not found.' });
    const method = GET_ACTIONS.has(action) ? 'GET' : 'POST';
    if (req.method !== method) {
      res.setHeader('Allow', method);
      return send(res, 405, { ok: false, error: 'Method not allowed.' });
    }
    if (method === 'POST' && !sameSite(req)) return send(res, 403, { ok: false, error: 'Not allowed from another website.' });
    await fn(req, res, tt.config());
  } catch (err) {
    fail(res, err);
  }
};

