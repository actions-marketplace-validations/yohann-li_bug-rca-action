import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const runtimeDirectory = path.join(__dirname, '../runtime');
export const runnerCliPath = path.join(runtimeDirectory, 'runner-cli.cjs');
export const dockerRunnerDirectory = '/seed/.rca-runner';
export const dockerRunnerCliPath = dockerRunnerDirectory + '/runner-cli.cjs';

export function loadRuntimeAssets() {
  try {
    const assets = readdirSync(runtimeDirectory, { withFileTypes: true })
      .filter((file) => file.isFile() && file.name.endsWith('.cjs'))
      .map(({ name }) => ({
        name: '.rca-runner/' + name,
        content: readFileSync(path.join(runtimeDirectory, name)),
        mode: name === 'codex-app-server-bridge.cjs' ? 0o555 : 0o444,
      }));
    if (!assets.some(({ name }) => name === '.rca-runner/runner-cli.cjs'))
      throw Error('Missing runner-cli.cjs');
    return assets;
  } catch (cause) {
    throw new Error(
      'Unable to load Bug RCA runtime assets. Rebuild and install the complete core package.',
      { cause },
    );
  }
}
