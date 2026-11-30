import { Type, type FunctionDeclaration } from '@google/genai';
import { z } from 'zod';
import { ActionQueue } from './actions.js';
import {
  checkSaveGuard,
  checkToolPolicy,
  confirmContactDetails,
  invalidateConfirmation,
  StuckDetector,
} from './guard.js';
import {
  CONTACT_FIELDS,
  type ContactFieldName,
  type ScreenSnapshot,
  type SessionState,
} from './state.js';

export interface FillFieldOutcome {
  ok: boolean;
  verifiedValue: string;
  ambiguous?: boolean;
  candidates?: string[];
  error?: string;
  snapshot: ScreenSnapshot;
}

export interface SaveOutcome {
  ok: boolean;
  duplicateWarning?: boolean;
  recordId?: string;
  savedName?: string;
  url?: string;
  error?: string;
  snapshot: ScreenSnapshot;
}

export interface OpenRecordOutcome {
  ok: boolean;
  recordId?: string;
  error?: string;
  snapshot: ScreenSnapshot;
}

export interface IBrowserDriver {
  ensureLoggedIn(): Promise<void>;
  readScreenSnapshot(): Promise<ScreenSnapshot>;
  openContactsList(): Promise<ScreenSnapshot>;
  openCreateContactForm(): Promise<ScreenSnapshot>;
  highlightField(field: ContactFieldName, label?: string): Promise<ScreenSnapshot>;
  fillField(field: ContactFieldName, value: string): Promise<FillFieldOutcome>;
  clearField(field: ContactFieldName): Promise<ScreenSnapshot>;
  clickSaveAndVerify(opts?: { confirmDuplicate?: boolean }): Promise<SaveOutcome>;
  openSavedContact(opts: { recordId?: string; name?: string }): Promise<OpenRecordOutcome>;
  resetWorkflow(): Promise<ScreenSnapshot>;
}

const FieldEnum = z.enum(CONTACT_FIELDS);

export const ToolSchemas = {
  open_contacts_list: z.object({}),
  open_create_contact_form: z.object({}),
  highlight_and_explain_field: z.object({
    field: FieldEnum,
    explanation: z.string().min(1).max(300).optional(),
  }),
  fill_contact_field: z.object({
    field: FieldEnum,
    value: z.string().max(500),
  }),
  clear_contact_field: z.object({
    field: FieldEnum,
  }),
  read_screen_state: z.object({}),
  confirm_contact_details: z.object({}),
  save_contact: z.object({
    confirmDuplicate: z.boolean().optional(),
  }),
  open_saved_contact: z.object({
    recordId: z.string().optional(),
    name: z.string().optional(),
  }),
  reset_workflow: z.object({}),
} as const;

export type ToolName = keyof typeof ToolSchemas;

export const GEMINI_FUNCTION_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'open_contacts_list',
    description:
      'Navigate to the Contacts module list view in EspoCRM. Call this first when guiding a user from the Dashboard.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'open_create_contact_form',
    description:
      'Click the Create Contact button in EspoCRM to open the New Contact form (#Contact/create). If already on #Contact/create, returns the existing form without clearing data.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'highlight_and_explain_field',
    description:
      'Visually move the animated pointer and highlight box onto a specific field on the Contact form without modifying its value. Use when walking the user through a field or answering a question about what a field does.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        field: {
          type: Type.STRING,
          enum: [...CONTACT_FIELDS],
          description: 'EspoCRM contact field name to highlight on screen.',
        },
        explanation: {
          type: Type.STRING,
          description: 'Short label shown in the on-screen spotlight badge.',
        },
      },
      required: ['field'],
    },
  },
  {
    name: 'fill_contact_field',
    description:
      'Move cursor, highlight, and type a value into one field on the Create Contact form, then verify the DOM readback. Note: EspoCRM does not have a Job Title field on the default create form; Last Name is required.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        field: {
          type: Type.STRING,
          enum: [...CONTACT_FIELDS],
          description: 'Target field on the Create Contact form.',
        },
        value: {
          type: Type.STRING,
          description:
            'Value to enter. For salutation use "Mr.", "Ms.", "Mrs.", or "Dr.". For account, provide the company name to search/link.',
        },
      },
      required: ['field', 'value'],
    },
  },
  {
    name: 'clear_contact_field',
    description: 'Clear the current value of a field on the Create Contact form.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        field: {
          type: Type.STRING,
          enum: [...CONTACT_FIELDS],
        },
      },
      required: ['field'],
    },
  },
  {
    name: 'read_screen_state',
    description:
      'Read the exact live DOM state of EspoCRM right now (route, URL, field values, validation errors, saved record details). Call this after any interruption or if unsure what is currently on screen.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'confirm_contact_details',
    description:
      'Lock the current form values for saving ONLY AFTER you have read back the values to the user and the user explicitly confirmed ("yes", "save it", "looks good"). Required immediately before save_contact.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'save_contact',
    description:
      'Click the Save button in EspoCRM and verify that the record transitions to #Contact/view/<id>. Blocked by server guard unless confirm_contact_details succeeded for the exact current form values and epoch. Set confirmDuplicate=true ONLY if EspoCRM showed a duplicate warning and the user explicitly approved saving anyway.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        confirmDuplicate: {
          type: Type.BOOLEAN,
          description: 'Set true only after user confirms saving despite duplicate modal.',
        },
      },
    },
  },
  {
    name: 'open_saved_contact',
    description:
      'Open a saved Contact detail view by recordId or search by name in the Contacts list so the user can inspect the saved record.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        recordId: { type: Type.STRING, description: 'Optional EspoCRM contact record ID' },
        name: { type: Type.STRING, description: 'Optional contact name to open from the Contacts list' },
      },
    },
  },
  {
    name: 'reset_workflow',
    description: 'Cancel any unsaved contact form and return to the Contacts list to start fresh.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
];

export interface ToolResultPayload {
  [key: string]: unknown;
  ok: boolean;
  status: string;
  phase: string;
  dom: ScreenSnapshot;
  verifiedValue?: string;
  candidates?: string[];
  recordId?: string;
  savedName?: string;
  error?: string;
  llm_instruction: string;
}

export interface ToolRouterCallbacks {
  onStateChange?: (state: SessionState, statusLabel: string) => void;
  onDomSnapshot?: (snapshot: ScreenSnapshot) => void;
  onToolEvent?: (ev: {
    callId: string;
    tool: string;
    args: Record<string, unknown>;
    status: 'running' | 'ok' | 'blocked' | 'cancelled' | 'error';
    latencyMs?: number;
    note?: string;
  }) => void;
}

const RECOVERY_TOOLS = new Set(['reset_workflow', 'read_screen_state']);

export class ToolRouter {
  constructor(
    private readonly browser: IBrowserDriver,
    private readonly state: SessionState,
    private readonly queue: ActionQueue,
    private readonly stuck: StuckDetector,
    private readonly callbacks: ToolRouterCallbacks = {}
  ) {}

  private updateDom(snapshot: ScreenSnapshot): void {
    this.state.domSnapshot = snapshot;
    this.callbacks.onDomSnapshot?.(snapshot);
  }

  private emitState(statusLabel: string): void {
    this.callbacks.onStateChange?.(this.state, statusLabel);
  }

  async execute(callId: string, toolName: string, rawArgs: unknown): Promise<ToolResultPayload> {
    const startMs = Date.now();
    const argsObj =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};

    if (!RECOVERY_TOOLS.has(toolName)) {
      const stuckCheck = this.stuck.check();
      if (stuckCheck.stuck) {
        return {
          ok: false,
          status: 'stuck_escalated',
          phase: this.state.phase,
          dom: this.state.domSnapshot,
          error: stuckCheck.reason,
          llm_instruction:
            'TOOL LOOP LIMIT REACHED: Stop calling tools immediately. Explain clearly to the user what is on screen right now and ask how they want to proceed or invite them to click directly on the screen.',
        };
      }
    }

    if (!(toolName in ToolSchemas)) {
      this.stuck.recordFailure();
      return {
        ok: false,
        status: 'unknown_tool',
        phase: this.state.phase,
        dom: this.state.domSnapshot,
        error: `Unknown tool: ${toolName}`,
        llm_instruction: `Tool "${toolName}" does not exist. Choose one of the declared EspoCRM tools.`,
      };
    }

    const schema = ToolSchemas[toolName as ToolName];
    const parsed = schema.safeParse(argsObj);
    if (!parsed.success) {
      this.stuck.recordFailure();
      return {
        ok: false,
        status: 'invalid_args',
        phase: this.state.phase,
        dom: this.state.domSnapshot,
        error: parsed.error.issues.map((i) => i.message).join('; '),
        llm_instruction: `Invalid arguments for ${toolName}: ${parsed.error.message}. Fix the arguments and retry, or ask the user for clarification.`,
      };
    }

    this.callbacks.onToolEvent?.({
      callId,
      tool: toolName,
      args: argsObj,
      status: 'running',
    });

    const capturedEpoch = this.queue.getEpoch();
    const queued = await this.queue.enqueue<ToolResultPayload>(
      callId,
      `${toolName}(${JSON.stringify(argsObj).slice(0, 60)})`,
      async () => this.runToolBody(toolName as ToolName, parsed.data as Record<string, unknown>),
      capturedEpoch
    );

    const latencyMs = Date.now() - startMs;

    if (queued.status === 'cancelled_before_start') {
      this.callbacks.onToolEvent?.({
        callId,
        tool: toolName,
        args: argsObj,
        status: 'cancelled',
        latencyMs,
        note: 'Dropped due to user interruption before execution',
      });
      return {
        ok: false,
        status: 'cancelled_before_start',
        phase: this.state.phase,
        dom: this.state.domSnapshot,
        llm_instruction:
          'This action was cancelled before running because the user interrupted. Address the user interruption using the latest screen state.',
      };
    }

    if (queued.status === 'error' || !queued.value) {
      this.stuck.recordFailure();
      const errMsg = queued.error?.message || 'Tool execution failed';
      this.callbacks.onToolEvent?.({
        callId,
        tool: toolName,
        args: argsObj,
        status: 'error',
        latencyMs,
        note: errMsg,
      });
      const fresh = await this.browser.readScreenSnapshot().catch(() => this.state.domSnapshot);
      this.updateDom(fresh);
      return {
        ok: false,
        status: 'error',
        phase: this.state.phase,
        dom: fresh,
        error: errMsg,
        llm_instruction: `Browser action failed (${errMsg}). Read the current screen snapshot carefully and explain honestly what happened or ask the user how to proceed.`,
      };
    }

    const result = queued.value;
    if (result.status === 'blocked') {
      this.stuck.recordBlocked();
    } else if (result.ok) {
      this.stuck.recordSuccess();
    } else if (result.status === 'error') {
      this.stuck.recordFailure();
    }

    if (queued.status === 'cancelled_but_executed') {
      this.callbacks.onToolEvent?.({
        callId,
        tool: toolName,
        args: argsObj,
        status: result.ok ? 'ok' : 'cancelled',
        latencyMs,
        note: `Completed atomic step right as user interrupted (${result.verifiedValue ?? result.recordId ?? result.status})`,
      });
      return {
        ...result,
        status: 'cancelled_but_executed',
        llm_instruction: `Note: ${toolName} had already started and finished on screen right as the user interrupted (ok=${result.ok}). Report the real current DOM state honestly. ${result.llm_instruction}`,
      };
    }

    this.callbacks.onToolEvent?.({
      callId,
      tool: toolName,
      args: argsObj,
      status: result.status === 'blocked' ? 'blocked' : result.ok ? 'ok' : 'error',
      latencyMs,
      note: result.verifiedValue ?? result.recordId ?? result.error,
    });

    return result;
  }

  private async runToolBody(
    toolName: ToolName,
    args: Record<string, unknown>
  ): Promise<ToolResultPayload> {
    // Re-evaluate tool policy INSIDE the queue using live state & fresh DOM
    const currentDom = await this.browser.readScreenSnapshot();
    this.updateDom(currentDom);
    const policy = checkToolPolicy(this.state.phase, toolName, currentDom);
    if (!policy.allowed) {
      return {
        ok: false,
        status: 'blocked',
        phase: this.state.phase,
        dom: currentDom,
        error: policy.reason,
        llm_instruction: policy.llmInstruction,
      };
    }

    switch (toolName) {
      case 'open_contacts_list': {
        this.state.phase = 'NAVIGATING';
        this.emitState('Opening Contacts');
        const dom = await this.browser.openContactsList();
        this.updateDom(dom);
        this.state.phase = 'COLLECTING';
        this.emitState('On Contacts List');
        return {
          ok: true,
          status: 'ok',
          phase: this.state.phase,
          dom,
          llm_instruction:
            'Contacts list is now open on screen. Tell the user briefly and ask if they want you to open the Create Contact form (or call open_create_contact_form if they already asked to create a contact).',
        };
      }

      case 'open_create_contact_form': {
        if (currentDom.route === 'contact_create') {
          this.state.phase = currentDom.fields.lastName.trim() ? 'REVIEW' : 'COLLECTING';
          this.emitState('Create Contact Form Ready');
          return {
            ok: true,
            status: 'ok',
            phase: this.state.phase,
            dom: currentDom,
            llm_instruction:
              'The Create Contact form is already open on screen with the current fields preserved. Ask what details to fill or update.',
          };
        }

        invalidateConfirmation(this.state, 'NAVIGATING');
        this.state.lastMutationTurnSeq = this.state.userTurnSeq;
        this.state.phase = 'NAVIGATING';
        this.emitState('Opening Create Contact Form');
        const dom = await this.browser.openCreateContactForm();
        this.updateDom(dom);
        this.state.phase = 'COLLECTING';
        this.emitState('Collecting Contact Details');
        return {
          ok: true,
          status: 'ok',
          phase: this.state.phase,
          dom,
          llm_instruction:
            'The New Contact form (#Contact/create) is now open. Note that Last Name is required (First Name, Email, Phone, Account, Address, and Description are optional; there is no Job Title field on this create form). Ask the user for the contact details they want to enter.',
        };
      }

      case 'highlight_and_explain_field': {
        const field = args.field as ContactFieldName;
        const explanation = (args.explanation as string | undefined) ?? field;
        const dom = await this.browser.highlightField(field, explanation);
        this.updateDom(dom);
        return {
          ok: true,
          status: 'ok',
          phase: this.state.phase,
          dom,
          verifiedValue: dom.fields[field],
          llm_instruction: `The "${field}" field is now highlighted on screen (current value: "${dom.fields[field] || '(empty)'}"). Answer the user's question concisely in context, then offer to resume.`,
        };
      }

      case 'fill_contact_field': {
        const field = args.field as ContactFieldName;
        const value = String(args.value ?? '');
        invalidateConfirmation(this.state, 'FILLING');
        this.state.lastMutationTurnSeq = this.state.userTurnSeq;
        this.state.phase = 'FILLING';
        this.emitState(`Filling ${field}`);

        const outcome = await this.browser.fillField(field, value);
        this.updateDom(outcome.snapshot);

        if (outcome.ambiguous) {
          this.state.phase = 'COLLECTING';
          this.emitState('Clarifying Account');
          return {
            ok: false,
            status: 'ambiguous_match',
            phase: this.state.phase,
            dom: outcome.snapshot,
            candidates: outcome.candidates ?? [],
            error: outcome.error || 'Account autocomplete needs clarification.',
            llm_instruction: outcome.candidates?.length
              ? `DO NOT GUESS OR AUTO-SELECT. EspoCRM returned candidate accounts: ${outcome.candidates.join(', ')}. Ask the user clearly which exact account they want to link, or whether to leave Account blank.`
              : `No existing account matched "${value}" in EspoCRM. Tell the user no matching account was found and ask whether to try another company name or leave Account blank.`,
          };
        }

        if (!outcome.ok) {
          this.state.phase = 'COLLECTING';
          this.emitState('Field Check Needed');
          return {
            ok: false,
            status: 'verification_failed',
            phase: this.state.phase,
            dom: outcome.snapshot,
            verifiedValue: outcome.verifiedValue,
            error: outcome.error,
            llm_instruction: `Field "${field}" could not be verified on screen (${outcome.error}). Current DOM value is "${outcome.verifiedValue}". Ask the user to clarify or try again.`,
          };
        }

        this.state.phase = outcome.snapshot.fields.lastName.trim() ? 'REVIEW' : 'COLLECTING';
        this.emitState(this.state.phase === 'REVIEW' ? 'Ready to Review' : 'Collecting Details');
        return {
          ok: true,
          status: 'ok',
          phase: this.state.phase,
          dom: outcome.snapshot,
          verifiedValue: outcome.verifiedValue,
          llm_instruction: `Verified on screen: ${field} is now "${outcome.verifiedValue}". Only report this exact verified value. If any required field is missing (missing: ${outcome.snapshot.requiredMissing.join(', ') || 'none'}) or more details remain, continue collecting; otherwise read back the full form and ask "Shall I go ahead and save this contact?"`,
        };
      }

      case 'clear_contact_field': {
        const field = args.field as ContactFieldName;
        invalidateConfirmation(this.state, 'FILLING');
        this.state.lastMutationTurnSeq = this.state.userTurnSeq;
        this.state.phase = 'FILLING';
        this.emitState(`Clearing ${field}`);
        const dom = await this.browser.clearField(field);
        this.updateDom(dom);
        this.state.phase = dom.fields.lastName.trim() ? 'REVIEW' : 'COLLECTING';
        this.emitState('Field Cleared');
        return {
          ok: true,
          status: 'ok',
          phase: this.state.phase,
          dom,
          verifiedValue: dom.fields[field],
          llm_instruction: `Cleared ${field} on screen (now "${dom.fields[field]}"). Confirmation reset.`,
        };
      }

      case 'read_screen_state': {
        return {
          ok: true,
          status: 'ok',
          phase: this.state.phase,
          dom: currentDom,
          llm_instruction:
            'This is the exact current live DOM state on screen. Ground your entire response on these real values.',
        };
      }

      case 'confirm_contact_details': {
        const res = confirmContactDetails(this.state, currentDom);
        if (!res.ok) {
          this.emitState('Needs Confirmation');
          return {
            ok: false,
            status: 'blocked',
            phase: this.state.phase,
            dom: currentDom,
            error: res.reason,
            llm_instruction: res.llmInstruction,
          };
        }
        this.emitState('Confirmed - Ready to Save');
        return {
          ok: true,
          status: 'ok',
          phase: this.state.phase,
          dom: currentDom,
          llm_instruction:
            'User confirmation locked for current DOM values. You may now call save_contact immediately.',
        };
      }

      case 'save_contact': {
        const confirmDuplicate = Boolean(args.confirmDuplicate);
        const guard = checkSaveGuard(this.state, currentDom, confirmDuplicate);
        if (!guard.allowed) {
          this.emitState('Save Blocked by Guard');
          return {
            ok: false,
            status: 'blocked',
            phase: this.state.phase,
            dom: currentDom,
            error: guard.reason,
            llm_instruction: guard.llmInstruction,
          };
        }

        const expectedFirst = currentDom.fields.firstName.trim();
        const expectedLast = currentDom.fields.lastName.trim();

        this.state.phase = 'SAVING';
        this.emitState('Saving Contact...');
        const saveRes = await this.browser.clickSaveAndVerify({ confirmDuplicate });
        this.updateDom(saveRes.snapshot);

        if (saveRes.duplicateWarning) {
          this.state.duplicateWarnedTurnSeq = this.state.userTurnSeq;
          this.state.phase = 'AWAIT_CONFIRM';
          this.emitState('Duplicate Warning - Confirm?');
          return {
            ok: false,
            status: 'duplicate_warning',
            phase: this.state.phase,
            dom: saveRes.snapshot,
            error: saveRes.error,
            llm_instruction:
              'DUPLICATE WARNING ON SCREEN: EspoCRM found a possible duplicate contact and popped up a confirmation dialog. Do NOT claim saved. Tell the user about the duplicate warning and ask whether they want to save anyway (call save_contact with confirmDuplicate=true next turn) or edit the fields.',
          };
        }

        if (!saveRes.ok) {
          invalidateConfirmation(this.state, 'REVIEW');
          this.emitState('Save Verification Failed');
          return {
            ok: false,
            status: 'error',
            phase: this.state.phase,
            dom: saveRes.snapshot,
            error: saveRes.error,
            llm_instruction: `Save did NOT verify (${saveRes.error}). Do NOT tell the user it was saved. Check validationErrors on screen and explain what happened.`,
          };
        }

        // Cross-check saved header name contains confirmed last name (and first name if set)
        const savedName = (saveRes.savedName || '').trim();
        const nameMatches =
          savedName.toLowerCase().includes(expectedLast.toLowerCase()) &&
          (!expectedFirst || savedName.toLowerCase().includes(expectedFirst.toLowerCase()));
        if (!nameMatches) {
          invalidateConfirmation(this.state, 'REVIEW');
          this.emitState('Saved Record Mismatch');
          return {
            ok: false,
            status: 'error',
            phase: this.state.phase,
            dom: saveRes.snapshot,
            error: `Saved record header "${savedName}" did not match expected "${expectedFirst} ${expectedLast}".`,
            llm_instruction:
              'Saved detail page name did not match what was entered. Inspect the screen carefully before claiming success.',
          };
        }

        this.state.phase = 'VERIFIED';
        this.state.confirmedHash = null;
        this.state.confirmedFieldsSnapshot = null;
        this.state.confirmEpoch = -1;
        this.emitState(`Saved #${saveRes.recordId}`);
        return {
          ok: true,
          status: 'ok',
          phase: this.state.phase,
          dom: saveRes.snapshot,
          recordId: saveRes.recordId,
          savedName: saveRes.savedName,
          llm_instruction: `VERIFIED SAVED: Contact "${saveRes.savedName}" is saved and open at ${saveRes.url} (record ID ${saveRes.recordId}). Now congratulate the user and confirm the saved record is visible on screen.`,
        };
      }

      case 'open_saved_contact': {
        const res = await this.browser.openSavedContact({
          recordId: args.recordId as string | undefined,
          name: args.name as string | undefined,
        });
        this.updateDom(res.snapshot);
        if (!res.ok) {
          return {
            ok: false,
            status: 'error',
            phase: this.state.phase,
            dom: res.snapshot,
            error: res.error,
            llm_instruction: `Could not open requested contact (${res.error}). Report accurately what is on screen.`,
          };
        }
        this.state.phase = 'VERIFIED';
        this.emitState(`Viewing #${res.recordId}`);
        return {
          ok: true,
          status: 'ok',
          phase: this.state.phase,
          dom: res.snapshot,
          recordId: res.recordId,
          llm_instruction: `Opened saved contact record ${res.recordId} on screen.`,
        };
      }

      case 'reset_workflow': {
        invalidateConfirmation(this.state, 'IDLE');
        this.state.lastMutationTurnSeq = this.state.userTurnSeq;
        this.state.phase = 'NAVIGATING';
        this.emitState('Resetting...');
        const dom = await this.browser.resetWorkflow();
        this.updateDom(dom);
        this.state.phase = 'IDLE';
        this.emitState('Ready');
        return {
          ok: true,
          status: 'ok',
          phase: this.state.phase,
          dom,
          llm_instruction: 'Workflow reset back to Contacts list. Ask how you can help next.',
        };
      }
    }
  }
}
