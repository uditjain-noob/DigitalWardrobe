import type { Mailer, OutboundEmail } from "./types";

/**
 * A mailer for local development: it prints the message to the terminal
 * running `npm run dev`, and reports success.
 *
 * Development has no real mail provider, and pretending otherwise breaks the
 * first thing a person does with the app. With `ResendMailer` and a
 * placeholder key, every signup fails to send, `emailDelivered` is false, and
 * the new account is redirected to `/signup?mail=pending` — so signing up
 * looks like it did not work, even though the account exists and the session
 * is live. Worse, the verification link exists only inside an email that was
 * never delivered, so the account can never be verified locally at all.
 *
 * Printing the message is the honest version of "sent": the link really is
 * available to the developer, in the place they are already looking.
 */
export class ConsoleMailer implements Mailer {
  async send(message: OutboundEmail): Promise<void> {
    console.log(
      [
        "",
        "──────── email (development: printed, not sent) ────────",
        `to:      ${message.to}`,
        `subject: ${message.subject}`,
        "",
        message.text,
        "────────────────────────────────────────────────────────",
        "",
      ].join("\n"),
    );
  }
}
