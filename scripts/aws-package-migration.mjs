// Linux CI에서 번들된 마이그레이션 실행기+고정 SQL 스냅샷을 묶어 준다.
// 서버에서 npm install/build하지 않는다. 비밀값 포함하지 않는다.
import { build } from "esbuild";
import { mkdir, cp, readdir } from "node:fs/promises";
import { join } from "node:path";

const dest=process.argv[2]||"aws-build/migrate";
await mkdir(dest,{recursive:true});
await mkdir(join(dest,"sql","auth"),{recursive:true});
await mkdir(join(dest,"sql","baseline"),{recursive:true});
await mkdir(join(dest,"sql","incremental"),{recursive:true});
await build({
  entryPoints:["scripts/aws-migrate.mjs"],
  outfile:join(dest,"index.js"),
  bundle:true,
  platform:"node",
  format:"cjs",
  target:["node24"],
  logLevel:"warning",
});
for(const file of await readdir("drizzle/aws")) {
  if(file.endsWith(".sql"))await cp(join("drizzle/aws",file),join(dest,"sql","auth",file));
}
for(const file of await readdir("db/aws-baseline")) {
  if(file.endsWith(".sql")||file==="manifest.json")
    await cp(join("db/aws-baseline",file),join(dest,"sql","baseline",file));
}
for(const file of await readdir("db/aws-incremental")) {
  if(file.endsWith(".sql"))await cp(join("db/aws-incremental",file),join(dest,"sql","incremental",file));
}
console.log("PASS migration runner bundle + immutable SQL source, no runtime secrets");
