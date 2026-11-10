/** 서버 전용 전환 게이트. 단독 플래그 활성은 구/신 인증 혼용을 막기 위해 실패 처리한다. */
export type AwsBackendMode = "legacy" | "aws" | "misconfigured";

export function resolveAwsBackendMode(
  authPreview: boolean,
  dataPreview: boolean,
): AwsBackendMode {
  if (!authPreview && !dataPreview) return "legacy";
  if (authPreview && dataPreview) return "aws";
  return "misconfigured";
}

export function getAwsBackendMode(): AwsBackendMode {
  return resolveAwsBackendMode(
    process.env.VOTE_AWS_AUTH_PREVIEW === "true",
    process.env.VOTE_AWS_DATA_PREVIEW === "true",
  );
}
