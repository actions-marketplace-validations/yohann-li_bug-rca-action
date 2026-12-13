import { analysisIdPattern as uuid } from '../archive/paths';

export type AcpxSessionStatus =
  'starting' | 'running' | 'idle' | 'failed' | 'cancelled';

export interface AcpxSession {
  sessionKey: string;
  sessionId: string;
  agentId?: string;
  name: string;
  role: 'entry';
  createdAt: string;
  status: AcpxSessionStatus;
  turns: number;
  lastOutputPreview: string;
  error: string | null;
}

export interface AcpxSessionManifest {
  analysisId: string;
  invocationId: string;
  entrySessionId: string;
  sessions: AcpxSession[];
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const bounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= max;
const date = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value));
const id = (value: unknown): value is string =>
  bounded(value, 256) && !/[\p{Cc}\s]/u.test(value);
const manifestFields = new Set([
  'analysisId',
  'invocationId',
  'entrySessionId',
  'sessions',
]);

function validateAcpxSession(value: unknown): value is AcpxSession {
  return (
    object(value) &&
    id(value.sessionId) &&
    (value.agentId === undefined ||
      (id(value.agentId) && value.agentId !== value.sessionId)) &&
    bounded(value.sessionKey, 100) &&
    bounded(value.name, 64) &&
    !/\p{Cc}/u.test(value.name) &&
    date(value.createdAt) &&
    typeof value.turns === 'number' &&
    Number.isSafeInteger(value.turns) &&
    value.turns >= 0 &&
    ['starting', 'running', 'idle', 'failed', 'cancelled'].includes(
      String(value.status),
    ) &&
    typeof value.lastOutputPreview === 'string' &&
    value.lastOutputPreview.length <= 2000 &&
    (value.error === null || bounded(value.error, 2000)) &&
    value.role === 'entry' &&
    /^entry-/.test(value.sessionKey)
  );
}

export function validateAcpxSessionManifest(
  value: unknown,
): value is AcpxSessionManifest {
  if (
    !object(value) ||
    Object.keys(value).some((key) => !manifestFields.has(key)) ||
    typeof value.analysisId !== 'string' ||
    !uuid.test(value.analysisId) ||
    typeof value.invocationId !== 'string' ||
    !uuid.test(value.invocationId) ||
    !id(value.entrySessionId) ||
    !Array.isArray(value.sessions) ||
    value.sessions.length !== 1
  )
    return false;

  const candidate: unknown = value.sessions[0];
  if (!validateAcpxSession(candidate)) return false;
  return (
    candidate.sessionId === value.entrySessionId &&
    candidate.sessionKey === 'entry-' + value.analysisId
  );
}
