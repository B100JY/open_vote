import "server-only";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as authSchema from "./auth-schema";

/** Supabase에 접속하지 않는 AWS 전용 PostgreSQL 연결 계층.
 * DATABASE_URL은 open_vote_app 전용 DML 계정으로만 설정한다.
 * 스키마 변경은 별도 마이그레이션 계정에서 실행한다.
 */
let pool: Pool | undefined;

export function getAwsPool(): Pool {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("AWS_DATABASE_NOT_CONFIGURED");
  }
  const ssl = process.env.VOTE_DB_SSL_VERIFY === "true"
    ? { rejectUnauthorized: true }
    : undefined;
  if (process.env.NODE_ENV === "production" && !ssl) {
    throw new Error("AWS_DATABASE_TLS_REQUIRED");
  }
  pool = new Pool({
    connectionString,
    ssl,
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 15_000,
    application_name: "open_vote",
  });
  return pool;
}

export function getAwsDb() {
  return drizzle(getAwsPool(), { schema: authSchema });
}
