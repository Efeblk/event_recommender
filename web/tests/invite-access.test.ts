import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearInviteCookieHeader,
  hasValidInviteAccess,
  INVITE_COOKIE_NAME,
  inviteCookieHeader,
  inviteCookieValue,
  inviteDeniedResponse,
  isInviteRequired,
  matchesInviteCode,
  readCookie,
} from '../lib/invite-access.ts';

await test('invite access is disabled when BETA_INVITE_CODE is unset or blank', () => {
  const req = new Request('https://biplan.example/api/recommend');
  assert.equal(isInviteRequired({}), false);
  assert.equal(isInviteRequired({ BETA_INVITE_CODE: '   ' }), false);
  assert.equal(hasValidInviteAccess(req, {}), true);
  assert.equal(hasValidInviteAccess(req, { BETA_INVITE_CODE: '  ' }), true);
});

await test('invite access requires valid cookie, header, or sync bearer token when enabled', () => {
  const env = { BETA_INVITE_CODE: 'istanbul-beta-2026', SYNC_TOKEN: 'sync-secret-123' };
  assert.equal(isInviteRequired(env), true);

  const anonymous = new Request('https://biplan.example/api/recommend');
  assert.equal(hasValidInviteAccess(anonymous, env), false);

  const wrongHeader = new Request('https://biplan.example/api/recommend', {
    headers: { 'x-biplan-invite': 'wrong-code' },
  });
  assert.equal(hasValidInviteAccess(wrongHeader, env), false);

  const validHeader = new Request('https://biplan.example/api/recommend', {
    headers: { 'x-biplan-invite': ' istanbul-beta-2026 ' },
  });
  assert.equal(hasValidInviteAccess(validHeader, env), true);

  const cookieValue = inviteCookieValue(env.BETA_INVITE_CODE);
  assert.match(cookieValue, /^v1\.[0-9a-f]{64}$/);
  assert.notEqual(cookieValue.includes(env.BETA_INVITE_CODE), true);

  const validCookie = new Request('https://biplan.example/api/recommend', {
    headers: { cookie: `other=1; ${INVITE_COOKIE_NAME}=${cookieValue}; foo=bar` },
  });
  assert.equal(hasValidInviteAccess(validCookie, env), true);

  // Rotating BETA_INVITE_CODE immediately invalidates older cookies.
  assert.equal(
    hasValidInviteAccess(validCookie, { BETA_INVITE_CODE: 'rotated-code' }),
    false,
  );

  // Admin/collector SYNC_TOKEN remains authorized.
  const adminBearer = new Request('https://biplan.example/api/events', {
    headers: { authorization: 'Bearer sync-secret-123' },
  });
  assert.equal(hasValidInviteAccess(adminBearer, env), true);
});

await test('invite cookie headers set HttpOnly, SameSite=Lax, and Secure on HTTPS', () => {
  const httpsReq = new Request('https://biplan.example/api/invite');
  const setHeader = inviteCookieHeader('secret-code', httpsReq);
  assert.match(setHeader, /^biplan_beta_invite=v1\.[0-9a-f]{64};/);
  assert.match(setHeader, /HttpOnly/);
  assert.match(setHeader, /SameSite=Lax/);
  assert.match(setHeader, /Secure/);
  assert.equal(setHeader.includes('secret-code'), false);

  const clearHeader = clearInviteCookieHeader(httpsReq);
  assert.match(clearHeader, /Max-Age=0/);
  assert.match(clearHeader, /Secure/);

  const httpReq = new Request('http://127.0.0.1:3000/api/invite');
  assert.doesNotMatch(inviteCookieHeader('secret-code', httpReq), /; Secure$/);

  assert.equal(readCookie('a=1; biplan_beta_invite=v1.abc; b=2', INVITE_COOKIE_NAME), 'v1.abc');
  assert.equal(matchesInviteCode('abc', 'abc'), true);
  assert.equal(matchesInviteCode('abd', 'abc'), false);
});

await test('inviteDeniedResponse returns 401 with no-store and invite_required code', async () => {
  const res = inviteDeniedResponse();
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = (await res.json()) as { code: string; error: string };
  assert.equal(body.code, 'invite_required');
  assert.ok(body.error.length > 0);
});
