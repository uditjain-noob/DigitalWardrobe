import { SignupForm } from "./forms";

export default async function SignupPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; mail?: string }>;
}) {
  const { error, mail } = await searchParams;
  return <SignupForm errorCode={error} mailPending={mail === "pending"} />;
}
