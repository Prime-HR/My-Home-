/*
 * TikTok Login Kit + Content Posting API helpers (server side only).
 *
 * Secrets come from Vercel environment variables and never reach the browser:
 *   TIKTOK_CLIENT_KEY      app client key   (Sandbox key while testing, Production key after approval)
 *   TIKTOK_CLIENT_SECRET   app client secret
 *   TIKTOK_REDIRECT_URI    optional, default https://www.raufhusein.site/tiktok-tool (must match the app settings)
 *   SESSION_SECRET         optional, a long random string used to encrypt the session cookie
 *                          (falls back to a key derived from the client secret)
 *
 * The signed-in TikTok session (access + refresh token) is kept in an encrypted, HttpOnly cookie,
 * so no database is needed.
 */
'use strict';

const crypto = require('crypto');

const AUTH_URL = 'https://www.tiktok.com/v2/auth/authorize/';
const API = 'https://open.tiktokapis.com';
const SCOPES = 'user.info.basic,video.publish,video.upload';
const SESSION_COOKIE = 'tt_session';
const STATE_COOKIE = 'tt_state';
const MAX_VIDEO_BYTES = 4 * 1024 * 1024 * 1024;   // TikTok's limit: 4 GB
const SINGLE_CHUNK_MAX = 64000000;                // up to 64 MB may go up as one piece
const CHUNK = 10000000;                           // 10 MB pieces for bigger files (allowed 5–64 MB)

class TikTokError extends Error {
  constructor(message, status = 400, code = 'error') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function config() {
  const key = process.env.TIKTOK_CLIENT_KEY;
  const secret = process.env.TIKTOK_CLIENT_SECRET;
  if (!key || !secret) {
    throw new TikTokError('TikTok is not set up on the server yet (TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET missing).', 500,
      'not_configured');
  }
  return {
    key,
    secret,
    redirect: process.env.TIKTOK_REDIRECT_URI || 'https://www.raufhusein.site/tiktok-tool',
    sessionKey: crypto.createHash('sha256')
      .update('tt-session:' + (process.env.SESSION_SECRET || secret)).digest(),
  };
}

/* ---------- cookies ---------- */

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      const k = part.slice(0, i).trim();
      try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch (e) { out[k] = part.slice(i + 1).trim(); }
    }
  }
  return out;
}

function cookie(name, value, maxAge) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.max(0, maxAge | 0)}`;
}

function addCookie(res, c) {
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', prev ? [].concat(prev, c) : [c]);
}

/* ---------- encrypted session ---------- */

function seal(obj, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
}

function unseal(text, key) {
  try {
    const raw = Buffer.from(String(text), 'base64url');
    if (raw.length < 29) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
  } catch (e) {
    return null;                                  // tampered, old key or garbage: treat as signed out
  }
}

function sessionFromTokens(t, now = Date.now()) {
  return {
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    open_id: t.open_id,
    scope: t.scope || '',
    expires_at: now + (Number(t.expires_in) || 7200) * 1000,
    refresh_expires_at: now + (Number(t.refresh_expires_in) || 15552000) * 1000,
  };
}

function saveSession(res, cfg, s) {
  const left = Math.floor((s.refresh_expires_at - Date.now()) / 1000);
  addCookie(res, cookie(SESSION_COOKIE, seal(s, cfg.sessionKey), left));
}

function clearSession(res) {
  addCookie(res, cookie(SESSION_COOKIE, '', 0));
}

/* ---------- TikTok calls ---------- */

async function tokenRequest(cfg, fields) {
  const body = new URLSearchParams({ client_key: cfg.key, client_secret: cfg.secret, ...fields });
  let r;
  try {
    r = await fetch(API + '/v2/oauth/token/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cache-Control': 'no-cache' },
      body,
    });
  } catch (e) {
    throw new TikTokError('Could not reach TikTok. Please try again.', 502, 'network');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error || !j.access_token) {
    const code = (j.error && (j.error.code || j.error)) || 'token_error';
    const msg = j.error_description || (j.error && j.error.message) || 'TikTok did not accept the sign-in.';
    throw new TikTokError(`TikTok sign-in failed: ${msg}`, 401, String(code));
  }
  return j;
}

function exchangeCode(cfg, code) {
  return tokenRequest(cfg, { code, grant_type: 'authorization_code', redirect_uri: cfg.redirect });
}

function refreshTokens(cfg, refreshToken) {
  return tokenRequest(cfg, { grant_type: 'refresh_token', refresh_token: refreshToken });
}

async function revoke(cfg, token) {
  try {
    await fetch(API + '/v2/oauth/revoke/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_key: cfg.key, client_secret: cfg.secret, token }),
    });
  } catch (e) { /* best effort */ }
}

const FRIENDLY = {
  access_token_invalid: 'Your TikTok sign-in has expired. Please sign in again.',
  scope_not_authorized: 'TikTok posting permission was not granted. Sign in again and allow posting.',
  spam_risk_too_many_posts: 'This TikTok account has reached its posting limit for today. Please try again tomorrow.',
  spam_risk_user_banned_from_posting: 'TikTok does not allow this account to post right now.',
  spam_risk_too_many_pending_share: 'There are already 5 drafts waiting in your TikTok inbox. Open TikTok and finish or delete them first.',
  reached_active_user_cap: 'Too many people have posted through this app today. Please try again tomorrow.',
  unaudited_client_can_only_post_to_private_accounts: 'While the app is waiting for TikTok approval, it can only post to a PRIVATE TikTok account, as "Only me". Set the account to private in the TikTok app and try again.',
  privacy_level_option_mismatch: 'That "Who can view" option is not available for this account. Please choose another.',
  rate_limit_exceeded: 'Too many requests to TikTok. Wait a minute and try again.',
  invalid_param: 'TikTok rejected the request. Check the video and settings and try again.',
};

async function api(path, accessToken, body) {
  let r;
  try {
    r = await fetch(API + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(body || {}),
    });
  } catch (e) {
    throw new TikTokError('Could not reach TikTok. Please try again.', 502, 'network');
  }
  const j = await r.json().catch(() => ({}));
  const code = j.error && j.error.code;
  if (code && code !== 'ok') {
    const status = code === 'access_token_invalid' || code === 'scope_not_authorized' ? 401
      : code === 'rate_limit_exceeded' ? 429 : r.status >= 400 ? r.status : 400;
    throw new TikTokError(FRIENDLY[code] || `TikTok error: ${j.error.message || code}`, status, code);
  }
  if (!r.ok) throw new TikTokError(`TikTok error (HTTP ${r.status}). Please try again.`, r.status >= 500 ? 502 : r.status);
  return j.data || {};
}

async function userInfo(accessToken) {
  let r;
  try {
    r = await fetch(API + '/v2/user/info/?fields=open_id,avatar_url,display_name', {
      headers: { Authorization: 'Bearer ' + accessToken },
    });
  } catch (e) {
    throw new TikTokError('Could not reach TikTok. Please try again.', 502, 'network');
  }
  const j = await r.json().catch(() => ({}));
  const code = j.error && j.error.code;
  if (code && code !== 'ok') throw new TikTokError(FRIENDLY[code] || `TikTok error: ${code}`, code === 'access_token_invalid' ? 401 : 400, code);
  return (j.data && j.data.user) || {};
}

/* ---------- posting rules ---------- */

function chunkPlan(size) {
  size = Number(size);
  if (!Number.isInteger(size) || size <= 0) throw new TikTokError('The video size is missing.', 400, 'invalid_size');
  if (size > MAX_VIDEO_BYTES) throw new TikTokError('The video is bigger than 4 GB, the most TikTok accepts.', 400, 'too_big');
  if (size <= SINGLE_CHUNK_MAX) return { video_size: size, chunk_size: size, total_chunk_count: 1 };
  return { video_size: size, chunk_size: CHUNK, total_chunk_count: Math.floor(size / CHUNK) };
}

/* Byte ranges the browser must PUT, in order. The last piece takes the leftover bytes. */
function chunkRanges(plan) {
  const out = [];
  for (let i = 0; i < plan.total_chunk_count; i++) {
    const start = i * plan.chunk_size;
    const end = i === plan.total_chunk_count - 1 ? plan.video_size - 1 : start + plan.chunk_size - 1;
    out.push([start, end]);
  }
  return out;
}

/* Check what the page sent against the creator's real options (never trust the browser). */
function checkPost(p, creator) {
  p = p || {};
  const title = String(p.title || '');
  if (title.length > 2200) throw new TikTokError('The caption is longer than 2200 characters.', 400, 'title_too_long');
  const options = creator.privacy_level_options || [];
  if (!p.privacy_level) throw new TikTokError('Choose who can view this video.', 400, 'privacy_missing');
  if (!options.includes(p.privacy_level)) {
    throw new TikTokError('That "Who can view" option is not available for this account. Please choose another.', 400,
      'privacy_level_option_mismatch');
  }
  const brand = !!p.brand_content_toggle;
  const organic = !!p.brand_organic_toggle;
  if (p.disclose && !brand && !organic) {
    throw new TikTokError('You need to indicate if your content promotes yourself, a third party, or both.', 400, 'disclosure_missing');
  }
  if (brand && p.privacy_level === 'SELF_ONLY') {
    throw new TikTokError('Branded content visibility cannot be set to private.', 400, 'branded_private');
  }
  return {
    title,
    privacy_level: p.privacy_level,
    disable_comment: creator.comment_disabled ? true : !p.allow_comment,
    disable_duet: creator.duet_disabled ? true : !p.allow_duet,
    disable_stitch: creator.stitch_disabled ? true : !p.allow_stitch,
    brand_content_toggle: brand,
    brand_organic_toggle: organic,
    is_aigc: !!p.is_aigc,
  };
}

module.exports = {
  AUTH_URL, API, SCOPES, SESSION_COOKIE, STATE_COOKIE, TikTokError, FRIENDLY,
  config, parseCookies, cookie, addCookie, seal, unseal, sessionFromTokens, saveSession, clearSession,
  exchangeCode, refreshTokens, revoke, api, userInfo, chunkPlan, chunkRanges, checkPost,
};
