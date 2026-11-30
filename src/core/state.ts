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
export type ContactFields = Record<ContactFieldName, string>;

export type EspoRoute =
  | 'login'
  | 'dashboard'
  | 'contact_list'
  | 'contact_create'
  | 'contact_view'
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
  fields: ContactFields;
  requiredMissing: string[];
  validationErrors: string[];
  duplicateModalOpen: boolean;
  savedRecord?: SavedRecordInfo;
  capturedAt: string;
}

export interface TraceEntry {
  seq: number;
  ts: string;
  kind: 'user' | 'agent' | 'tool' | 'interrupt' | 'guard' | 'dom' | 'model' | 'error';
  name: string;
  detail: string;
  latencyMs?: number;
  ok?: boolean;
}

/** Identity used to detect whether a save attempt already produced a record. */
export interface ContactFingerprint {
  firstName: string;
  lastName: string;
  email: string;
}

/**
 * The server-side record that the agent read the form back to the user and asked whether to save.
 * A later "yes" only counts if it answers THIS question (next user turn) about THESE values (hash).
 */
export interface SaveQuestion {
  turnSeq: number;
  hash: string;
  summary: string;
}

export interface SessionState {
  sessionId: string;
  phase: WorkflowPhase;
  epoch: number;
  userTurnSeq: number;
  lastMutationTurnSeq: number;
  confirmEpoch: number;
  confirmedHash: string | null;
  confirmedFieldsSnapshot: ContactFields | null;
  saveQuestion: SaveQuestion | null;
  duplicateWarnedTurnSeq: number;
  /**
   * A save attempt without a definitive outcome yet. Recorded before Save is clicked; cleared only
   * by a definitive outcome or a reconciliation that proves what happened.
   */
  uncertainSave: (ContactFingerprint & { attemptedAt: string; excludeIds: string[] }) | null;
  /** Existing records EspoCRM reported as duplicates of the current form. */
  knownDuplicateIds: string[];
  domSnapshot: ScreenSnapshot;
  /** Verbatim text of the current user turn; '' when unknown (e.g. audio that failed to transcribe). */
  lastUserTranscript: string;
  agentSpokenSoFar: string;
  droppedActions: string[];
  traces: TraceEntry[];
}

export function createEmptyFields(): ContactFields {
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
    saveQuestion: null,
    duplicateWarnedTurnSeq: -1,
    uncertainSave: null,
    knownDuplicateIds: [],
    domSnapshot: createInitialSnapshot(url),
    lastUserTranscript: '',
    agentSpokenSoFar: '',
    droppedActions: [],
    traces: [],
  };
}

/**
 * Change-detection hash over the normalized form values (SHA-256, truncated to 64 bits).
 * It is not a security primitive: it only proves "the values on screen are the values the user
 * confirmed", so any edit — by the agent, the user, or the page — invalidates a confirmation.
 */
export function computeFormHash(fields: Partial<ContactFields>): string {
  const normalized: Record<string, string> = {};
  for (const key of CONTACT_FIELDS) {
    normalized[key] = (fields[key] ?? '').trim();
  }
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 16);
}

export function fingerprintOf(fields: ContactFields): ContactFingerprint {
  return {
    firstName: fields.firstName.trim(),
    lastName: fields.lastName.trim(),
    email: fields.email.trim().toLowerCase(),
  };
}

export function sameFingerprint(a: ContactFingerprint, b: ContactFingerprint): boolean {
  return (
    a.firstName.toLowerCase() === b.firstName.toLowerCase() &&
    a.lastName.toLowerCase() === b.lastName.toLowerCase() &&
    a.email.toLowerCase() === b.email.toLowerCase()
  );
}
