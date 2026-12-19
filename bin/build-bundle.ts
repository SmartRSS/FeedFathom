import { precompile } from "@ark/aot/unplugin";

const program = (name: string): Bun.BuildConfig => ({
  compile: { aot: true, outfile: `build/${name}.aot`, runtime: false },
  entrypoints: [`src/${name}.ts`],
  tsconfig: "tsconfig.aot.json",
});

const bundles: Record<string, Bun.BuildConfig> = {
  migrator: {
    entrypoints: ["src/migrator.ts"],
    outdir: "build",
    sourcemap: "linked",
  },
  server: program("server"),
  worker: program("worker"),
};

const name = process.argv[2] ?? "";
const bundle = bundles[name];
if (!bundle)
  throw new Error(`Usage: build-bundle.ts ${Object.keys(bundles).join("|")}`);
const result = await Bun.build({
  ...bundle,
  external: ["typebox"],
  plugins: [precompile.bun()],
  target: "bun",
});
if (!result.success) throw new AggregateError(result.logs, "build failed");
