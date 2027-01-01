import { expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const program = await Bun.file("deploy/feedfathom-deploy").text();
const compose = await Bun.file("compose.yml").text();
const stack = await Bun.file("deploy/stack.yml").text();

const environment = [
  "IMAGE_PREFIX=ghcr.io/smartrss/feedfathom",
  `FEEDFATHOM_TAG=${"a".repeat(40)}`,
  "STACK_NAME=feedfathom2sw",
  "POSTGRES_VOLUME_NAME=feedfathom2_postgres_storage_17",
  "REDIS_VOLUME_NAME=feedfathom2_redis_storage",
  "FEEDFATHOM_PORT=3458",
  "FEED_FATHOM_DOMAIN=feeds.example.com",
  "POSTGRES_PASSWORD=with\\ space\\$\\(id\\)",
  "MAIL_DOMAIN=''",
].join("\n");

type Sent = Record<string, string>;

async function run(command: string, changes: Sent = {}) {
  const home = await mkdtemp(join(tmpdir(), "feedfathom-deploy-"));
  const sentDirectory = join(home, "sent");
  await mkdir(join(home, "FeedFathom"));
  const installedScript = join(home, "deploy.sh");
  const installedProgram = join(home, "feedfathom-deploy");
  const deployScript =
    'cd "$1"; source ./deployment.env; env PWD=/ docker stack config -c checked.yml > again.yml; printf "deployed %s" "$POSTGRES_PASSWORD"\n';
  const localProgram = program.replace(
    "/usr/local/lib/feedfathom/deploy.sh",
    installedScript,
  );
  await Bun.write(installedScript, deployScript);
  await Bun.write(installedProgram, localProgram);
  const sent: Sent = {
    "compose.yml": compose,
    "deploy.sh": deployScript,
    "deployment.env": `${environment}\n`,
    "feedfathom-deploy": localProgram,
    "stack.yml": stack,
    ...changes,
  };
  for (const [name, content] of Object.entries(sent)) {
    await Bun.write(join(sentDirectory, name), content);
  }
  const tar = Bun.spawn(
    ["tar", "-cf", "-", "-C", sentDirectory, ...Object.keys(sent)],
    { stdout: "pipe" },
  );
  const process_ = Bun.spawn(["/usr/bin/python3", "-I", installedProgram], {
    env: { HOME: home, SSH_ORIGINAL_COMMAND: command },
    stderr: "pipe",
    stdin: tar.stdout,
    stdout: "pipe",
  });
  const [exitCode, stderr, stdout] = await Promise.all([
    process_.exited,
    new Response(process_.stderr).text(),
    new Response(process_.stdout).text(),
  ]);
  const read = (name: string) =>
    Bun.file(join(home, "FeedFathom", name))
      .text()
      .catch(() => "");
  const [checked, again] = await Promise.all([
    read("checked.yml"),
    read("again.yml"),
  ]);
  return { again, checked, exitCode, stderr, stdout };
}

test("the repo's own stack deploys, with its values taken literally", async () => {
  const result = await run("feedfathom-deploy deploy");
  expect(result.stderr).toBe("");
  expect(result.stdout).toBe("deployed with space$(id)");
  expect(result.exitCode).toBe(0);
});

test("docker deploys the checked file unchanged, dollars included", async () => {
  const { again, checked } = await run("feedfathom-deploy deploy");
  expect(again).toContain("with space$(id)");
  expect(checked).toBe(again.replaceAll("$", "$$$$"));
});

test("a variable only the deploy script has cannot change a checked volume", async () => {
  const { again } = await run("feedfathom-deploy deploy", {
    "compose.yml": compose.replace(
      "- redis_storage:/data",
      "- ${PWD:-redis_storage}:/data",
    ),
  });
  expect(again).toContain("source: redis_storage");
  expect(again).not.toContain("type: bind");
});

test("an older commit with an untagged redis still deploys", async () => {
  const result = await run("feedfathom-deploy deploy", {
    "compose.yml": compose.replace("image: redis:8", "image: redis"),
  });
  expect(result.exitCode).toBe(0);
});

test.each([
  "bash",
  "",
  "feedfathom-deploy deploy; id",
  "/usr/lib/openssh/sftp-server",
])("the key cannot run %p", async (command) => {
  const result = await run(command);
  expect(result.stderr).toContain("refused: this key may only run");
  expect(result.exitCode).toBe(1);
});

const server = "  server:\n    init: true\n";
const inServer = (lines: string) => ({
  "compose.yml": compose.replace(server, `${server}${lines}`),
});

const attacks: [string, Sent, string][] = [
  ["a host mount", inServer("    volumes: ['/:/host']\n"), "volume"],
  ["privileges", inServer("    cap_add: [SYS_ADMIN]\n"), "cap_add"],
  [
    "a file of the manager",
    inServer("    env_file: /etc/passwd\n"),
    "env_file",
  ],
  [
    "a Traefik label",
    {
      "stack.yml": stack.replace(
        "replicas: ${APP_REPLICAS:-1}",
        "labels: [a=b]",
      ),
    },
    "labels",
  ],
  [
    "a foreign image",
    { "compose.yml": compose.replace("image: redis:8", "image: evil/redis:8") },
    "image",
  ],
  [
    "a volume that binds a host folder",
    {
      "stack.yml": stack.replace(
        /redis_storage:\n {4}external: true\n.*\n/,
        "redis_storage:\n    driver_opts: {type: none, o: bind, device: /}\n",
      ),
    },
    "volume",
  ],
  [
    "another network",
    {
      "stack.yml": stack.replace(
        "    driver: overlay",
        "    external: true\n    name: traefik_swarm",
      ),
    },
    "networks",
  ],
  ["another deploy script", { "deploy.sh": "id\n" }, "differs"],
  [
    "another variable",
    { "deployment.env": `${environment}\nDOCKER_HOST=tcp://evil\n` },
    "unexpected variable",
  ],
  [
    "another stack",
    { "deployment.env": environment.replace("feedfathom2sw", "other") },
    "STACK_NAME must be",
  ],
  ["an extra file", { authorized_keys: "ssh-ed25519 x\n" }, "unexpected file"],
];

test.each(attacks)(
  "a deploy with %s is refused",
  async (_, changes, reason) => {
    const result = await run("feedfathom-deploy deploy", changes);
    expect(result.stderr).toContain("refused");
    expect(result.stderr).toContain(reason);
    expect(result.stdout).toBe("");
    expect(result.exitCode).toBe(1);
  },
);
