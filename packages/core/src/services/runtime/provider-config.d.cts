export function agentName(raw?: string): string;
export function validAgent(value: unknown): value is string;
export function agentEnvironment(name: string | undefined, command: string | undefined): Record<string, string>;
