import { requestRateLimit, runtime } from '@/lib/store';
import {
  clearInviteCookieHeader,
  inviteCodeFrom,
  inviteCookieHeader,
  matchesInviteCode,
} from '@/lib/invite-access';
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from '@/lib/request-body';
import { DeadlineExceededError, withDeadline } from '@/lib/deadline';

const MAX_INVITE_BYTES = 1_024;
const REQUEST_TIMEOUT_MS = 5_000;

export async function GET(request: Request) {
  const expected = inviteCodeFrom(runtime());
  const home = new URL('/', request.url);
  if (!expected) {
    return Response.redirect(home, 302);
  }
  const limit = await requestRateLimit(request, false);
  if (!limit.allowed) {
    return Response.json(
      { error: 'Çok fazla deneme yapıldı. Lütfen biraz sonra yeniden dene.' },
      {
        status: 429,
        headers: {
          'Cache-Control': 'no-store',
          'Retry-After': String(limit.retryAfter),
        },
      },
    );
  }
  const code = new URL(request.url).searchParams.get('code');
  if (!matchesInviteCode(code, expected)) {
    home.searchParams.set('invite_error', '1');
    return new Response(null, {
      status: 302,
      headers: {
        Location: home.toString(),
        'Cache-Control': 'no-store',
      },
    });
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: home.toString(),
      'Set-Cookie': inviteCookieHeader(expected, request),
      'Cache-Control': 'no-store',
    },
  });
}

export async function POST(request: Request) {
  const expected = inviteCodeFrom(runtime());
  if (!expected) {
    return Response.json(
      { ok: true, inviteRequired: false },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const limit = await requestRateLimit(request, false);
  if (!limit.allowed) {
    return Response.json(
      { error: 'Çok fazla deneme yapıldı. Lütfen biraz sonra yeniden dene.' },
      {
        status: 429,
        headers: {
          'Cache-Control': 'no-store',
          'Retry-After': String(limit.retryAfter),
        },
      },
    );
  }
  let code = '';
  try {
    const raw = await withDeadline(
      REQUEST_TIMEOUT_MS,
      'Invite request timed out.',
      (signal) => readBoundedRequestText(request, MAX_INVITE_BYTES, signal),
      request.signal,
    );
    const parsed = JSON.parse(raw) as { code?: unknown } | null;
    if (typeof parsed?.code !== 'string') {
      return Response.json(
        { error: 'Davet kodu gerekli.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    code = parsed.code;
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return Response.json(
        { error: 'İstek çok büyük.' },
        { status: 413, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    if (error instanceof DeadlineExceededError) {
      return Response.json(
        { error: 'İstek zaman aşımına uğradı.' },
        { status: 408, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return Response.json(
      { error: 'Geçersiz istek.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  if (!matchesInviteCode(code, expected)) {
    return Response.json(
      { error: 'Davet kodu geçersiz. Lütfen davet bağlantını kontrol et.' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  return Response.json(
    { ok: true, inviteRequired: true, inviteAuthorized: true },
    {
      headers: {
        'Set-Cookie': inviteCookieHeader(expected, request),
        'Cache-Control': 'no-store',
      },
    },
  );
}

export async function DELETE(request: Request) {
  return Response.json(
    { ok: true },
    {
      headers: {
        'Set-Cookie': clearInviteCookieHeader(request),
        'Cache-Control': 'no-store',
      },
    },
  );
}
