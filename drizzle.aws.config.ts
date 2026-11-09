import { defineConfig } from "drizzle-kit";

/** 생성만 허용. 운영 DB로 drizzle-kit push를 실행하지 않는다. */
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/lib/aws/auth-schema.ts",
  out: "./drizzle/aws",
  verbose: true,
  strict: true,
});
