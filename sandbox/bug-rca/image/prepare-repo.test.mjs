import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const bash =
  process.platform === "win32"
    ? "C:/Program Files/Git/bin/bash.exe"
    : "/bin/bash";
const helper = fileURLToPath(new URL("./prepare-repo.sh", import.meta.url));
const hash = (file) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

test("production seed helper: valid full bundle outside repository; reject hash, integrity, ref and prerequisite failures", () => {
  const root = mkdtempSync(path.join(tmpdir(), "rca-seed-"));
  const source = path.join(root, "source");
  mkdirSync(source);
  const git = (...args) =>
    execFileSync("git", ["-C", source, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const run = (file, sha, name, digest = hash(file)) =>
    spawnSync(
      bash,
      [
        helper.replaceAll("\\", "/"),
        file.replaceAll("\\", "/"),
        sha,
        path.join(root, name).replaceAll("\\", "/"),
        digest,
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
      },
    );
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    writeFileSync(path.join(source, "sample.txt"), "first\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    git("branch", "rca-base");
    const bundle = path.join(root, "valid.bundle");
    git("bundle", "create", bundle, "rca-base");
    const valid = run(bundle, base, "valid");
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(
      execFileSync(
        "git",
        ["-C", path.join(root, "valid"), "rev-parse", "HEAD"],
        { encoding: "utf8" },
      ).trim(),
      base,
    );
    assert.equal(run(bundle, base, "hash", "0".repeat(64)).status, 2);
    const damaged = path.join(root, "damaged.bundle");
    writeFileSync(damaged, "invalid bundle\n");
    assert.equal(run(damaged, base, "integrity").status, 2);
    assert.equal(run(bundle, "a".repeat(40), "ref").status, 2);
    writeFileSync(path.join(source, "sample.txt"), "second\n");
    git("commit", "-qam", "second");
    git("branch", "-f", "rca-base");
    const partial = path.join(root, "partial.bundle");
    git("bundle", "create", partial, "rca-base", `^${base}`);
    assert.equal(run(partial, git("rev-parse", "HEAD"), "partial").status, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
