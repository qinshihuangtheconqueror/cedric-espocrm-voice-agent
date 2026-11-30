import {
  computeFormHash,
  type ContactFieldName,
  type ScreenSnapshot,
  type SessionState,
  type WorkflowPhase,
} from './state.js';

export type GuardResult =
  | { allowed: true }
  | { allowed: false; code: string; reason: string; llmInstruction: string };

const CONFIRM_RE =
  /\b(yes|yeah|yep|yup|sure|ok|okay|confirm|confirmed|save|go ahead|looks good|correct|create it|submit|proceed|do it|please save|sounds good|vâng|đồng ý|lưu đi|lưu lại)\b/i;

const QUESTION_START_RE =
  /^(what|why|how|when|where|who|which|is|are|can|could|would|do|does|did|should)\b/i;

const BLOCKING_NEGATION_RE =
  /\b(no|nope|not|isn'?t|aren'?t|don'?t|doesn'?t|didn'?t|incorrect|wait|hold on|stop|cancel|wrong|change|edit|modify|instead|never mind|không|khoan|đổi|sửa)\b/i;

/** Tools that only make sense while the Create Contact form is open. */
const FORM_TOOLS = new Set(['fill_contact_field', 'clear_contact_field', 'request_save_confirmation']);

/**
 * Deterministic check that an utterance is an unambiguous "yes". It is deliberately conservative:
 * questions and anything containing a negation or a correction are never treated as consent.
 * On its own it cannot know WHAT the user is agreeing to — that is the job of SaveQuestion binding.
 */
export function isExplicitConfirmationUtterance(raw: string): boolean {
  const utterance = raw.trim();
  if (!utterance) return false;
  if (/\?\s*$/.test(utterance)) return false;
  if (QUESTION_START_RE.test(utterance)) return false;
  if (BLOCKING_NEGATION_RE.test(utterance)) return false;
  return CONFIRM_RE.test(utterance);
}

/** Per-phase tool policy, evaluated inside the action queue against a fresh DOM snapshot. */
export function checkToolPolicy(phase: WorkflowPhase, toolName: string, dom: ScreenSnapshot): GuardResult {
  if (toolName === 'save_contact' && phase !== 'AWAIT_CONFIRM') {
    return {
      allowed: false,
      code: 'TOOL_NOT_ALLOWED',
      reason: `save_contact blocked in phase ${phase}; confirmation required first.`,
      llmInstruction:
        'HARD GUARD BLOCKED: You cannot save yet. Call request_save_confirmation, read the returned summary back to the user, ask whether to save, and wait for their answer in the next turn. Only then call confirm_contact_details and save_contact.',
    };
  }

  if (FORM_TOOLS.has(toolName) && dom.route !== 'contact_create') {
    return {
      allowed: false,
      code: 'WRONG_SCREEN_STATE',
      reason: `Cannot use ${toolName} while on route "${dom.route}".`,
      llmInstruction: `You are NOT on the Create Contact form right now (current route: ${dom.route}). Call open_create_contact_form first.`,
    };
  }

  return { allowed: true };
}

const SUMMARY_LABELS: Array<[ContactFieldName, string]> = [
  ['salutation', 'Salutation'],
  ['firstName', 'First name'],
  ['lastName', 'Last name'],
  ['email', 'Email'],
  ['phone', 'Phone'],
  ['account', 'Account'],
  ['addressStreet', 'Street'],
  ['addressCity', 'City'],
  ['addressCountry', 'Country'],
  ['description', 'Description'],
];

export function buildReadBackSummary(dom: ScreenSnapshot): string {
  return SUMMARY_LABELS.filter(([key]) => dom.fields[key].trim())
    .map(([key, label]) => `${label}: ${dom.fields[key].trim()}`)
    .join('; ');
}

/**
 * Records that the agent is about to read the form back and ask "Shall I save?".
 * Binds the question to the current user turn and to the exact values on screen.
 */
export function recordSaveQuestion(
  state: SessionState,
  liveDom: ScreenSnapshot
): { ok: true; summary: string } | { ok: false; code: string; reason: string; llmInstruction: string } {
  if (!liveDom.fields.lastName.trim()) {
    return {
      ok: false,
      code: 'MISSING_REQUIRED_FIELD',
      reason: 'Last Name is required before asking to save.',
      llmInstruction:
        'Last Name is still empty on screen and is required by EspoCRM. Ask the user for the last name first.',
    };
  }
  const summary = buildReadBackSummary(liveDom);
  state.saveQuestion = {
    turnSeq: state.userTurnSeq,
    hash: computeFormHash(liveDom.fields),
    summary,
  };
  state.phase = 'REVIEW';
  return { ok: true, summary };
}

/**
 * Transitions into AWAIT_CONFIRM. All of the following must hold, independently of the model:
 *  1. the Create Contact form is open and Last Name is filled;
 *  2. the agent asked the save question in the IMMEDIATELY preceding user turn;
 *  3. the values on screen are still exactly the values that were read back;
 *  4. nothing mutated the form after the user last spoke;
 *  5. the current user utterance is an unambiguous "yes" (a known transcript is required).
 */
export function confirmContactDetails(
  state: SessionState,
  liveDom: ScreenSnapshot
): { ok: true; hash: string } | { ok: false; code: string; reason: string; llmInstruction: string } {
  if (liveDom.route !== 'contact_create') {
    return {
      ok: false,
      code: 'WRONG_SCREEN_STATE',
      reason: `Expected route contact_create, got ${liveDom.route}`,
      llmInstruction: 'Cannot confirm because the Create Contact form is not open on screen.',
    };
  }

  if (!liveDom.fields.lastName.trim() || liveDom.requiredMissing.includes('lastName')) {
    return {
      ok: false,
      code: 'MISSING_REQUIRED_FIELD',
      reason: 'Last Name is required in EspoCRM before saving.',
      llmInstruction:
        'REQUIRED FIELD MISSING: Last Name is empty on screen. Ask the user for the last name before confirming.',
    };
  }

  const question = state.saveQuestion;
  if (!question || question.turnSeq !== state.userTurnSeq - 1) {
    return {
      ok: false,
      code: 'SAVE_QUESTION_REQUIRED',
      reason: question
        ? `Save question was asked on turn ${question.turnSeq}, but the current turn is ${state.userTurnSeq}; consent must answer the immediately preceding question.`
        : 'The user was never asked to confirm the current values.',
      llmInstruction:
        'ASK FIRST: Call request_save_confirmation, read the returned summary back to the user, ask "Shall I save this contact?", and end your turn. Do not save in this turn.',
    };
  }

  if (computeFormHash(liveDom.fields) !== question.hash) {
    return {
      ok: false,
      code: 'VALUES_CHANGED_SINCE_QUESTION',
      reason: 'Form values on screen differ from the values that were read back to the user.',
      llmInstruction:
        'The form changed after you read it back. Call request_save_confirmation again and read back the updated values.',
    };
  }

  if (state.userTurnSeq <= state.lastMutationTurnSeq) {
    return {
      ok: false,
      code: 'CONFIRMATION_AFTER_MUTATION_REQUIRED',
      reason: `Form was mutated on userTurnSeq=${state.lastMutationTurnSeq}; consent must come in a later turn (current ${state.userTurnSeq}).`,
      llmInstruction:
        'You modified the form during this turn. Call request_save_confirmation, read back the values and wait for the user to answer.',
    };
  }

  const utterance = state.lastUserTranscript.trim();
  if (!isExplicitConfirmationUtterance(utterance)) {
    return {
      ok: false,
      code: 'EXPLICIT_CONFIRMATION_REQUIRED',
      reason: utterance
        ? `User utterance "${utterance}" is not an unambiguous save confirmation.`
        : 'The user utterance for this turn is unknown (no transcript), so it cannot count as consent.',
      llmInstruction:
        'The user has not clearly said yes to saving (or their words could not be transcribed). Do not save. Ask them to confirm with a clear "yes" or tell you what to change.',
    };
  }

  const hash = computeFormHash(liveDom.fields);
  state.confirmedHash = hash;
  state.confirmedFieldsSnapshot = { ...liveDom.fields };
  state.confirmEpoch = state.epoch;
  state.phase = 'AWAIT_CONFIRM';
  return { ok: true, hash };
}

/**
 * Hard server-side Save Guard: runs immediately before Playwright clicks Save, against a DOM
 * snapshot taken inside the action queue. No stale confirmation survives an edit, a manual screen
 * change or a barge-in.
 */
export function checkSaveGuard(
  state: SessionState,
  liveDom: ScreenSnapshot,
  confirmDuplicate = false
): GuardResult {
  const blocked = (reason: string, llmInstruction: string): GuardResult => ({
    allowed: false,
    code: 'SAVE_GUARD_BLOCKED',
    reason,
    llmInstruction,
  });

  if (state.phase !== 'AWAIT_CONFIRM') {
    return blocked(
      `Phase is ${state.phase}, expected AWAIT_CONFIRM.`,
      'SAVE BLOCKED: Call request_save_confirmation, read back the values, and wait for the user to confirm.'
    );
  }
  if (!state.confirmedHash) {
    return blocked('Missing confirmedHash.', 'SAVE BLOCKED: Confirmation was invalidated. Ask the user again.');
  }
  if (state.confirmEpoch !== state.epoch) {
    return blocked(
      `Stale confirmation epoch (${state.confirmEpoch} !== ${state.epoch}) due to interruption.`,
      'SAVE BLOCKED: The user interrupted after confirming. Re-read the screen and ask again before saving.'
    );
  }
  if (liveDom.route !== 'contact_create') {
    return blocked(`Route changed to ${liveDom.route}.`, 'SAVE BLOCKED: No longer on the Create Contact form.');
  }
  if (!liveDom.fields.lastName.trim() || liveDom.requiredMissing.length > 0) {
    return blocked(
      `Missing required fields: ${liveDom.requiredMissing.join(', ') || 'lastName'}.`,
      'SAVE BLOCKED: Required field Last Name is empty on screen.'
    );
  }
  const liveHash = computeFormHash(liveDom.fields);
  if (liveHash !== state.confirmedHash) {
    return blocked(
      `Form values changed on screen since confirmation (${state.confirmedHash} -> ${liveHash}).`,
      'SAVE BLOCKED: Form fields changed after confirmation. Read back the updated values and ask again.'
    );
  }

  if (confirmDuplicate && liveDom.duplicateModalOpen) {
    if (
      state.userTurnSeq <= state.duplicateWarnedTurnSeq ||
      !isExplicitConfirmationUtterance(state.lastUserTranscript)
    ) {
      return {
        allowed: false,
        code: 'DUPLICATE_CONFIRMATION_REQUIRED',
        reason: 'User must explicitly confirm saving despite the duplicate warning, in a later turn.',
        llmInstruction:
          'EspoCRM warned about a possible duplicate. Ask the user explicitly whether to create it anyway or cancel, and wait for the answer.',
      };
    }
  }

  return { allowed: true };
}

/**
 * Drops any pending save question and confirmation. Called on every field edit, user barge-in and
 * manual interaction with the remote browser.
 */
export function invalidateConfirmation(state: SessionState, nextPhase: WorkflowPhase = 'REVIEW'): void {
  state.confirmedHash = null;
  state.confirmedFieldsSnapshot = null;
  state.confirmEpoch = -1;
  state.saveQuestion = null;
  if (state.phase === 'AWAIT_CONFIRM' || state.phase === 'SAVING') {
    state.phase = nextPhase;
  }
}

/**
 * Bounds tool usage per user turn: consecutive failures, repeated policy blocks and total calls.
 * Recovery tools (read_screen_state, reset_workflow) stay available once tripped.
 */
export class StuckDetector {
  private consecutiveErrors = 0;
  private blockedThisTurn = 0;
  private turnToolCount = 0;

  constructor(
    private readonly maxConsecutiveErrors = 3,
    private readonly maxToolsPerTurn = 14,
    private readonly maxBlockedPerTurn = 4
  ) {}

  resetTurn(): void {
    this.consecutiveErrors = 0;
    this.blockedThisTurn = 0;
    this.turnToolCount = 0;
  }

  recordSuccess(): void {
    this.consecutiveErrors = 0;
    this.turnToolCount += 1;
  }

  recordFailure(): void {
    this.consecutiveErrors += 1;
    this.turnToolCount += 1;
  }

  recordBlocked(): void {
    this.blockedThisTurn += 1;
    this.turnToolCount += 1;
  }

  check(): { stuck: boolean; reason?: string } {
    if (this.consecutiveErrors >= this.maxConsecutiveErrors) {
      return { stuck: true, reason: `Consecutive browser tool failures reached ${this.consecutiveErrors}.` };
    }
    if (this.blockedThisTurn >= this.maxBlockedPerTurn) {
      return { stuck: true, reason: `Tool was blocked ${this.blockedThisTurn} times in one turn.` };
    }
    if (this.turnToolCount >= this.maxToolsPerTurn) {
      return { stuck: true, reason: `Exceeded ${this.maxToolsPerTurn} browser tool calls in one turn.` };
    }
    return { stuck: false };
  }
}
