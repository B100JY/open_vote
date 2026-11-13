import { EmailVerifyClient } from "./verify-client";

export default async function EmailVerifyPage({params}:{
  params:Promise<{id:string}>;
}) {
  const {id}=await params;
  return <EmailVerifyClient electionId={id}/>;
}
