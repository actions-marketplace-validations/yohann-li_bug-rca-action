import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createGitHubApi } from "./github-api.mjs";
import { input, parseGitHubEvent } from "./github-event.mjs";

export async function publish(env, fetchImpl) {
  const event = await parseGitHubEvent(env);
  if (event.skipped) return false;
  const file = input(env, "comment-path");
  const root = await realpath(env.RUNNER_TEMP);
  const resolved = await realpath(file);
  const relative = path.relative(root, resolved);
  const info = await lstat(file);
  if (
    !path.isAbsolute(file) ||
    !relative ||
    relative.split(path.sep)[0] === ".." ||
    path.isAbsolute(relative) ||
    path.resolve(file) !== resolved ||
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > 256 * 1024
  )
    throw Error("Invalid Bug RCA comment file.");
  const { repo, issue, runId, attempt, body } = JSON.parse(
    await readFile(file, "utf8"),
  );
  if (
    repo !== event.repo ||
    issue !== event.issueNumber ||
    !/^[1-9][0-9]*$/.test(runId) ||
    runId !== env.GITHUB_RUN_ID ||
    !/^[1-9][0-9]*$/.test(attempt) ||
    attempt !== env.GITHUB_RUN_ATTEMPT ||
    typeof body !== "string" ||
    body.length > 64_000 ||
    !body.startsWith("## Bug RCA\n")
  )
    throw Error(
      "The Bug RCA comment does not match this Issue and run attempt.",
    );
  const api = createGitHubApi({
    baseUrl: env.GITHUB_API_URL || undefined,
    token: input(env, "github-token"),
    repo: event.repo,
    fetchImpl,
  });
  if ((event.issue ?? (await api.getIssue(issue))).pull_request)
    throw Error("The comment target must be an Issue.");
  await api.postComment(issue, body);
  return true;
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  publish(process.env).catch(() => {
    console.error("Bug RCA could not validate or post the issue comment.");
    process.exitCode = 1;
  });
}
