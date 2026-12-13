export function providerSettings(rawAgent?: string): {
  agent: 'claude' | 'codex';
  apiKey: string;
  baseUrl: string;
  model: string;
};
export function validateProviderUrl(raw: string | undefined, name: string): URL;
export function codexEffort(raw?: string): string | undefined;
export function codexAuthMode(raw?: string): 'api-key' | 'local';
