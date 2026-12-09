import { build } from "esbuild";
import { join } from "node:path";

const destination = process.argv[2] || "aws-build/worker";
await build({
  entryPoints: ["scripts/aws-outbox-worker.mjs"],
  outfile: join(destination, "index.js"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: ["node24"],
  // 가져온 수동 실행 스크립트의 CLI 진입 조건은 번들에서 항상 거짓이다.
  define: { "import.meta.url": "undefined" },
});
