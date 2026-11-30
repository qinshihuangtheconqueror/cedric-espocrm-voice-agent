import crypto from 'node:crypto';

export const CONTACT_FIELDS = [
  'salutation',
  'firstName',
  'lastName',
  'email',
  'phone',
  'account',
  'description',
  'addressStreet',
  'addressCity',
  'addressCountry',
] as const;

export type ContactFieldName = (typeof CONTACT_FIELDS)[number];

export type EspoRoute =
  | 'login'
  | 'dashboard'
  | 'contact_list'
  | 'contact_create'
  | 'contact_view'
  | 'opportunity_list'
  | 'opportunity_create'
  | 'other';

export type WorkflowPhase =
  | 'IDLE'
  | 'NAVIGATING'
  | 'COLLECTING'
  | 'FILLING'
  | 'REVIEW'
  | 'AWAIT_CONFIRM'
  | 'SAVING'
  | 'VERIFIED'
  | 'INTERRUPTED';

export interface SavedRecordInfo {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  account?: string;
  url: string;
}

export interface ScreenSnapshot {
  url: string;
  route: EspoRoute;
  pageTitle: string;
  fields: Record<ContactFieldName, string>;
  requiredMissing: string[];
  validationErrors: string[];
  duplicateModalOpen: boolean;
  savedRecord?: SavedRecordInfo;
  capturedAt: string;
}

export interface TraceEntry {
  seq: number;
  ts: string;
  kind: 'user' | 'agent' | 'tool' | 'interrupt' | 'guard' | 'dom';
  name: string;
  detail: string;
  latencyMs?: number;
  ok?: boolean;
}

export interface SessionState {
  sessionId: string;
  phase: WorkflowPhase;
  epoch: number;
  userTurnSeq: number;
  lastMutationTurnSeq: number;
  confirmEpoch: number;
  confirmedHash: string | null;
  confirmedFieldsSnapshot: Record<ContactFieldName, string> | null;
  duplicateWarnedTurnSeq: number;
  domSnapshot: ScreenSnapshot;
  lastUserTranscript: string;
  agentSpokenSoFar: string;
  droppedActions: string[];
  traces: TraceEntry[];
}

export function createEmptyFields(): Record<ContactFieldName, string> {
  return {
    salutation: '',
    firstName: '',
    lastName: '',
    email: '',
    phone: '',
    account: '',
    description: '',
    addressStreet: '',
    addressCity: '',
    addressCountry: '',
  };
}

export function createInitialSnapshot(url = ''): ScreenSnapshot {
  return {
    url,
    route: 'other',
    pageTitle: '',
    fields: createEmptyFields(),
    requiredMissing: ['lastName'],
    validationErrors: [],
    duplicateModalOpen: false,
    capturedAt: new Date().toISOString(),
  };
}

export function createInitialSessionState(sessionId: string, url = ''): SessionState {
  return {
    sessionId,
    phase: 'IDLE',
    epoch: 1,
    userTurnSeq: 0,
    lastMutationTurnSeq: 0,
    confirmEpoch: -1,
    confirmedHash: null,
    confirmedFieldsSnapshot: null,
    duplicateWarnedTurnSeq: -1,
    domSnapshot: createInitialSnapshot(url),
    lastUserTranscript: '',
    agentSpokenSoFar: '',
    droppedActions: [],
    traces: [],
  };
}

export function computeFormHash(fields: Partial<Record<ContactFieldName, string>>): string {
  const normalized: Record<string, string> = {};
  for (const key of CONTACT_FIELDS) {
    normalized[key] = (fields[key] ?? '').trim();
  }
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 16);
}
