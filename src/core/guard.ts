import {
  computeFormHash,
  type ScreenSnapshot,
  type SessionState,
  type WorkflowPhase,
} from './state.js';

export type GuardResult =
  | { allowed: true }
  | { allowed: false; code: string; reason: string; llmInstruction: string };

const CONFIRM_RE =
  /\b(yes|yeah|yep|yup|sure|ok|okay|confirm|save|go ahead|looks good|correct|create it|submit|proceed|do it|please save|sounds good|vâng|đồng ý|lưu đi|lưu lại)\b/i;

const QUESTION_START_RE =
  /^(what|why|how|when|where|who|which|is|are|can|could|would|do|does|did|should)\b/i;

const BLOCKING_NEGATION_RE =
  /\b(no|nope|not|isn'?t|aren'?t|don'?t|doesn'?t|didn'?t|incorrect|wait|hold on|stop|cancel|wrong|change|edit|modify|instead|never mind|không|khoan|đổi|sửa)\b/i;

const EDIT_TOOLS = new Set(['fill_contact_field', 'clear_contact_field']);

export function isExplicitConfirmationUtterance(raw: string): boolean {
  const utterance = raw.trim();
  if (!utterance) return false;
  if (/\?\s*$/.test(utterance)) return false;
  if (QUESTION_START_RE.test(utterance)) return false;
  if (BLOCKING_NEGATION_RE.test(utterance)) return false;
  return CONFIRM_RE.test(utterance);
}

/**
 * Per-phase tool policy middleware (adapted from aivoice-agent-clone/tool-policy.middleware.ts).
 * Prevents calling save_contact unless the workflow has explicitly entered AWAIT_CONFIRM.
 */
export function checkToolPolicy(phase: WorkflowPhase, toolName: string, dom: ScreenSnapshot): GuardResult {
  if (toolName === 'save_contact' && phase !== 'AWAIT_CONFIRM') {
    return {
      allowed: false,
      code: 'TOOL_NOT_ALLOWED',
      reason: `save_contact blocked in phase ${phase}; confirmation required first.`,
      llmInstruction:
        'HARD GUARD BLOCKED: You CANNOT save yet because the user has not confirmed the contact details. First fill or verify the fields, summarize them aloud, ask the user "Shall I save this contact?", wait for their explicit "yes", then call confirm_contact_details before save_contact.',
    };
  }

  if (EDIT_TOOLS.has(toolName) && dom.route !== 'contact_create') {
    return {
      allowed: false,
      code: 'WRONG_SCREEN_STATE',
      reason: `Cannot edit form field while on route "${dom.route}".`,
      llmInstruction:
        'You are NOT on the Create Contact form right now (current route: ' +
        dom.route +
        '). Call open_create_contact_form first before filling fields.',
    };
  }

  return { allowed: true };
}

/**
 * Transitions the state machine into AWAIT_CONFIRM by locking a cryptographic hash
 * of the live DOM form fields and binding it to the current interruption epoch.
 * Requires userTurnSeq > lastMutationTurnSeq so a stale "yes" from before filling cannot auto-save.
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
      llmInstruction:
        'Cannot confirm contact details because the Create Contact form is not currently open on screen.',
    };
  }

  if (!liveDom.fields.lastName.trim() || liveDom.requiredMissing.includes('lastName')) {
    return {
      ok: false,
      code: 'MISSING_REQUIRED_FIELD',
      reason: 'Last Name is required in EspoCRM before saving.',
      llmInstruction:
        'REQUIRED FIELD MISSING: Last Name is still empty on the screen. Ask the user for the contact last name before confirming or saving.',
    };
  }

  if (state.userTurnSeq <= state.lastMutationTurnSeq) {
    return {
      ok: false,
      code: 'CONFIRMATION_AFTER_MUTATION_REQUIRED',
      reason: `Form was mutated on userTurnSeq=${state.lastMutationTurnSeq}; user must confirm in a subsequent turn (current userTurnSeq=${state.userTurnSeq}).`,
      llmInstruction:
        'WAIT FOR FRESH CONFIRMATION: You modified the form during this turn. Read back the current field values aloud and ask "Shall I go ahead and save this contact?" Wait for the user to reply before calling confirm_contact_details or save_contact.',
    };
  }

  const utterance = state.lastUserTranscript.trim();
  if (!isExplicitConfirmationUtterance(utterance)) {
    return {
      ok: false,
      code: 'EXPLICIT_CONFIRMATION_REQUIRED',
      reason: `User utterance "${utterance}" did not contain unambiguous save confirmation.`,
      llmInstruction:
        'WAIT FOR EXPLICIT CONFIRMATION: The user has not clearly confirmed saving yet (or asked a question / requested a change). Read back the current form values from the screen and ask "Shall I go ahead and save this contact?" without calling confirm_contact_details or save_contact yet.',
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
 * Hard server-side Save Guard: runs immediately before Playwright clicks Save.
 * Guarantees no stale confirmation survives a field edit, manual screen edit, or barge-in interrupt.
 */
export function checkSaveGuard(
  state: SessionState,
  liveDom: ScreenSnapshot,
  confirmDuplicate = false
): GuardResult {
  if (state.phase !== 'AWAIT_CONFIRM') {
    return {
      allowed: false,
      code: 'SAVE_GUARD_BLOCKED',
      reason: `Phase is ${state.phase}, expected AWAIT_CONFIRM.`,
      llmInstruction:
        'SAVE BLOCKED: Summarize the fields on screen, ask the user to confirm, and call confirm_contact_details first.',
    };
  }

  if (!state.confirmedHash) {
    return {
      allowed: false,
      code: 'SAVE_GUARD_BLOCKED',
      reason: 'Missing confirmedHash.',
      llmInstruction: 'SAVE BLOCKED: Confirmation was invalidated. Ask the user to confirm again.',
    };
  }

  if (state.confirmEpoch !== state.epoch) {
    return {
      allowed: false,
      code: 'SAVE_GUARD_BLOCKED',
      reason: `Stale confirmation epoch (${state.confirmEpoch} !== ${state.epoch}) due to interruption.`,
      llmInstruction:
        'SAVE BLOCKED: The user interrupted after confirmation. Re-verify the current screen values and ask for a fresh confirmation before saving.',
    };
  }

  if (liveDom.route !== 'contact_create') {
    return {
      allowed: false,
      code: 'SAVE_GUARD_BLOCKED',
      reason: `Route changed to ${liveDom.route}.`,
      llmInstruction: 'SAVE BLOCKED: No longer on the Create Contact form.',
    };
  }

  if (!liveDom.fields.lastName.trim() || liveDom.requiredMissing.length > 0) {
    return {
      allowed: false,
      code: 'SAVE_GUARD_BLOCKED',
      reason: `Missing required fields: ${liveDom.requiredMissing.join(', ') || 'lastName'}.`,
      llmInstruction: 'SAVE BLOCKED: Required field Last Name is empty on screen.',
    };
  }

  const liveHash = computeFormHash(liveDom.fields);
  if (liveHash !== state.confirmedHash) {
    return {
      allowed: false,
      code: 'SAVE_GUARD_BLOCKED',
      reason: `Form values changed on screen since confirmation (${state.confirmedHash} -> ${liveHash}).`,
      llmInstruction:
        'SAVE BLOCKED: Form fields changed after confirmation. Read back the updated screen values and ask the user to confirm again.',
    };
  }

  if (confirmDuplicate && liveDom.duplicateModalOpen) {
    if (
      state.userTurnSeq <= state.duplicateWarnedTurnSeq ||
      !isExplicitConfirmationUtterance(state.lastUserTranscript)
    ) {
      return {
        allowed: false,
        code: 'DUPLICATE_CONFIRMATION_REQUIRED',
        reason: 'User must explicitly confirm saving despite duplicate contact warning.',
        llmInstruction:
          'EspoCRM warned about a possible duplicate contact. Ask the user explicitly if they still want to create a duplicate or cancel.',
      };
    }
  }

  return { allowed: true };
}

/**
 * Invalidates any pending save confirmation whenever fields change,
 * the user interrupts, or the user interacts directly with the browser canvas.
 */
export function invalidateConfirmation(state: SessionState, nextPhase: WorkflowPhase = 'REVIEW'): void {
  state.confirmedHash = null;
  state.confirmedFieldsSnapshot = null;
  state.confirmEpoch = -1;
  if (state.phase === 'AWAIT_CONFIRM' || state.phase === 'SAVING') {
    state.phase = nextPhase;
  }
}

/**
 * Fixed StuckDetector (repaired from aivoice-agent-clone/stuck-detector.middleware.ts).
 * Resets consecutive errors on success, resets all per-turn counters in resetTurn(),
 * and tracks repeated policy blocks separately.
 */
export class StuckDetector {
  private consecutiveErrors = 0;
  private blockedThisTurn = 0;
  private turnToolCount = 0;

  constructor(
    private readonly maxConsecutiveErrors = 3,
    private readonly maxToolsPerTurn = 12,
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
      return {
        stuck: true,
        reason: `Consecutive browser tool failures reached ${this.consecutiveErrors}.`,
      };
    }
    if (this.blockedThisTurn >= this.maxBlockedPerTurn) {
      return {
        stuck: true,
        reason: `Tool was blocked ${this.blockedThisTurn} times in one turn.`,
      };
    }
    if (this.turnToolCount >= this.maxToolsPerTurn) {
      return {
        stuck: true,
        reason: `Exceeded ${this.maxToolsPerTurn} browser tool calls in one turn.`,
      };
    }
    return { stuck: false };
  }
}
