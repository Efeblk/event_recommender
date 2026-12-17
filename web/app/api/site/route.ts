import { runtime } from '@/lib/store';
import { jevConfigFrom } from '@/lib/jev';
import { inputInterpreterFrom } from '@/lib/interpreter-config';
import { requestLogEnabled } from '@/lib/request-log';
import { hasValidInviteAccess, isInviteRequired } from '@/lib/invite-access';

export async function GET(request: Request) {
  let donationUrl: string | null = null;
  const configuredRuntime = runtime();
  const configured = configuredRuntime.DONATION_URL;
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === 'https:' && !url.username && !url.password)
        donationUrl = url.href;
    } catch {
      // An unset or malformed destination leaves support in its coming-soon state.
    }
  }
  const inviteRequired = isInviteRequired(configuredRuntime);
  return Response.json(
    {
      donationUrl,
      requestLog: requestLogEnabled(configuredRuntime),
      inviteRequired,
      inviteAuthorized: inviteRequired
        ? hasValidInviteAccess(request, configuredRuntime)
        : true,
      intentVersion:
        inputInterpreterFrom(
          configuredRuntime,
          Boolean(jevConfigFrom(configuredRuntime)),
        ) === 'span-v2'
          ? 2
          : 1,
    },
    {
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}
