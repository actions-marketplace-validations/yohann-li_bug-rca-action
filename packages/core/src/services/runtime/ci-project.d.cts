export const commandFile: string;
export function git(
  cwd: string,
  env: NodeJS.ProcessEnv,
  ...args: string[]
): string;
export function pinnedFile(
  cwd: string,
  env: NodeJS.ProcessEnv,
  relative: string,
  maxBytes: number,
): { file: string; contents: Buffer };
export function projectDefinition(
  cwd: string,
  env: NodeJS.ProcessEnv,
): {
  test: { executable: string; entry: string; args: string[] };
};
