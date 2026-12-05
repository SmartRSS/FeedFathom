import { precompile } from "@ark/aot/unplugin";

const result = await Bun.build({
  entrypoints: ["src/server.ts"],
  naming: "index.js",
  outdir: "build",
  plugins: process.env["ARK_PRECOMPILE"] === "0" ? [] : [precompile.bun()],
  target: "bun",
});
if (!result.success) throw new AggregateError(result.logs, "build failed");
