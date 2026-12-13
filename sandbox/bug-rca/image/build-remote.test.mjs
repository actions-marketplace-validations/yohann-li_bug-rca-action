import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
test("remote build requires a host and sends only Dockerfile inputs", () => {
  const root = mkdtempSync(path.join(tmpdir(), "rca-build-"));
  try {
    const image = path.join(root, "image");
    const inputs = [
      "Dockerfile",
      "acpx/package.json",
      "acpx/package-lock.json",
      "playwright-mcp.json",
      "entrypoint.sh",
      "prepare-repo.sh",
    ];
    mkdirSync(path.join(image, "acpx"), { recursive: true });
    mkdirSync(path.join(image, "repos"));
    for (const file of [...inputs, "build-remote.sh"]) {
      copyFileSync(new URL("./" + file, import.meta.url), path.join(image, file));
    }
    const hook = "repos/example.setup.sh";
    writeFileSync(path.join(image, hook), "#!/bin/sh\nprintf '{}\\n'\n");
    for (const file of [".env", "acpx/local.json", "repos/notes.txt", "repos/.gitkeep", "repos/old copy.setup.sh"]) {
      writeFileSync(path.join(image, file), "local file outside the build inputs");
    }

    const fake = path.join(root, "fake-ssh");
    const commandsPath = path.join(root, "commands");
    const archivePath = path.join(root, "context.tar").replaceAll("\\", "/");
    writeFileSync(fake, [
      "#!/usr/bin/env bash",
      'printf "%s\\n" "$*" >> "$RCA_TEST_COMMANDS"',
      'if [[ "$*" == *" docker build "* ]]; then',
      '  cat >"$RCA_TEST_ARCHIVE"',
      'else',
      '  cat >/dev/null',
      'fi',
      '',
    ].join("\n"));
    chmodSync(fake, 0o755);
    const bash =
      process.platform === "win32"
        ? "C:/Program Files/Git/bin/bash.exe"
        : "/bin/bash";
    const script = path.join(image, "build-remote.sh").replaceAll("\\", "/");
    const host = "docker-build.example.invalid";
    const env = {
      ...process.env,
      BUG_RCA_SSH_BIN: fake.replaceAll("\\", "/"),
      RCA_TEST_COMMANDS: commandsPath.replaceAll("\\", "/"),
      RCA_TEST_ARCHIVE: archivePath,
      PLAYWRIGHT_MCP_VERSION: "0.0.83",
      PLAYWRIGHT_VERSION: "1.64.0-alpha-1790635538000",
    };
    const run = (args, overrides = {}) => spawnSync(bash, [script, ...args], {
      env: { ...env, ...overrides },
      input: "",
      encoding: "utf8",
      timeout: 15000,
    });
    const archivedFiles = () => {
      const archive = spawnSync(bash, ["-c", "tar -tf -"], {
        input: readFileSync(archivePath),
        encoding: "utf8",
        timeout: 15000,
      });
      assert.equal(archive.status, 0, archive.stderr);
      return archive.stdout.trim().split(/\r?\n/).sort();
    };

    const valid = run([host]);
    assert.equal(valid.status, 0, valid.stderr);
    assert.deepEqual(archivedFiles(), [...inputs, "repos/", hook].sort());
    unlinkSync(path.join(image, hook));
    const secondRun = run([host]);
    assert.equal(secondRun.status, 0, secondRun.stderr);
    assert.deepEqual(archivedFiles(), [...inputs, "repos/"].sort());
    const commands = readFileSync(commandsPath, "utf8");
    const remoteCalls = commands.trim().split(/\r?\n/);
    assert.equal(remoteCalls.length, 6);
    assert.ok(remoteCalls.every((call) => call.includes(" -- " + host + " ")));
    assert.match(commands, /--file Dockerfile --build-arg ACPX_REFRESH=\d+-\d+ --build-arg DEBIAN_MIRROR=/);
    assert.doesNotMatch(commands, /CLAUDE_CODE_VERSION/);
    assert.match(commands, /-t bug-rca-sandbox:acpx/);
    const refreshes = [...commands.matchAll(/--build-arg ACPX_REFRESH=(\d+-\d+)/g)].map((match) => match[1]);
    assert.equal(refreshes.length, 2);
    assert.notEqual(refreshes[0], refreshes[1]);
    for (const args of [[], [""], [host, "extra"]]) {
      const result = run(args);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /explicit host is required/);
    }
    assert.match(run(["invalid host"]).stderr, /Invalid host/);
    assert.equal(run([host], { BUG_RCA_DEBIAN_MIRROR: "http://mirror.invalid;id" }).status, 1);
    for (const version of ["latest", "^1.64.0", "1.64.0;id", "1.64"]) {
      assert.equal(run([host], { PLAYWRIGHT_VERSION: version }).status, 1);
    }
    unlinkSync(path.join(image, "playwright-mcp.json"));
    const missingInput = run([host]);
    assert.equal(missingInput.status, 1);
    assert.match(missingInput.stderr, /Build input must be a regular file: playwright-mcp\.json/);
    assert.equal(readFileSync(commandsPath, "utf8"), commands);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sandbox image resolves ACP and browser tooling from the same install", () => {
  const pkg = JSON.parse(readFileSync(new URL("./acpx/package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(readFileSync(new URL("./acpx/package-lock.json", import.meta.url), "utf8"));
  assert.deepEqual(lock.packages[""].dependencies, pkg.dependencies);
  assert.ok(!lock.packages["node_modules/@zed-industries/claude-agent-acp"]);
  for (const name of [
    "acpx",
    "@agentclientprotocol/claude-agent-acp",
    "@agentclientprotocol/codex-acp",
    "@anthropic-ai/claude-code",
    "@openai/codex",
    "@modelcontextprotocol/sdk",
  ]) {
    assert.equal(pkg.dependencies[name], "latest");
    assert.match(lock.packages["node_modules/" + name].version, /^\d+\.\d+\.\d+$/);
  }
  assert.ok(lock.packages["node_modules/@openai/codex-linux-x64"]);

  const dockerfile = readFileSync(new URL("./Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /COPY acpx\/package\.json acpx\/package-lock\.json \/opt\/rca\/acpx\//);
  assert.match(dockerfile, /npm ci --prefix \/opt\/rca\/acpx/);
  assert.match(dockerfile, /npm install --prefix \/opt\/rca\/acpx --package-lock-only --save-exact/);
  assert.match(dockerfile, /ARG ACPX_REFRESH\s+RUN test -n "\$ACPX_REFRESH"/);
  assert.match(dockerfile, /npm install[^\n]*--prefer-online[^]*\bacpx@latest\b[^]*@agentclientprotocol\/claude-agent-acp@latest[^]*@agentclientprotocol\/codex-acp@latest[^]*@anthropic-ai\/claude-code@latest[^]*@openai\/codex@latest[^]*@modelcontextprotocol\/sdk@latest[^]*&& npm ci/);
  assert.doesNotMatch(dockerfile, /CLAUDE_CODE_VERSION|MCP_SDK_VERSION/);
  assert.match(dockerfile, /NODE_PATH=\/opt\/rca\/acpx\/node_modules/);
  assert.match(dockerfile, /node_modules\/\.bin\/claude \/usr\/local\/bin\/claude/);
  assert.match(dockerfile, /node_modules\/\.bin\/codex \/usr\/local\/bin\/codex/);
  assert.match(dockerfile, /node_modules\/\.bin\/playwright install --with-deps chromium/);
  assert.doesNotMatch(dockerfile, /npm install -g|npx |claude-mcp\.json|CLAUDE_CONFIG_DIR|--omit=optional/);
  assert.match(dockerfile, /--cache \/tmp\/rca-acpx-npm-cache/);
  assert.match(dockerfile, /npm_config_store_dir=\/workspace\/\.rca\/runtime\/pnpm-store/);
  assert.match(dockerfile, /npm ci --prefix \/opt\/rca\/acpx[^]*ENV NODE_PATH=[^]*npm_config_ignore_scripts=true/);
  assert.doesNotMatch(dockerfile, /\/home\/node\/\.pnpm-store/);

  const entrypoint = readFileSync(new URL("./entrypoint.sh", import.meta.url), "utf8");
  assert.match(entrypoint, /^mkdir -p [^\n]*"\$npm_config_store_dir"/m);
});
