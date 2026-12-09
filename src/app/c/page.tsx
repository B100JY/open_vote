import { notFound } from "next/navigation";
import { ELECTION_UUID } from "@/lib/aws/election-store";
import { CodeBallotClient } from "./code-ballot-client";

export const metadata = { title: "투표 코드로 투표 | 모아이투표" };

export default async function CodeBallotPage({ searchParams }: { searchParams: Promise<{ election?: string | string[] }> }) {
  const { election } = await searchParams;
  if (election !== undefined && (typeof election !== "string" || !ELECTION_UUID.test(election))) notFound();
  return <CodeBallotClient electionId={election?.toLowerCase()} />;
}
