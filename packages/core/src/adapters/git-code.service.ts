import { execFile, ExecFileException } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const CLONE_TIMEOUT_MS = 10 * 60 * 1000;
const UPDATE_TIMEOUT_MS = 5 * 60 * 1000;
export const GIT_LOG_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const GIT_SSH_COMMAND =
  'ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes';
const REPO_NAME_REGEX = /^[A-Za-z0-9._-]+$/;
const FULL_SHA_REGEX = /^[0-9a-f]{40}$/;
/** The only ref allowed in the isolated clone and the default branch inside the sandbox. */
export const ISOLATED_CLONE_REF = 'refs/heads/rca-base';
/** Retry delay when concurrent fetches contend for a .git/*.lock file. */
const LOCK_RETRY_DELAY_MS = 2_000;

interface GitCommandOptions {
  cwd?: string;
  timeout: number;
}

function toError(value: unknown): Error {
  if (value instanceof Error) {
    return value;
  }
  if (
    value &&
    typeof value === 'object' &&
    'message' in value &&
    typeof (value as { message?: unknown }).message === 'string'
  ) {
    // Preserve the exit code and stderr across realms where instanceof may fail, such as Jest's VM.
    const source = value as {
      message: string;
      code?: unknown;
      stderr?: unknown;
    };
    return Object.assign(new Error(source.message), {
      code: source.code,
      stderr: source.stderr,
    });
  }
  return new Error('unknown error');
}

export function execGit(
  args: string[],
  options: GitCommandOptions,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd: options.cwd,
        timeout: options.timeout,
        maxBuffer: MAX_BUFFER_BYTES,
        env: { ...process.env, GIT_SSH_COMMAND },
        windowsHide: true,
      },
      (error: ExecFileException | null, stdout: string, stderr: string) => {
        if (error) {
          // execFile passes stderr separately. Attach it for Git error summaries, lock detection,
          // and missing-object checks. A mock that sets error.stderr directly hides this distinction.
          const wrapped = toError(error) as Error & {
            stderr?: unknown;
          };
          if (typeof wrapped.stderr !== 'string' || !wrapped.stderr) {
            wrapped.stderr = stderr;
          }
          reject(wrapped);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

function resolveRepoName(gitUrl: string): string | null {
  const trimmed = gitUrl.trim();
  if (!trimmed) {
    return null;
  }
  let normalized = trimmed.replaceAll('\\', '/');
  const scpLikeMatch = /^[^@/]+@[^:/]+:(.+)$/.exec(normalized);
  if (scpLikeMatch) {
    normalized = scpLikeMatch[1];
  }
  const lastSegment = normalized.split('/').filter(Boolean).pop() ?? '';
  const name = lastSegment.replace(/\.git$/i, '').trim();
  if (!name || name === '.' || name === '..') {
    return null;
  }
  return REPO_NAME_REGEX.test(name) ? name : null;
}

const gitFailureKinds = [
  'transport',
  'access_denied',
  'missing_ref',
  'origin_mismatch',
  'locked',
  'invalid_revision',
  'missing_commit',
  'not_ancestor',
  'command',
  'unknown',
] as const;

/** Only these fixed labels may cross into analysis records or traces. */
export function gitFailureKind(
  error: unknown,
): (typeof gitFailureKinds)[number] {
  const git = error as
    (NodeJS.ErrnoException & { cause?: unknown; stderr?: unknown }) | null;
  const classified = gitFailureKinds.find((kind) => kind === git?.cause);
  if (classified) return classified;
  const detail =
    typeof git?.stderr === 'string' && git.stderr.trim()
      ? git.stderr
      : git?.message;
  if (typeof detail === 'string') {
    if (
      /could not resolve host|failed to connect|connection (?:timed out|reset|refused)|timed out|early EOF|TLS connection was non-properly terminated/i.test(
        detail,
      )
    )
      return 'transport';
    if (
      /permission denied|authentication failed|returned error: (?:401|403)/i.test(
        detail,
      )
    )
      return 'access_denied';
    if (/couldn't find remote ref|remote branch .+ not found/i.test(detail))
      return 'missing_ref';
  }
  if (
    typeof git?.code === 'string' &&
    ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND'].includes(git.code)
  )
    return 'transport';
  if (git?.code === 'EACCES' || git?.code === 'EPERM') return 'access_denied';
  return typeof git?.code === 'number' ? 'command' : 'unknown';
}

export function summarizeGitError(error: unknown): string {
  let detail = '';
  if (error && typeof error === 'object') {
    const stderr = (error as { stderr?: unknown }).stderr;
    const message = (error as { message?: unknown }).message;
    if (typeof stderr === 'string' && stderr.trim()) {
      detail = stderr.trim();
    } else if (typeof message === 'string' && message.trim()) {
      detail = message.trim();
    }
  } else {
    detail = String(error);
  }
  const lines = detail
    .split('\n')
    .map((line) => line.replace(/\r$/, '').trim())
    .filter(Boolean);
  // Git may emit progress first, such as "Cloning into ..." or "From ...".
  // Prefer the first fatal: or error: line when identifying the cause.
  const reason =
    lines.find((line) => /^(fatal|error):/i.test(line)) ?? lines[0] ?? '';
  return reason.slice(0, 300);
}

/** Lock contention during concurrent Git operations, such as an existing shallow.lock. */
function isLockError(error: unknown): boolean {
  return /Unable to create '[^']*\.lock'/i.test(summarizeGitError(error));
}

/** Numeric exit status from execFile. A nonnumeric error.code indicates abnormal termination. */
function gitExitCode(error: unknown): number | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'number' ? code : null;
}

function assertBranchName(branch: string): string {
  const targetBranch = branch.trim();
  if (
    !targetBranch ||
    targetBranch.startsWith('-') ||
    /[\s:]/.test(targetBranch)
  ) {
    throw new TypeError(
      'Invalid branch name: provide a non-empty branch name that does not start with - or contain whitespace',
    );
  }
  return targetBranch;
}

function normalizeBaseSha(baseSha: string, branch: string): string {
  const sha = baseSha.trim().toLowerCase();
  if (!FULL_SHA_REGEX.test(sha))
    throw new TypeError(
      `Invalid baseSha (${baseSha.slice(0, 50)}): must be a full 40-character hexadecimal commit SHA; copy the full SHA from origin/${branch} history and retry`,
      { cause: 'invalid_revision' },
    );
  return sha;
}

class GitIsolationError extends Error {}

export class GitCodeService {
  constructor(private readonly cacheRoot: string) {}

  private async initializeCache(
    gitUrl: string,
    branch: string,
    repoDir: string,
  ): Promise<void> {
    const cacheRoot = path.dirname(repoDir);
    await mkdir(cacheRoot, { recursive: true });
    const entries = await readdir(repoDir).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      },
    );
    if (entries?.includes('.git') && (await this.isGitRepository(repoDir)))
      return;
    if (entries?.length)
      throw new TypeError(
        `Directory gitcode/${path.basename(repoDir)} already exists, is non-empty, and is not a Git repository: clean it up manually and retry`,
      );
    const staging = await mkdtemp(path.join(cacheRoot, '.clone-'));
    try {
      await execGit(
        ['clone', '--branch', branch, '--', gitUrl.trim(), staging],
        {
          timeout: CLONE_TIMEOUT_MS,
        },
      );
      await this.publishCache(staging, repoDir, entries !== undefined);
    } catch (error) {
      throw new Error(
        `Failed to clone repository: ${summarizeGitError(error)}; verify that the Git URL and branch exist and that SSH keys have access to the repository`,
        { cause: gitFailureKind(error) },
      );
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  private async publishCache(
    staging: string,
    repoDir: string,
    removeEmpty: boolean,
  ) {
    for (let retries = 0; ; retries++) {
      try {
        if (removeEmpty)
          await rmdir(repoDir).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          });
        await rename(staging, repoDir);
        return;
      } catch (error) {
        if (await this.isGitRepository(repoDir)) return;
        const code = (error as NodeJS.ErrnoException).code;
        if (
          retries >= 4 ||
          !['EPERM', 'EBUSY', 'ENOTEMPTY', 'EEXIST'].includes(code ?? '')
        )
          throw error;
        // Windows can report EPERM while a concurrent publisher is removing the empty directory.
        await delay(50);
      }
    }
  }

  /** Lock retry delay. Tests can set it to zero. */
  protected lockRetryDelayMs = LOCK_RETRY_DELAY_MS;

  /**
   * Clone into a temporary directory on a cold cache before publishing gitcode/<repo>.
   * Return the commit at origin/<branch>. A caller-pinned revision can use a verified branch cache.
   * Leave the shared working tree intact by avoiding checkout and pull.
   */
  async fetchBranch(
    gitUrl: string,
    branch: string,
    cachedForSha?: string,
  ): Promise<{ repoDir: string; baseSha: string }> {
    const repoName = resolveRepoName(gitUrl);
    if (!repoName) {
      throw new TypeError(
        'Cannot parse repository name from Git URL: verify the URL uses git@host:group/repo.git or https://host/group/repo.git',
      );
    }
    const targetBranch = assertBranchName(branch);
    const sha =
      cachedForSha === undefined
        ? undefined
        : normalizeBaseSha(cachedForSha, targetBranch);
    const repoDir = path.join(
      this.cacheRoot,
      createHash('sha256').update(gitUrl.trim()).digest('hex'),
    );
    if (!(await this.isGitRepository(repoDir))) {
      await this.initializeCache(gitUrl, targetBranch, repoDir);
    }
    if (sha) {
      const cachedTip = await this.cachedBranchContaining(
        repoDir,
        gitUrl,
        targetBranch,
        sha,
      );
      if (cachedTip) return { repoDir, baseSha: cachedTip };
    }

    const fetchArgs = [
      'fetch',
      '--prune',
      'origin',
      `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`,
    ];
    const fetchOptions = { cwd: repoDir, timeout: UPDATE_TIMEOUT_MS };
    try {
      await execGit(fetchArgs, fetchOptions).catch(async (error: unknown) => {
        if (!isLockError(error)) {
          throw error;
        }
        // Other operations may update this repository concurrently. Wait and retry once.
        await new Promise((resolve) =>
          setTimeout(resolve, this.lockRetryDelayMs),
        );
        return execGit(fetchArgs, fetchOptions);
      });
    } catch (error) {
      if (isLockError(error)) {
        throw new Error(
          `Failed to pin repository: gitcode/${repoName} is being updated by another task; retry shortly`,
          { cause: 'locked' },
        );
      }
      throw new Error(
        `Failed to pin repository: error fetching origin/${targetBranch} (${summarizeGitError(error)}); verify the remote branch exists and SSH access is configured, then retry`,
        { cause: gitFailureKind(error) },
      );
    }

    let stdout: string;
    try {
      ({ stdout } = await execGit(
        [
          'rev-parse',
          '--verify',
          '--quiet',
          `refs/remotes/origin/${targetBranch}^{commit}`,
        ],
        { cwd: repoDir, timeout: GIT_LOG_TIMEOUT_MS },
      ));
    } catch (error) {
      throw new Error(
        `Failed to pin repository: origin/${targetBranch} was still not found after fetch (${summarizeGitError(error)}); verify that branch ${targetBranch} exists on the remote and retry`,
        { cause: gitFailureKind(error) },
      );
    }
    return { repoDir, baseSha: stdout.trim() };
  }

  private async cachedBranchContaining(
    repoDir: string,
    gitUrl: string,
    branch: string,
    sha: string,
  ): Promise<string | null> {
    const options = { cwd: repoDir, timeout: GIT_LOG_TIMEOUT_MS };
    // Cache directories use the repository basename, so a match on path alone is insufficient.
    const { stdout: origin } = await execGit(
      ['config', '--local', '--get-all', 'remote.origin.url'],
      options,
    ).catch((error: unknown) => {
      if (gitExitCode(error) === 1) return { stdout: '' };
      throw error;
    });
    if (origin.trim() !== gitUrl.trim()) {
      throw new Error(
        'Cached Git origin URL does not match the registered URL: check the repository cache and configured URL',
        { cause: 'origin_mismatch' },
      );
    }
    try {
      const { stdout } = await execGit(
        [
          'rev-parse',
          '--verify',
          '--quiet',
          `refs/remotes/origin/${branch}^{commit}`,
        ],
        options,
      );
      const tip = stdout.trim();
      await execGit(['merge-base', '--is-ancestor', sha, tip], options);
      return tip;
    } catch (error) {
      // Absent ref/object or no ancestry in this snapshot: refresh normally.
      const code = gitExitCode(error);
      if (code === 1 || code === 128) return null;
      throw error;
    }
  }

  /**
   * Verify that the requested baseSha has 40 hex digits, exists in the host repository,
   * and is an ancestor of origin/<branch>. Return the normalized lowercase SHA.
   */
  async verifyBaseSha(params: {
    repoDir: string;
    branch: string;
    baseSha: string;
  }): Promise<string> {
    const targetBranch = assertBranchName(params.branch);
    const sha = normalizeBaseSha(params.baseSha, targetBranch);
    const repoName = path.basename(params.repoDir);
    try {
      await execGit(['cat-file', '-e', `${sha}^{commit}`], {
        cwd: params.repoDir,
        timeout: GIT_LOG_TIMEOUT_MS,
      });
    } catch (error) {
      // A missing object is an input error. Missing repository paths, invalid repositories, and unavailable Git are environment errors.
      const detail = summarizeGitError(error);
      if (/Not a valid object name/i.test(detail)) {
        throw new TypeError(
          `baseSha ${sha} does not exist in gitcode/${repoName}: verify the commit belongs to this repository and has been pushed, or omit baseSha to use the latest commit on origin/${targetBranch}`,
          { cause: 'missing_commit' },
        );
      }
      throw new Error(
        `baseSha verification failed: unable to read gitcode/${repoName} (${detail}); ensure the repository was fetched (via fetchBranch) and git is available, then retry`,
        { cause: gitFailureKind(error) },
      );
    }
    try {
      await execGit(
        [
          'merge-base',
          '--is-ancestor',
          sha,
          `refs/remotes/origin/${targetBranch}`,
        ],
        { cwd: params.repoDir, timeout: GIT_LOG_TIMEOUT_MS },
      );
    } catch (error) {
      if (gitExitCode(error) === 1) {
        throw new TypeError(
          `baseSha ${sha} is not in origin/${targetBranch} history: use a commit from that branch, or omit baseSha to use the latest commit on origin/${targetBranch}`,
          { cause: 'not_ancestor' },
        );
      }
      throw new Error(
        `baseSha ancestry check failed (${summarizeGitError(error)}): verify gitcode/${repoName} is intact and retry`,
        { cause: gitFailureKind(error) },
      );
    }
    return sha;
  }

  /**
   * Build a standalone object store for the sandbox, without a working tree or remote.
   * Fetch only baseSha so the copy excludes commits beyond that history.
   * Keep rca-base pointing to baseSha as the sole ref. Remove FETCH_HEAD, ORIG_HEAD, logs/, and
   * pack/*.keep before collecting unreachable objects and checking the result. Keep files retain unreachable objects.
   * The --upload-pack override applies allowAnySHA1InWant to this transfer only, preserving host Git configuration.
   */
  async createIsolatedClone(params: {
    repoDir: string;
    branch: string;
    baseSha: string;
    targetDir: string;
  }): Promise<void> {
    const sha = await this.verifyBaseSha(params);
    const targetBranch = assertBranchName(params.branch);
    const repoName = path.basename(params.repoDir);
    // If baseSha precedes the source branch head, verify that the isolated copy excludes the head.
    let srcHead: string;
    try {
      srcHead = (
        await execGit(
          [
            'rev-parse',
            '--verify',
            '--quiet',
            `refs/remotes/origin/${targetBranch}^{commit}`,
          ],
          { cwd: params.repoDir, timeout: GIT_LOG_TIMEOUT_MS },
        )
      ).stdout.trim();
    } catch (error) {
      throw new Error(
        `Isolated clone failed: error reading origin/${targetBranch} head (${summarizeGitError(error)}); run fetchBranch first and retry`,
      );
    }
    const targetDir = path.resolve(params.targetDir);
    const existing = await readdir(targetDir).catch(() => null);
    if (existing && existing.length > 0) {
      throw new Error(
        `Isolated clone target directory already exists and is non-empty (${targetDir}): remove it and retry`,
      );
    }
    await mkdir(path.dirname(targetDir), { recursive: true });
    const inTarget = { cwd: targetDir, timeout: UPDATE_TIMEOUT_MS };
    try {
      await execGit(
        ['-c', 'core.autocrlf=false', 'init', '--quiet', targetDir],
        {
          timeout: UPDATE_TIMEOUT_MS,
        },
      );
      await execGit(
        [
          'fetch',
          '--no-tags',
          '--upload-pack=git -c uploadpack.allowAnySHA1InWant=true upload-pack',
          // Convert Windows drive paths to file URLs through the provided URL helper.
          pathToFileURL(path.resolve(params.repoDir)).href,
          `${sha}:${ISOLATED_CLONE_REF}`,
        ],
        inTarget,
      );
      await execGit(['symbolic-ref', 'HEAD', ISOLATED_CLONE_REF], inTarget);
      await execGit(['reflog', 'expire', '--expire=now', '--all'], inTarget);
      const gitDir = path.join(targetDir, '.git');
      await rm(path.join(gitDir, 'FETCH_HEAD'), { force: true });
      await rm(path.join(gitDir, 'ORIG_HEAD'), { force: true });
      await rm(path.join(gitDir, 'logs'), { recursive: true, force: true });
      for (const keep of await this.listPackKeepFiles(gitDir)) {
        await rm(keep, { force: true });
      }
      await execGit(['gc', '--prune=now', '--quiet'], inTarget);
      await this.assertIsolatedClone(targetDir, sha, srcHead);
    } catch (error) {
      await rm(targetDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
      if (error instanceof GitIsolationError) {
        throw error;
      }
      throw new Error(
        `Isolated clone failed (${summarizeGitError(error)}): verify gitcode/${repoName} is intact and retry`,
      );
    }
  }

  /** Return pack keep files. Only a missing objects/pack directory counts as an empty list. */
  private async listPackKeepFiles(gitDir: string): Promise<string[]> {
    const packDir = path.join(gitDir, 'objects', 'pack');
    let entries: string[];
    try {
      entries = await readdir(packDir);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'ENOENT') {
        return [];
      }
      throw error;
    }
    return entries
      .filter((name) => name.endsWith('.keep'))
      .map((name) => path.join(packDir, name));
  }

  /**
   * Verify that rca-base is the only ref and points to baseSha, and all reachable commits are ancestors of baseSha.
   * Check that any distinct source head object is absent, along with FETCH_HEAD, ORIG_HEAD, logs/, and pack/*.keep.
   */
  protected async assertIsolatedClone(
    targetDir: string,
    sha: string,
    srcHead: string,
  ): Promise<void> {
    const options = { cwd: targetDir, timeout: GIT_LOG_TIMEOUT_MS };
    const fail = (detail: string): GitIsolationError =>
      new GitIsolationError(
        `Isolated clone integrity check failed (${detail}): the copy was deleted; check gitcode repository state and retry`,
      );
    const refs = (
      await execGit(['for-each-ref', '--format=%(refname)'], options)
    ).stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (refs.length !== 1 || refs[0] !== ISOLATED_CLONE_REF) {
      throw fail(
        `expected only ref ${ISOLATED_CLONE_REF}, found ${refs.join(',')}`,
      );
    }
    const head = (
      await execGit(['rev-parse', `${ISOLATED_CLONE_REF}^{commit}`], options)
    ).stdout.trim();
    if (head !== sha) {
      throw fail(`${ISOLATED_CLONE_REF}=${head} does not match baseSha=${sha}`);
    }
    const [allCount, baseCount] = await Promise.all([
      execGit(['rev-list', '--count', '--all'], options),
      execGit(['rev-list', '--count', sha], options),
    ]);
    if (allCount.stdout.trim() !== baseCount.stdout.trim()) {
      throw fail(
        `reachable commit count ${allCount.stdout.trim()} exceeds baseSha history ${baseCount.stdout.trim()}`,
      );
    }
    if (srcHead !== sha) {
      // Fix commits might remain as unreachable objects (e.g. inside .keep-protected packs): check source head directly.
      const srcHeadPresent = await execGit(
        ['cat-file', '-e', `${srcHead}^{commit}`],
        options,
      ).then(
        () => true,
        () => false,
      );
      if (srcHeadPresent) {
        throw fail(
          `source branch head object ${srcHead} is still present in the clone`,
        );
      }
    }
    const gitDir = path.join(targetDir, '.git');
    for (const name of ['FETCH_HEAD', 'ORIG_HEAD', 'logs']) {
      const exists = await stat(path.join(gitDir, name)).then(
        () => true,
        () => false,
      );
      if (exists) {
        throw fail(`${name} was not removed`);
      }
    }
    const keepFiles = await this.listPackKeepFiles(gitDir);
    if (keepFiles.length > 0) {
      throw fail(
        `pack .keep files remain: ${keepFiles.map((file) => path.basename(file)).join(',')}`,
      );
    }
  }

  private async isGitRepository(dir: string): Promise<boolean> {
    try {
      await stat(path.join(dir, '.git'));
      return true;
    } catch {
      return false;
    }
  }
}
