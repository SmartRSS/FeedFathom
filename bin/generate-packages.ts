import { copyFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import manifestTemplate from "../src/extension/manifest.json";

type ExtensionManifest = typeof manifestTemplate;
type BrowserTarget = "chromium" | "firefox";
type ProjectionOptions = {
  chromiumUpdateUrl?: string | undefined;
  firefoxUpdateUrl?: string | undefined;
  version?: string | undefined;
};

const root = path.resolve(import.meta.dir, "..");
const extensionSource = path.join(root, "src/extension");
const iconSource = path.join(root, "src/spa/assets");
const runtimePages = ["popup.html"];
const targetDirectories: Record<BrowserTarget, string> = {
  chromium: path.join(root, "ext/build-ch"),
  firefox: path.join(root, "ext/build-ff"),
};
const archives: Record<BrowserTarget, string> = {
  chromium: path.join(root, "ext/feedfathom_ch.zip"),
  firefox: path.join(root, "ext/feedfathom_ff.zip"),
};

const portableExtensionVersion = /^(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){0,3}$/;

function extensionVersion(value: string): string {
  if (
    !portableExtensionVersion.test(value) ||
    value.split(".").some((part) => Number(part) > 65_535)
  ) {
    throw new Error(`Invalid extension version: ${value}`);
  }
  return value;
}

function updateUrl(value: string): string {
  const parsed = URL.parse(value);
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    value.includes("#")
  ) {
    throw new Error("Invalid update URL");
  }
  return parsed.href;
}

export function projectExtensionManifest(
  template: ExtensionManifest,
  target: BrowserTarget,
  options: ProjectionOptions = {},
) {
  const version = extensionVersion(options.version ?? template.version);
  const { background, browser_specific_settings, ...shared } = template;

  if (target === "chromium") {
    const { scripts: _scripts, ...chromiumBackground } = background;
    return {
      ...shared,
      background: chromiumBackground,
      ...(options.chromiumUpdateUrl
        ? { update_url: updateUrl(options.chromiumUpdateUrl) }
        : {}),
      version,
    };
  }

  const { service_worker: _serviceWorker, ...firefoxBackground } = background;
  return {
    ...shared,
    background: firefoxBackground,
    browser_specific_settings: {
      ...browser_specific_settings,
      gecko: {
        ...browser_specific_settings.gecko,
        ...(options.firefoxUpdateUrl
          ? { update_url: updateUrl(options.firefoxUpdateUrl) }
          : {}),
      },
    },
    version,
  };
}

export async function packagedFiles(manifest: ExtensionManifest) {
  const scripts = new Set([
    manifest.background.service_worker,
    ...manifest.content_scripts.flatMap((script) => script.js),
  ]);
  const pages = [manifest.options_ui.page, ...runtimePages];
  const staticFiles = new Set(pages);
  for (const page of pages) {
    const html = await Bun.file(path.join(extensionSource, page)).text();
    new HTMLRewriter()
      .on("script[src]", {
        element(element) {
          scripts.add(element.getAttribute("src") ?? "");
        },
      })
      .on('link[rel="stylesheet"][href]', {
        element(element) {
          staticFiles.add(element.getAttribute("href") ?? "");
        },
      })
      .transform(html);
  }
  return {
    copied: [
      ...Object.values(manifest.icons).map((icon) =>
        path.join(iconSource, icon),
      ),
      ...Array.from(staticFiles, (file) => path.join(extensionSource, file)),
    ],
    entrypoints: Array.from(scripts, (script) =>
      path.join(extensionSource, script.replace(/\.js$/, ".ts")),
    ),
  };
}

async function buildTarget(
  target: BrowserTarget,
  options: ProjectionOptions,
): Promise<void> {
  const directory = targetDirectories[target];
  await rm(directory, { force: true, recursive: true });
  const files = await packagedFiles(manifestTemplate);
  const result = await Bun.build({
    entrypoints: files.entrypoints,
    outdir: directory,
    target: "browser",
  });
  if (!result.success) {
    throw new AggregateError(result.logs, "Extension bundle failed");
  }

  for (const source of files.copied) {
    await copyFile(source, path.join(directory, path.basename(source)));
  }
  await writeFile(
    path.join(directory, "manifest.json"),
    `${JSON.stringify(projectExtensionManifest(manifestTemplate, target, options), null, 2)}\n`,
  );
  const packaged: Record<string, Blob> = {};
  for (const file of (await readdir(directory)).toSorted())
    packaged[file] = Bun.file(path.join(directory, file));
  await Bun.write(
    archives[target],
    new Bun.Archive(packaged, { format: "zip" }),
  );
}

if (import.meta.main) {
  const options = {
    chromiumUpdateUrl: process.env["CHROMIUM_UPDATE_URL"],
    firefoxUpdateUrl: process.env["FIREFOX_UPDATE_URL"],
    version: process.env["EXTENSION_VERSION"] || undefined,
  };
  await Promise.all([
    buildTarget("chromium", options),
    buildTarget("firefox", options),
  ]);
}
