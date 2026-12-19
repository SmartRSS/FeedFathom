import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

type Step = { name?: string; run?: string };
type Job = {
  env?: Record<string, string>;
  needs?: string | string[];
  steps?: Step[];
};
type Workflow = { env?: Record<string, string>; jobs: Record<string, Job> };

async function readWorkflow(path: string): Promise<Workflow> {
  return Bun.YAML.parse(await Bun.file(path).text()) as Workflow;
}

const releaseWorkflow = await readWorkflow(".github/workflows/release.yml");
const extensionReleaseWorkflow = await readWorkflow(
  ".github/workflows/extension-release.yml",
);
const redeployWorkflow = await readWorkflow(".github/workflows/redeploy.yml");
const deployWorkflow = await readWorkflow(
  ".github/workflows/deploy-production.yml",
);
const pagesWorkflow = await readWorkflow(".github/workflows/pages.yml");

function needsOf(workflow: Workflow, id: string): string[] {
  const needs = workflow.jobs[id]?.needs;
  if (needs === undefined) return [];
  return typeof needs === "string" ? [needs] : [...needs];
}

function ancestors(
  workflow: Workflow,
  id: string,
  stopAt?: string,
): Set<string> {
  const found = new Set<string>();
  const pending = needsOf(workflow, id);
  while (pending.length > 0) {
    const need = pending.pop();
    if (need === undefined || need === stopAt || found.has(need)) continue;
    found.add(need);
    pending.push(...needsOf(workflow, need));
  }
  return found;
}

function stepScript(
  workflow: Workflow,
  jobId: string,
  stepName: string,
): string {
  const step = workflow.jobs[jobId]?.steps?.find((s) => s.name === stepName);
  if (step?.run === undefined) throw new Error(`no run step "${stepName}"`);
  return step.run;
}

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), "release-pipeline-"));
}

async function executable(path: string, body: string): Promise<void> {
  await Bun.write(path, body);
  await chmod(path, 0o755);
}

async function runStep(
  script: string,
  options: { cwd: string; bin: string; env: Record<string, string> },
) {
  const scriptPath = join(options.cwd, "step.sh");
  await Bun.write(scriptPath, script);
  const process_ = Bun.spawn(["bash", "-e", scriptPath], {
    cwd: options.cwd,
    env: {
      ...options.env,
      PATH: `${options.bin}:${dirname(process.execPath)}:${process.env["PATH"]}`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process_.stdout).text(),
    new Response(process_.stderr).text(),
    process_.exited,
  ]);
  return { exitCode, stderr, stdout };
}

const repoRoot = process.cwd();

async function versionAt(instant: string): Promise<number[]> {
  const directory = await scratch();
  const bin = join(directory, "bin");
  await mkdir(bin);
  await executable(
    join(bin, "release-version.sh"),
    await readFile(join(repoRoot, "bin/release-version.sh"), "utf8"),
  );
  const output = join(directory, "output");
  const result = await runStep(
    stepScript(releaseWorkflow, "build_images", "Compute version"),
    {
      bin,
      cwd: directory,
      env: { GITHUB_OUTPUT: output, RELEASE_TIMESTAMP: instant },
    },
  );
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  const line = await readFile(output, "utf8");
  return line.trim().replace("version=", "").split(".").map(Number);
}

function compareVersions(left: number[], right: number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

test("the release version keeps rising across the turn of a century", async () => {
  const before = await versionAt("2099-12-31T23:59:59Z");
  const after = await versionAt("2100-01-01T00:00:00Z");
  expect(compareVersions(after, before)).toBeGreaterThan(0);
});

test("a release version from now sorts above every version the two-digit year issued", async () => {
  const now = await versionAt("2026-11-23T00:00:00Z");
  expect(compareVersions(now, [26, 466, 2439, 70])).toBeGreaterThan(0);
});

test("a release deploys and promotes only after its smoke and its turn", () => {
  const names = (job: string) =>
    (releaseWorkflow.jobs[job]?.steps ?? []).map((step) => step.name);
  const build = names("build_images");
  const smoke = build.indexOf("Smoke the images under test");
  expect(smoke).toBeGreaterThan(-1);
  expect(
    build.indexOf("Require the published images to be the smoked ones"),
  ).toBeGreaterThan(smoke);
  expect(needsOf(releaseWorkflow, "publish")).toEqual(["build_images"]);
  expect(names("publish").at(-1)).toBe("Wait for older merges to finish");
  expect(needsOf(releaseWorkflow, "deploy")).toEqual(["publish"]);
  expect(needsOf(releaseWorkflow, "promote")).toEqual(["publish"]);
});

test("extension signing runs in its own workflow and overlaps AMO signing with Chromium packing", () => {
  expect(releaseWorkflow.jobs["build_extension"]).toBeUndefined();
  expect(releaseWorkflow.jobs["pages"]).toBeUndefined();
  expect(needsOf(releaseWorkflow, "create_release")).toContain("build_images");
  expect(needsOf(releaseWorkflow, "create_release")).toContain("promote");

  expect(needsOf(extensionReleaseWorkflow, "build_extension")).toEqual([]);
  const names = (
    extensionReleaseWorkflow.jobs["build_extension"]?.steps ?? []
  ).map((step) => step.name);
  const startSign = names.indexOf("Start Firefox AMO signing or polling");
  const packCrx = names.indexOf("Pack Chromium extension");
  const waitSign = names.indexOf(
    "Wait for AMO and publish or save pending state",
  );
  expect(startSign).toBeGreaterThan(-1);
  expect(packCrx).toBeGreaterThan(startSign);
  expect(waitSign).toBeGreaterThan(packCrx);
  expect(needsOf(extensionReleaseWorkflow, "pages")).toEqual([
    "build_extension",
  ]);
});

test("release-version.sh derives the version from the workflow run's run_started_at", async () => {
  const directory = await scratch();
  const bin = join(directory, "bin");
  await mkdir(bin);
  await executable(
    join(bin, "gh"),
    `#!/usr/bin/env bash\nprintf '2026-12-05T16:55:19Z\\n'\n`,
  );
  const result = await runStep(
    `"${join(repoRoot, "bin/release-version.sh")}"`,
    {
      bin,
      cwd: directory,
      env: { GITHUB_REPOSITORY: "owner/repo", GITHUB_RUN_ID: "42" },
    },
  );
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout.trim()).toBe("126.439.2015.29");
});

test("a manual redeploy reaches deploy only through await_turn after smoke", () => {
  expect(ancestors(redeployWorkflow, "deploy")).toContain("release_smoke");
  expect(ancestors(redeployWorkflow, "deploy")).toContain(
    "validate_deploy_tag",
  );
  const bypassing = ancestors(redeployWorkflow, "deploy", "await_turn");
  expect(bypassing).not.toContain("release_smoke");
  expect(bypassing).not.toContain("validate_deploy_tag");
});

const fakeGh = `#!/usr/bin/env bash
set -euo pipefail
command=$1
shift
if [[ "$command" == api ]]; then
  page=1 filter="" pattern='[?&]page=([0-9]+)'
  while (($#)); do
    case "$1" in
      --jq) filter=$2; shift ;;
      *) if [[ "$1" =~ $pattern ]]; then page=\${BASH_REMATCH[1]}; fi ;;
    esac
    shift
  done
  printf '%s\\n' "$page" >> "$FAKE_GH/pages"
  if [[ -f "$FAKE_GH/page-$page.json" ]]; then
    jq -r "\${filter:-.}" "$FAKE_GH/page-$page.json"
  else
    printf '[]\\n'
  fi
elif [[ "$command $1" == "release download" ]]; then
  printf '%s\\n' "$2" >> "$FAKE_GH/downloads"
  while [[ "$1" != --output ]]; do shift; done
  if [[ "$2" == - ]]; then printf 'previous-hash'; else printf 'asset' > "$2"; fi
elif [[ "$command $1" == "release view" ]]; then
  printf '2026-10-01T12:00:00Z\\n'
else
  exit 64
fi
`;

const newestPage = Array.from({ length: 100 }, (_, index) => ({
  assets: [{ name: "notes.txt" }],
  draft: false,
  prerelease: index % 2 === 0,
  tag_name: `release-${index}`,
}));

const olderPage = [
  {
    assets: [{ name: "extension-content-hash.txt" }],
    draft: false,
    prerelease: true,
    tag_name: "staging-with-hash",
  },
  {
    assets: [
      { name: "extension-content-hash.txt" },
      { name: "feedfathom-firefox-1.xpi" },
    ],
    draft: false,
    prerelease: false,
    tag_name: "v-with-xpi",
  },
];

async function releaseFixture() {
  const directory = await scratch();
  const bin = join(directory, "bin");
  const gh = join(directory, "gh");
  await mkdir(bin);
  await mkdir(gh);
  await executable(join(bin, "gh"), fakeGh);
  await executable(
    join(bin, "unzip"),
    `#!/bin/sh\nprintf '{"version":"126.1.1.1"}'\n`,
  );
  await Bun.write(join(gh, "page-1.json"), JSON.stringify(newestPage));
  await Bun.write(join(gh, "page-2.json"), JSON.stringify(olderPage));
  await Bun.write(join(gh, "page-3.json"), JSON.stringify(olderPage));
  const env = {
    FAKE_GH: gh,
    GITHUB_ENV: join(directory, "env"),
    GITHUB_OUTPUT: join(directory, "output"),
    GITHUB_REPOSITORY: "owner/repo",
  };
  return { bin, cwd: directory, env };
}

test("the content-hash lookup finds a previous stable release past the first page", async () => {
  const fixture = await releaseFixture();
  const hashFile = join(fixture.cwd, "previous-hash.txt");
  const result = await runStep(
    `"${join(repoRoot, "bin/previous-extension-hash.sh")}" "${hashFile}"`,
    fixture,
  );
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("Comparing against v-with-xpi");
  expect(await readFile(hashFile, "utf8")).toBe("previous-hash");
  expect(await readFile(join(fixture.env.FAKE_GH, "pages"), "utf8")).toBe(
    "1\n2\n",
  );
});

test("the docs deploy republishes an extension from past the first page", async () => {
  const fixture = await releaseFixture();
  const result = await runStep(
    stepScript(pagesWorkflow, "pages", "Publish extension files to docs"),
    { ...fixture, env: { ...fixture.env, BUILD_DATE: "" } },
  );
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("Republishing the extension from v-with-xpi");
  expect(await readFile(join(fixture.env.FAKE_GH, "pages"), "utf8")).toBe(
    "1\n2\n",
  );
});

test("the deploy job hands production its port as FEEDFATHOM_PORT", async () => {
  const deploy = deployWorkflow.jobs["deploy"];
  expect(deploy?.env?.["FEEDFATHOM_PORT"]).toBe("${{ vars.FEEDFATHOM_PORT }}");
  const list = /variables=\(([^)]*)\)/.exec(
    stepScript(
      deployWorkflow,
      "deploy",
      "Generate protected deployment environment",
    ),
  );
  const names = list?.[1]?.split(/\s+/).filter(Boolean) ?? [];
  expect(names).toContain("FEEDFATHOM_PORT");
  const defined = { ...deployWorkflow.env, ...deploy?.env };
  expect(names.filter((name) => !(name in defined))).toEqual([]);
  const script = await Bun.file("deploy/deploy.sh").text();
  expect(script).not.toContain("SERVER_HOST_PORT");
});
