import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const INVITE_COOKIE_NAME = 'biplan_beta_invite';
const INVITE_COOKIE_PURPOSE = 'biplan-beta-invite-v1';
const INVITE_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 3600;

export interface InviteAccessEnv {
  BETA_INVITE_CODE?: string;
  SYNC_TOKEN?: string;
}

export function inviteCodeFrom(env: InviteAccessEnv): string | null {
  const code = env.BETA_INVITE_CODE?.trim();
  return code ? code : null;
}

export function isInviteRequired(env: InviteAccessEnv): boolean {
  return inviteCodeFrom(env) !== null;
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Buffer(a), sha256Buffer(b));
}

export function matchesInviteCode(
  candidate: string | null | undefined,
  expected: string,
): boolean {
  const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
  if (!trimmed || !expected) return false;
  return timingSafeStringEqual(trimmed, expected);
}

export function inviteCookieValue(code: string): string {
  const sig = createHmac('sha256', code)
    .update(INVITE_COOKIE_PURPOSE, 'utf8')
    .digest('hex');
  return `v1.${sig}`;
}

export function readCookie(
  cookieHeader: string | null,
  name: string,
): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key !== name) continue;
    return part.slice(idx + 1).trim();
  }
  return null;
}

function isSecureRequest(request: Request): boolean {
  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (forwardedProto === 'https') return true;
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function inviteCookieHeader(code: string, request: Request): string {
  const parts = [
    `${INVITE_COOKIE_NAME}=${inviteCookieValue(code)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${INVITE_COOKIE_MAX_AGE_SECONDS}`,
  ];
  if (isSecureRequest(request)) parts.push('Secure');
  return parts.join('; ');
}

export function clearInviteCookieHeader(request: Request): string {
  const parts = [
    `${INVITE_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isSecureRequest(request)) parts.push('Secure');
  return parts.join('; ');
}

export function hasValidInviteAccess(
  request: Request,
  env: InviteAccessEnv,
): boolean {
  const expected = inviteCodeFrom(env);
  if (!expected) return true;

  const syncToken = env.SYNC_TOKEN?.trim();
  const auth = request.headers.get('authorization')?.trim();
  if (syncToken && auth?.startsWith('Bearer ')) {
    const bearer = auth.slice('Bearer '.length).trim();
    if (bearer && timingSafeStringEqual(bearer, syncToken)) return true;
  }

  const headerCode = request.headers.get('x-biplan-invite');
  if (matchesInviteCode(headerCode, expected)) return true;

  const cookieVal = readCookie(request.headers.get('cookie'), INVITE_COOKIE_NAME);
  if (cookieVal && timingSafeStringEqual(cookieVal, inviteCookieValue(expected))) {
    return true;
  }

  return false;
}

export function inviteDeniedResponse(): Response {
  return Response.json(
    {
      error: 'Bu özel beta bağlantısı davet kodu gerektirir.',
      code: 'invite_required',
    },
    {
      status: 401,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}
