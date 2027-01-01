import { expect, test } from "bun:test";
import { chmod, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = await Bun.file("deploy/deploy.sh").text();

function shellFunction(name: string): string {
  const found = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, "m").exec(
    script,
  )?.[0];
  if (found === undefined) throw new Error(`no ${name}()`);
  return found;
}

const fakeDocker = `#!/usr/bin/env bash
tick=$(< "$FAKE/tick")
state() {
  if [[ -f "$FAKE/$1.$tick" ]]; then cat "$FAKE/$1.$tick"
  elif [[ -f "$FAKE/$1" ]]; then cat "$FAKE/$1"
  fi
}
case "$1 $2" in
  "stack services") state services ;;
  "service inspect")
    case "$4" in
      *UpdateStatus*) state "$5.status"; echo ;;
      *ContainerSpec.Image*) state "$5.image" ;;
      *Replicas*) state "$5.replicas" ;;
    esac
    ;;
  "service ps") state "\${!#}.tasks" ;;
  *)
    shift 3
    for id in "$@"; do state "task.$id"; done
    ;;
esac
`;

const fakeSleep = `#!/usr/bin/env bash
printf '%s\\n' "$(( $(< "$FAKE/tick") + 1 ))" > "$FAKE/tick"
`;

type Files = Record<string, string>;

const newServer = "server:new@sha256:2";
const oldServer = "server:old@sha256:1";

const redisSettled: Files = {
  "ff_redis.image": "redis:8",
  "ff_redis.replicas": "1",
  "ff_redis.tasks": "r1",
  "task.r1": "redis:8 running",
};

async function waitForRollout(files: Files) {
  const directory = await mkdtemp(join(tmpdir(), "deploy-rollout-"));
  const bin = join(directory, "bin");
  await Bun.write(join(bin, "docker"), fakeDocker);
  await Bun.write(join(bin, "sleep"), fakeSleep);
  await chmod(join(bin, "docker"), 0o755);
  await chmod(join(bin, "sleep"), 0o755);
  await Bun.write(join(directory, "tick"), "0\n");
  for (const [name, content] of Object.entries(files)) {
    await Bun.write(join(directory, name), `${content}\n`);
  }
  const harness = [
    "set -Eeuo pipefail",
    shellFunction("rollout_state"),
    shellFunction("service_converged"),
    shellFunction("wait_for_rollout"),
    "STACK_NAME=ff",
    "ROLLOUT_STARTED=1000",
    "wait_for_rollout",
  ].join("\n");
  const process_ = Bun.spawn(["bash", "-c", harness], {
    env: { FAKE: directory, PATH: `${bin}:${process.env["PATH"]}` },
    stderr: "pipe",
    stdout: "ignore",
  });
  const [exitCode, stderr] = await Promise.all([
    process_.exited,
    new Response(process_.stderr).text(),
  ]);
  const ticks = Number(await Bun.file(join(directory, "tick")).text());
  return { exitCode, stderr, ticks };
}

test("the wait ends once the updated service completes on the new image and the others are settled", async () => {
  const result = await waitForRollout({
    ...redisSettled,
    services: "ff_server\nff_redis",
    "ff_server.image": newServer,
    "ff_server.replicas": "2",
    "ff_server.status": "completed 500",
    "ff_server.status.1": "updating 1001",
    "ff_server.status.2": "updating 1001",
    "ff_server.status.3": "completed 1001",
    "ff_server.tasks": "s1\ns2",
    "task.s1": `${oldServer} running`,
    "task.s2": `${oldServer} running`,
    "task.s1.2": `${newServer} running`,
    "task.s2.2": `${newServer} running`,
    "task.s1.3": `${newServer} running`,
    "task.s2.3": `${newServer} running`,
  });

  expect(result.exitCode).toBe(0);
  expect(result.ticks).toBe(3);
});

test("the wait fails as soon as this deploy's update rolls back", async () => {
  const result = await waitForRollout({
    ...redisSettled,
    services: "ff_server\nff_redis",
    "ff_server.image": newServer,
    "ff_server.replicas": "1",
    "ff_server.status": "updating 1001",
    "ff_server.status.1": "rollback_started 1001",
    "ff_server.tasks": "s1",
    "task.s1": `${oldServer} running`,
  });

  expect(result.exitCode).toBe(1);
  expect(result.ticks).toBe(1);
  expect(result.stderr).toContain(
    "ff_server update stopped in state rollback_started",
  );
});

test("a rollback left by an earlier deploy does not fail a service this deploy left alone", async () => {
  const result = await waitForRollout({
    ...redisSettled,
    services: "ff_redis",
    "ff_redis.status": "rollback_completed 500",
  });

  expect(result.exitCode).toBe(0);
  expect(result.ticks).toBe(0);
});

test("the wait fails when docker cannot list the stack's services", async () => {
  const result = await waitForRollout({});

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("The stack lists no services");
});

test("a redeploy that changes nothing ends at once", async () => {
  const result = await waitForRollout({
    services: "ff_server",
    "ff_server.image": newServer,
    "ff_server.replicas": "1",
    "ff_server.status": "completed 500",
    "ff_server.tasks": "s1",
    "task.s1": `${newServer} running`,
  });

  expect(result.exitCode).toBe(0);
  expect(result.ticks).toBe(0);
});

test("the wait holds while a replica of the new image is still starting", async () => {
  const result = await waitForRollout({
    services: "ff_server",
    "ff_server.image": newServer,
    "ff_server.replicas": "2",
    "ff_server.status": "completed 1001",
    "ff_server.tasks": "s1\ns2",
    "task.s1": `${newServer} running`,
    "task.s2": `${newServer} starting`,
    "task.s2.2": `${newServer} running`,
  });

  expect(result.exitCode).toBe(0);
  expect(result.ticks).toBe(2);
});

test("a service with no replicas counts as settled", async () => {
  const result = await waitForRollout({
    services: "ff_migrator",
    "ff_migrator.image": "migrator:new",
    "ff_migrator.replicas": "0",
  });

  expect(result.exitCode).toBe(0);
  expect(result.ticks).toBe(0);
});
