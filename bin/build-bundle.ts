import { precompile } from "@ark/aot/unplugin";

const bundles: Record<string, Bun.BuildConfig> = {
  migrator: { entrypoints: ["src/migrator.ts"], sourcemap: "linked" },
  server: { entrypoints: ["src/server.ts"], naming: "index.js" },
  worker: {
    entrypoints: ["src/worker.ts"],
    minify: true,
    sourcemap: "linked",
    splitting: true,
  },
};

const name = process.argv[2] ?? "";
const bundle = bundles[name];
if (!bundle)
  throw new Error(`Usage: build-bundle.ts ${Object.keys(bundles).join("|")}`);
const result = await Bun.build({
  ...bundle,
  external: ["typebox"],
  outdir: "build",
  plugins: [precompile.bun()],
  target: "bun",
});
if (!result.success) throw new AggregateError(result.logs, "build failed");
