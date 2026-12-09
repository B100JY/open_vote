import "server-only";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { getAwsDb, getAwsPool } from "./db";
import { getAwsBackendMode } from "./backend-mode";
import { canCreateAwsMemberSession } from "./authorization";
import * as schema from "./auth-schema";

let instance: ReturnType<typeof createAwsAuth> | undefined;

/** 이전 리허설 전용. 기존 Vercel/Supabase 인증 경로는 수정하지 않는다.
 * 외부 가입은 막고, 먼저 기존 회원 UUID와 Google sub를 안전하게 연결해야 한다.
 */
function createAwsAuth() {
  if (getAwsBackendMode() !== "aws") {
    throw new Error("AWS_AUTH_PREVIEW_DISABLED");
  }
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  const baseURL = process.env.BETTER_AUTH_URL;
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!baseURL || !secret) {
    throw new Error("AWS_AUTH_NOT_CONFIGURED");
  }
  return betterAuth({
    baseURL,
    basePath: "/api/aws-auth",
    secret,
    database: drizzleAdapter(getAwsDb(), {
      provider: "pg",
      schemaName: "vote_auth",
      schema,
    }),
    advanced: {
      database: { generateId: "uuid" },
    },
    emailAndPassword: { enabled: false },
    // OAuth 설정이 없어도 투표 열람 경로의 세션 확인은 동작해야 한다.
    socialProviders: clientId && clientSecret ? {
      google: { clientId, clientSecret, disableSignUp: true },
    } : {},
    databaseHooks: {
      // 이관된 UUID 및 Google sub가 없는 계정은 이메일 일치만으로 연결하지 않는다.
      user: { create: { before: async () => false } },
      account: { create: { before: async () => false } },
      session: {
        create: {
          before: async (session) => {
            // 인증된 Google 계정이어도 앱 회원이 정지·승인 대기면 세션 차단.
            if (!await canCreateAwsMemberSession(getAwsPool(), session.userId)) return false;
            return { data: session };
          },
        },
      },
    },
  });
}

export function getAwsAuth() {
  instance ??= createAwsAuth();
  return instance;
}
