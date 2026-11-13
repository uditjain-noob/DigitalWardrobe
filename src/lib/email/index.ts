import type { Mailer } from "./types";
import { ConsoleMailer } from "./console";
import { MemoryMailer } from "./memory";
import { ResendMailer } from "./resend";

export type { Mailer, OutboundEmail } from "./types";
export { ConsoleMailer } from "./console";
export { MemoryMailer } from "./memory";
export { ResendMailer } from "./resend";

// A single shared instance under test, so code under test and the test
// itself (`getMailer()` called separately in each) observe the same
// `.sent` array. Each test *file* gets its own module registry under
// Vitest's default isolation, so this does not leak state across files;
// within a file, tests are expected to call `.clear()` between cases.
let testMailer: MemoryMailer | undefined;

export function getMailer(): Mailer {
  if (process.env.NODE_ENV === "test") {
    if (!testMailer) {
      testMailer = new MemoryMailer();
    }
    return testMailer;
  }
  // Development has no provider. `ResendMailer` with a placeholder key fails
  // on every signup, which redirects the new account to `/signup?mail=pending`
  // — signing up looks broken — and leaves the verification link inside an
  // email nobody ever receives, so an account cannot be verified locally at
  // all. Printing it is the honest alternative. A real key still wins, so
  // testing the genuine provider only needs the key set.
  if (process.env.NODE_ENV !== "production" && !looksLikeRealResendKey()) {
    return new ConsoleMailer();
  }
  return new ResendMailer();
}

/**
 * Resend's keys start `re_`; the checked-in example value is `re_local...`,
 * which is a placeholder rather than a credential. Anything short, absent, or
 * still carrying the example's `local` marker is treated as "no provider
 * configured" rather than as something to send with and fail.
 */
function looksLikeRealResendKey(): boolean {
  const key = process.env.RESEND_API_KEY ?? "";
  return key.startsWith("re_") && !key.includes("local") && key.length > 20;
}
