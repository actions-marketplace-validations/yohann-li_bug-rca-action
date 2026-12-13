export interface RcaConfigPort {
  get<T = unknown>(key: string): T | undefined;
  get<T>(key: string, fallback: T): T;
}

export interface RcaGitPort {
  fetchBranch(
    gitUrl: string,
    branch: string,
    baseSha: string,
  ): Promise<{ repoDir: string; baseSha: string }>;
  createIsolatedClone(params: {
    repoDir: string;
    branch: string;
    baseSha: string;
    targetDir: string;
  }): Promise<void>;
}
