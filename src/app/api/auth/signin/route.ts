import { NextResponse, type NextRequest } from "next/server";

import { signIn } from "../../../../features/accounts/signin";
import { setSessionCookie } from "../../../../lib/auth/cookies";
import { clientIp } from "../../../../lib/http/client-ip";
import { seeOther } from "../../../../lib/http/redirect";

export async function POST(request: NextRequest): Promise<NextResponse> {
  const form = await request.formData();
  const email = String(form.get("email") ?? "");
  const password = String(form.get("password") ?? "");

  const result = await signIn({ email, password, ip: clientIp(request) });

  if (!result.ok) {
    return seeOther(`/signin?error=${result.error}`);
  }

  await setSessionCookie(result.value.token, result.value.expiresAt);

  return seeOther("/");
}
