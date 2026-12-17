import {
  requestRateLimit,
  runtime,
  saveFeedback,
} from '@/lib/store';
import {
  feedbackEntry,
  validateFeedbackInput,
} from '@/lib/feedback';
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from '@/lib/request-body';
import { DeadlineExceededError, withDeadline } from '@/lib/deadline';
import {
  hasValidInviteAccess,
  inviteDeniedResponse,
} from '@/lib/invite-access';

const MAX_FEEDBACK_BYTES = 16_000;
const REQUEST_TIMEOUT_MS = 10_000;

export async function POST(request: Request) {
  if (!hasValidInviteAccess(request, runtime())) return inviteDeniedResponse();
  try {
    return await withDeadline(
      REQUEST_TIMEOUT_MS,
      'Feedback request timed out.',
      async (signal) => {
        const limit = await requestRateLimit(request, false);
        if (!limit.allowed) {
          return Response.json(
            { error: 'Çok hızlı geri bildirim gönderildi.' },
            {
              status: 429,
              headers: {
                'Cache-Control': 'no-store',
                'Retry-After': String(limit.retryAfter),
              },
            },
          );
        }
        let input;
        try {
          const raw = await readBoundedRequestText(
            request,
            MAX_FEEDBACK_BYTES,
            signal,
          );
          input = validateFeedbackInput(JSON.parse(raw));
        } catch (error) {
          if (error instanceof RequestBodyTooLargeError) {
            return Response.json(
              { error: 'Geri bildirim çok uzun.' },
              { status: 413 },
            );
          }
          if (error instanceof DeadlineExceededError) {
            return Response.json(
              { error: 'İstek zaman aşımına uğradı.' },
              { status: 408 },
            );
          }
          return Response.json(
            {
              error:
                error instanceof Error ? error.message : 'Geri bildirim geçersiz.',
            },
            { status: 400 },
          );
        }
        const env = runtime();
        const entry = feedbackEntry({
          id: crypto.randomUUID(),
          at: new Date(),
          deploymentSha: env.DEPLOYMENT_SHA,
          input,
        });
        await saveFeedback(entry);
        return Response.json(
          { ok: true, id: entry.id },
          { status: 201, headers: { 'Cache-Control': 'no-store' } },
        );
      },
      request.signal,
    );
  } catch {
    return Response.json(
      { error: 'Geri bildirim kaydedilemedi.' },
      { status: 503 },
    );
  }
}
