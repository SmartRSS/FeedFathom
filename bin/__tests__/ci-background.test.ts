import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function run(runnerTemp: string, args: string[], timeout = "5") {
  const process_ = Bun.spawn(["bash", "bin/ci-background.sh", ...args], {
    env: {
      CI_BACKGROUND_TIMEOUT: timeout,
      PATH: process.env["PATH"] ?? "",
      RUNNER_TEMP: runnerTemp,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout] = await Promise.all([
    process_.exited,
    new Response(process_.stdout).text(),
  ]);
  return { exitCode, stdout };
}

test("wait prints each job's output and passes when every job passed", async () => {
  const runnerTemp = await mkdtemp(join(tmpdir(), "ci-background-"));
  await run(runnerTemp, [
    "start",
    "first",
    "bash",
    "-c",
    "sleep 0.3; echo one",
  ]);
  await run(runnerTemp, ["start", "second", "echo", "two"]);

  const result = await run(runnerTemp, ["wait", "first", "second"]);

  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("::group::first\none\n");
  expect(result.stdout).toContain("::group::second\ntwo\n");
});

test("wait fails with a failed job's exit code after printing every job", async () => {
  const runnerTemp = await mkdtemp(join(tmpdir(), "ci-background-"));
  await run(runnerTemp, [
    "start",
    "failing",
    "bash",
    "-c",
    "echo broke; exit 3",
  ]);
  await run(runnerTemp, ["start", "passing", "echo", "fine"]);

  const result = await run(runnerTemp, ["wait", "failing", "passing"]);

  expect(result.exitCode).toBe(3);
  expect(result.stdout).toContain("broke");
  expect(result.stdout).toContain("fine");
});

test("wait gives up on a job that never finishes", async () => {
  const runnerTemp = await mkdtemp(join(tmpdir(), "ci-background-"));
  await run(runnerTemp, ["start", "stuck", "sleep", "3"]);

  const result = await run(runnerTemp, ["wait", "stuck"], "1");

  expect(result.exitCode).toBe(124);
});
