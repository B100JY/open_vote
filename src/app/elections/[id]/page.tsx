import { ElectionHub } from "./election-hub";

export default async function ElectionPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ entry?: string | string[] }>;
}) {
  const [{ id }, { entry }] = await Promise.all([params, searchParams]);
  return <ElectionHub electionId={id} smsEntry={entry === "sms"} />;
}
