export function prepareFixedProject(
  cwd: string,
  env: NodeJS.ProcessEnv,
  baseSha: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void>;
