import { precompile } from "@ark/aot/unplugin";
import { aot } from "elysia/plugin/aot/bun";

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
  server: {
    ...program("server"),
    plugins: [
      aot("bin/server-routes.ts", { strip: true, target: "bun" }),
      precompile.bun(),
    ],
  },
  worker: program("worker"),
};

const name = process.argv[2] ?? "";
const bundle = bundles[name];
if (!bundle)
  throw new Error(`Usage: build-bundle.ts ${Object.keys(bundles).join("|")}`);
const result = await Bun.build({
  plugins: [precompile.bun()],
  target: "bun",
  ...bundle,
});
if (!result.success) throw new AggregateError(result.logs, "build failed");
