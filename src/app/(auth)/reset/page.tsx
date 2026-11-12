import Link from "next/link";
import { ConfirmResetForm, RequestResetForm } from "./forms";

export default async function ResetPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; status?: string; error?: string }>;
}) {
  const { token, status, error } = await searchParams;

  if (token) {
    return (
      <main style={{ maxWidth: 420, margin: "0 auto", padding: "2rem 1.25rem" }}>
        <h1 style={{ fontSize: "1.5rem", marginBottom: "1rem" }}>
          Choose a new password
        </h1>
        <ConfirmResetForm token={token} errorCode={error} />
      </main>
    );
  }

  return (
    <main style={{ maxWidth: 420, margin: "0 auto", padding: "2rem 1.25rem" }}>
      <h1 style={{ fontSize: "1.5rem", marginBottom: "1rem" }}>
        Reset your password
      </h1>

      {status === "sent" && (
        <p role="status" style={{ color: "#1a1a1a", marginBottom: "1rem" }}>
          If an account exists for that email, we&apos;ve sent a link to
          reset the password.
        </p>
      )}

      <RequestResetForm />

      <p style={{ marginTop: "1.5rem", fontSize: "0.875rem" }}>
        <Link href="/signin" style={{ textDecoration: "underline" }}>
          Back to sign in
        </Link>
      </p>
    </main>
  );
}
