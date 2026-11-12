import { SignInForm } from "./forms";

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; status?: string }>;
}) {
  const { error, status } = await searchParams;
  return <SignInForm errorCode={error} justReset={status === "reset"} />;
}
