import { db } from "../../db";
import { users } from "../../db/schema";
import { getMailer } from "../../lib/email";
import { hashPassword } from "../../lib/auth/password";
import { consumeRateLimit } from "../../lib/limits/rate-limit";
import { err, ok, type Result } from "../../shared/result";
import { seedVocabulary } from "../vocabulary/seed";
import { issueVerificationToken, verificationLink } from "./verification";

const SIGNUP_RATE_LIMIT = 5;
const SIGNUP_RATE_WINDOW_SECONDS = 60 * 60; // 1 hour — NFR-4.8.
const MIN_PASSWORD_LENGTH = 12;

// Deliberately simple: good enough to reject obviously-malformed input
// without rejecting real addresses RFC 5322 would allow. The database's
// `citext` unique constraint, not this regex, is what actually protects
// data integrity.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 23505 = unique_violation (Postgres error code).
const UNIQUE_VIOLATION = "23505";

// The only unique constraint whose violation means "this address already has
// an account". Named explicitly because the insert now shares a transaction
// with `seedVocabulary`, which has unique indexes of its own: without this,
// a double-seed would surface to the user as "that email is taken".
const EMAIL_UNIQUE_CONSTRAINT = "users_email_unique";

/**
 * The link in `error`'s cause chain that carries the driver's error — the one
 * holding `.code` and, for a constraint violation, `.constraint`. Drizzle
 * wraps the `pg` error in its own `DrizzleQueryError`, exposed as `.cause`,
 * so the chain has to be walked rather than read.
 *
 * Both fields come off the *same* link deliberately: reading `code` from one
 * and `constraint` from another could pair a unique violation with an
 * unrelated constraint name.
 */
function driverError(error: unknown): Record<string, unknown> | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  if ("code" in error) {
    return error as Record<string, unknown>;
  }
  if ("cause" in error) {
    return driverError((error as { cause?: unknown }).cause);
  }
  return undefined;
}

function isEmailTaken(error: unknown): boolean {
  const driver = driverError(error);
  return (
    driver?.code === UNIQUE_VIOLATION &&
    driver.constraint === EMAIL_UNIQUE_CONSTRAINT
  );
}

export type RegisterAccountInput = {
  email: string;
  password: string;
  ip: string;
};

export type RegisterAccountError =
  | "email_taken"
  | "weak_password"
  | "invalid_email"
  | "rate_limited";

/**
 * Open signup (FR-1.1): creates an unverified account and emails a
 * verification link. Does not create a session or set a cookie — that is
 * the caller's (the API route's) job, since it needs the raw session token
 * to hand to `setSessionCookie`, which this function's return type has no
 * room for.
 *
 * Rate limiting runs before any validation or database lookup, including
 * before the duplicate-email check — otherwise an attacker could probe
 * which addresses already have accounts (or simply hammer the endpoint)
 * for free by sending requests malformed enough to fail validation first.
 */
export async function registerAccount(
  input: RegisterAccountInput,
): Promise<
  Result<{ userId: string; emailDelivered: boolean }, RegisterAccountError>
> {
  const { allowed } = await consumeRateLimit(
    `signup:${input.ip}`,
    SIGNUP_RATE_LIMIT,
    SIGNUP_RATE_WINDOW_SECONDS,
  );
  if (!allowed) {
    return err("rate_limited");
  }

  if (!EMAIL_PATTERN.test(input.email)) {
    return err("invalid_email");
  }

  if (input.password.length < MIN_PASSWORD_LENGTH) {
    return err("weak_password");
  }

  const passwordHash = await hashPassword(input.password);

  let userId: string;
  try {
    // One transaction for the account and its built-in vocabulary (FR-5.2).
    // An account with no tag types has no dimension to describe anything
    // along — the wardrobe, the filter sheet and the tagging screen all
    // render nothing usable — and nothing in the app would ever retry the
    // seed. So it is not a follow-up step: either both land or neither does.
    // The cost of holding the transaction open for it is two `INSERT`s and
    // eighteen rows, with no network call inside.
    userId = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(users)
        .values({ email: input.email, passwordHash })
        .returning({ id: users.id });
      await seedVocabulary(row.id, tx);
      return row.id;
    });
  } catch (error) {
    if (isEmailTaken(error)) {
      return err("email_taken");
    }
    throw error;
  }

  const token = await issueVerificationToken(userId);

  // Email delivery is best-effort here: the account and its verification
  // token already exist, so a provider outage must not fail signup, and the
  // mailer's internal error string (e.g. `ResendMailer`'s
  // "Failed to send email to {domain} (status {status})") must never reach
  // a user (NFR-5.8) — `RegisterAccountError` deliberately has no slot for
  // it. But swallowing the failure silently would leave the caller with no
  // way to tell this case apart from the happy path, so someone would wait
  // for an email that never arrives (the exact failure shape NFR-5.8 exists
  // to prevent). `emailDelivered` signals that out of band, alongside the
  // success value rather than through the error union, so the API route
  // can redirect the user to a plain-language notice instead of silence.
  let emailDelivered = true;
  try {
    await getMailer().send({
      to: input.email,
      subject: "Verify your Digital Wardrobe email",
      text: `Confirm your email address: ${verificationLink(token)}\n\nThis link expires in 24 hours.`,
    });
  } catch {
    emailDelivered = false;
  }

  return ok({ userId, emailDelivered });
}
