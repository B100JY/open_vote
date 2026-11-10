import {
  boolean,
  index,
  uniqueIndex,
  pgSchema,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

/** 기존 app_open_vote.members.auth_user_id(uuid)를 유지하기 위한 인증 전용 스키마.
 * 운영 스키마와 분리되며, 인증 테이블은 새 독립 DB 안에서만 생성한다.
 */
const ns = pgSchema("vote_auth");
const stamp = (name: string) =>
  timestamp(name, { withTimezone: true, mode: "date" });

export const user = ns.table("user", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: stamp("created_at").notNull().defaultNow(),
  updatedAt: stamp("updated_at").notNull().defaultNow(),
});

export const session = ns.table("session", {
  id: uuid("id").primaryKey().defaultRandom(),
  expiresAt: stamp("expires_at").notNull(),
  token: text("token").notNull().unique(),
  createdAt: stamp("created_at").notNull().defaultNow(),
  updatedAt: stamp("updated_at").notNull().defaultNow(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: uuid("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
}, (t) => [index("vote_auth_session_user_idx").on(t.userId)]);

export const account = ns.table("account", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: uuid("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: stamp("access_token_expires_at"),
  refreshTokenExpiresAt: stamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: stamp("created_at").notNull().defaultNow(),
  updatedAt: stamp("updated_at").notNull().defaultNow(),
}, (t) => [
  index("vote_auth_account_user_idx").on(t.userId),
  uniqueIndex("vote_auth_google_provider_subject_uq").on(t.providerId, t.accountId),
]);

export const verification = ns.table("verification", {
  id: uuid("id").primaryKey().defaultRandom(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: stamp("expires_at").notNull(),
  createdAt: stamp("created_at").notNull().defaultNow(),
  updatedAt: stamp("updated_at").notNull().defaultNow(),
}, (t) => [index("vote_auth_verification_identifier_idx").on(t.identifier)]);
