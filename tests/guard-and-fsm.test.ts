import { describe, expect, it } from 'vitest';
import { ActionQueue } from '../src/core/actions.js';
import {
  checkSaveGuard,
  invalidateConfirmation,
  isExplicitConfirmationUtterance,
  StuckDetector,
} from '../src/core/guard.js';
import {
  createEmptyFields,
  createInitialSessionState,
  type ContactFieldName,
  type ScreenSnapshot,
} from '../src/core/state.js';
import {
  ToolRouter,
  type FillFieldOutcome,
  type IBrowserDriver,
  type OpenRecordOutcome,
  type SaveOutcome,
} from '../src/core/tools.js';
import {
  sanitizePrematureSaveClaim,
  stripSpeechFormatting,
  trimHistorySafely,
} from '../src/voice/hybrid.js';

class FakeBrowserDriver implements IBrowserDriver {
  route: ScreenSnapshot['route'] = 'dashboard';
  fields = createEmptyFields();
  savedCount = 0;
  lastSavedId = '';
  saveCalls = 0;
  duplicateModalNext = false;
  duplicateModalOpen = false;

  private snap(): ScreenSnapshot {
    return {
      url:
        this.route === 'contact_create'
          ? 'https://demo.us.espocrm.com/?l=en_US#Contact/create'
          : this.route === 'contact_view'
          ? `https://demo.us.espocrm.com/?l=en_US#Contact/view/${this.lastSavedId}`
          : 'https://demo.us.espocrm.com/?l=en_US#Contact',
      route: this.route,
      pageTitle: 'EspoCRM Demo',
      fields: { ...this.fields },
      requiredMissing:
        this.route === 'contact_create' && !this.fields.lastName.trim() ? ['lastName'] : [],
      validationErrors: [],
      duplicateModalOpen: this.duplicateModalOpen,
      ...(this.route === 'contact_view'
        ? {
            savedRecord: {
              id: this.lastSavedId,
              name: `${this.fields.firstName} ${this.fields.lastName}`.trim(),
              email: this.fields.email,
              url: `https://demo.us.espocrm.com/?l=en_US#Contact/view/${this.lastSavedId}`,
            },
          }
        : {}),
      capturedAt: new Date().toISOString(),
    };
  }

  async ensureLoggedIn() {}
  async readScreenSnapshot() {
    return this.snap();
  }
  async openContactsList() {
    this.route = 'contact_list';
    return this.snap();
  }
  async openCreateContactForm() {
    if (this.route === 'contact_create') return this.snap();
    this.route = 'contact_create';
    this.fields = createEmptyFields();
    return this.snap();
  }
  async highlightField(_field: ContactFieldName) {
    return this.snap();
  }
  async fillField(field: ContactFieldName, value: string): Promise<FillFieldOutcome> {
    if (field === 'account' && value === 'AmbiguousCorp') {
      return {
        ok: false,
        verifiedValue: '',
        ambiguous: true,
        candidates: ['AmbiguousCorp East', 'AmbiguousCorp West'],
        error: 'Multiple accounts matched',
        snapshot: this.snap(),
      };
    }
    this.fields[field] = value;
    return { ok: true, verifiedValue: value, snapshot: this.snap() };
  }
  async clearField(field: ContactFieldName) {
    this.fields[field] = '';
    return this.snap();
  }
  async clickSaveAndVerify(opts?: { confirmDuplicate?: boolean }): Promise<SaveOutcome> {
    if (this.duplicateModalNext && !opts?.confirmDuplicate) {
      this.duplicateModalOpen = true;
      return {
        ok: false,
        duplicateWarning: true,
        error: 'Possible duplicate contact detected',
        snapshot: this.snap(),
      };
    }
    this.duplicateModalOpen = false;
    this.duplicateModalNext = false;
    this.saveCalls += 1;
    this.savedCount += 1;
    this.lastSavedId = `rec_${this.savedCount}`;
    this.route = 'contact_view';
    return {
      ok: true,
      recordId: this.lastSavedId,
      savedName: `${this.fields.firstName} ${this.fields.lastName}`.trim(),
      url: `https://demo.us.espocrm.com/?l=en_US#Contact/view/${this.lastSavedId}`,
      snapshot: this.snap(),
    };
  }
  async openSavedContact(): Promise<OpenRecordOutcome> {
    this.route = 'contact_view';
    return { ok: true, recordId: this.lastSavedId, snapshot: this.snap() };
  }
  async resetWorkflow() {
    this.route = 'contact_list';
    this.fields = createEmptyFields();
    return this.snap();
  }
}

describe('Cedric Save Guard, FSM, ActionQueue, StuckDetector & Engine Helpers', () => {
  it('blocks premature save_contact before confirm_contact_details', async () => {
    const browser = new FakeBrowserDriver();
    const state = createInitialSessionState('t1');
    const router = new ToolRouter(browser, state, new ActionQueue(), new StuckDetector());

    state.userTurnSeq = 1;
    state.lastUserTranscript = 'Create John Smith and save it';
    await router.execute('1', 'open_create_contact_form', {});
    await router.execute('2', 'fill_contact_field', { field: 'firstName', value: 'John' });
    await router.execute('3', 'fill_contact_field', { field: 'lastName', value: 'Smith' });

    // Even if user said "save it" in turn 1, confirm_contact_details MUST fail because form was mutated in turn 1
    const sameTurnConfirm = await router.execute('3b', 'confirm_contact_details', {});
    expect(sameTurnConfirm.ok).toBe(false);
    expect(sameTurnConfirm.status).toBe('blocked');

    const blockedSave = await router.execute('4', 'save_contact', {});
    expect(blockedSave.ok).toBe(false);
    expect(blockedSave.status).toBe('blocked');
    expect(browser.saveCalls).toBe(0);
  });

  it('validates confirmation utterances strictly (rejects questions and negations)', () => {
    expect(isExplicitConfirmationUtterance('Yes, please save it')).toBe(true);
    expect(isExplicitConfirmationUtterance('Looks good, go ahead')).toBe(true);
    expect(isExplicitConfirmationUtterance('Is that correct?')).toBe(false);
    expect(isExplicitConfirmationUtterance('Can you save?')).toBe(false);
    expect(isExplicitConfirmationUtterance('No, that is not ok')).toBe(false);
    expect(isExplicitConfirmationUtterance('That is not correct')).toBe(false);
    expect(isExplicitConfirmationUtterance('Wait, change first name to Jon')).toBe(false);
  });

  it('blocks stale confirmation epoch even with NO subsequent field edits', async () => {
    const browser = new FakeBrowserDriver();
    const state = createInitialSessionState('t-epoch');
    const queue = new ActionQueue();
    const router = new ToolRouter(browser, state, queue, new StuckDetector());

    state.userTurnSeq = 1;
    await router.execute('1', 'open_create_contact_form', {});
    await router.execute('2', 'fill_contact_field', { field: 'firstName', value: 'John' });
    await router.execute('3', 'fill_contact_field', { field: 'lastName', value: 'Smith' });

    // User confirms on turn 2
    state.userTurnSeq = 2;
    state.lastUserTranscript = 'Yes, save it';
    const confirmed = await router.execute('4', 'confirm_contact_details', {});
    expect(confirmed.ok).toBe(true);
    expect(state.confirmEpoch).toBe(1);

    // User interrupts -> epoch bumps to 2 without editing any field
    queue.interrupt();
    state.epoch = queue.getEpoch();
    expect(state.epoch).toBe(2);

    // Directly test checkSaveGuard detects stale epoch before phase reset
    const guardRes = checkSaveGuard(state, await browser.readScreenSnapshot());
    expect(guardRes.allowed).toBe(false);
    if (!guardRes.allowed) {
      expect(guardRes.reason).toContain('Stale confirmation epoch');
    }
  });

  it('does not auto-confirm duplicate modal; requires fresh user turn to confirm duplicate', async () => {
    const browser = new FakeBrowserDriver();
    browser.duplicateModalNext = true;
    const state = createInitialSessionState('t-dup');
    const router = new ToolRouter(browser, state, new ActionQueue(), new StuckDetector());

    state.userTurnSeq = 1;
    await router.execute('1', 'open_create_contact_form', {});
    await router.execute('2', 'fill_contact_field', { field: 'lastName', value: 'Smith' });

    state.userTurnSeq = 2;
    state.lastUserTranscript = 'Yes, save it';
    await router.execute('3', 'confirm_contact_details', {});

    const firstTry = await router.execute('4', 'save_contact', {});
    expect(firstTry.ok).toBe(false);
    expect(firstTry.status).toBe('duplicate_warning');
    expect(browser.saveCalls).toBe(0);

    // Same turn trying confirmDuplicate=true must be blocked
    const sameTurnDup = await router.execute('5', 'save_contact', { confirmDuplicate: true });
    expect(sameTurnDup.ok).toBe(false);
    expect(sameTurnDup.status).toBe('blocked');

    // Fresh user turn confirming duplicate succeeds
    state.userTurnSeq = 3;
    state.lastUserTranscript = 'Yes, create duplicate anyway';
    const confirmedDup = await router.execute('6', 'save_contact', { confirmDuplicate: true });
    expect(confirmedDup.ok).toBe(true);
    expect(confirmedDup.recordId).toBe('rec_1');
  });

  it('preserves existing form data if open_create_contact_form is called while already on contact_create', async () => {
    const browser = new FakeBrowserDriver();
    const state = createInitialSessionState('t-preserve');
    const router = new ToolRouter(browser, state, new ActionQueue(), new StuckDetector());

    state.userTurnSeq = 1;
    await router.execute('1', 'open_create_contact_form', {});
    await router.execute('2', 'fill_contact_field', { field: 'firstName', value: 'Jon' });
    const reOpen = await router.execute('3', 'open_create_contact_form', {});
    expect(reOpen.ok).toBe(true);
    expect(reOpen.dom.fields.firstName).toBe('Jon');
  });

  it('returns ambiguous_match without clicking when account autocomplete has multiple candidates', async () => {
    const browser = new FakeBrowserDriver();
    const state = createInitialSessionState('t4');
    const router = new ToolRouter(browser, state, new ActionQueue(), new StuckDetector());

    state.userTurnSeq = 1;
    await router.execute('1', 'open_create_contact_form', {});
    const res = await router.execute('2', 'fill_contact_field', {
      field: 'account',
      value: 'AmbiguousCorp',
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('ambiguous_match');
    expect(res.candidates).toEqual(['AmbiguousCorp East', 'AmbiguousCorp West']);
  });

  it('executes ActionQueue sequentially, handles synchronous & mid-flight interrupts, and survives rejecting tasks', async () => {
    const queue = new ActionQueue();
    const log: string[] = [];

    // 1. Sequential ordering + error resilience
    const a = queue.enqueue('a', 'stepA', async () => {
      await new Promise((r) => setTimeout(r, 15));
      log.push('A');
      return 'A';
    });
    const b = queue.enqueue('b', 'stepB', async () => {
      throw new Error('boom');
    });
    const c = queue.enqueue('c', 'stepC', async () => {
      log.push('C');
      return 'C';
    });
    const [ra, rb, rc] = await Promise.all([a, b, c]);
    expect(ra.status).toBe('ok');
    expect(rb.status).toBe('error');
    expect(rc.status).toBe('ok');
    expect(log).toEqual(['A', 'C']);

    // 2. Synchronous interrupt before first microtask starts -> drops both queued items
    const pSync1 = queue.enqueue('s1', 'sync1', async () => 'x');
    const pSync2 = queue.enqueue('s2', 'sync2', async () => 'y');
    expect(queue.interrupt()).toEqual(['sync1', 'sync2']);
    expect((await pSync1).status).toBe('cancelled_before_start');
    expect((await pSync2).status).toBe('cancelled_before_start');

    // 3. Mid-flight interrupt while step1 is running -> step1 returns cancelled_but_executed, step2 cancelled_before_start
    const p1 = queue.enqueue('c1', 'step1', async () => {
      await new Promise((r) => setTimeout(r, 35));
      return 1;
    });
    const p2 = queue.enqueue('c2', 'step2', async () => 2);
    await new Promise((r) => setTimeout(r, 8)); // let step1 start
    const dropped = queue.interrupt();
    expect(dropped).toEqual(['step2']);
    expect((await p1).status).toBe('cancelled_but_executed');
    expect((await p2).status).toBe('cancelled_before_start');

    // 4. cancelCallIds skips targeted call
    const p3 = queue.enqueue('c3', 'step3', async () => 3);
    queue.cancelCallIds(['c3']);
    expect((await p3).status).toBe('cancelled_before_start');
  });

  it('recovers StuckDetector on resetTurn and caps repeated policy blocks', () => {
    const sd = new StuckDetector(3, 12, 3);
    sd.recordFailure();
    sd.recordFailure();
    expect(sd.check().stuck).toBe(false);
    sd.recordSuccess();
    sd.recordFailure();
    sd.recordFailure();
    expect(sd.check().stuck).toBe(false);
    sd.recordFailure();
    expect(sd.check().stuck).toBe(true);

    // New user turn unlocks
    sd.resetTurn();
    expect(sd.check().stuck).toBe(false);

    // Repeated policy blocks trip cap
    sd.recordBlocked();
    sd.recordBlocked();
    sd.recordBlocked();
    expect(sd.check().stuck).toBe(true);
  });

  it('handles hybrid engine text sanitization and safe history boundary trimming', () => {
    expect(stripSpeechFormatting('Hello **Jon** `Smith`!')).toBe('Hello Jon Smith!');
    expect(sanitizePrematureSaveClaim('I have saved the contact for you.', 'REVIEW')).toContain(
      'have not clicked Save yet'
    );
    expect(sanitizePrematureSaveClaim('I have saved the contact!', 'VERIFIED')).toBe(
      'I have saved the contact!'
    );
    expect(sanitizePrematureSaveClaim('I have not saved it yet.', 'REVIEW')).toBe(
      'I have not saved it yet.'
    );

    const history = [
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [{ functionCall: { name: 'a', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'a', response: {} } }] },
      { role: 'model', parts: [{ text: 'done' }] },
      { role: 'user', parts: [{ text: 'next turn' }] },
      { role: 'model', parts: [{ text: 'ok' }] },
    ];
    // Slicing last 4 would land on functionResponse; trimHistorySafely must advance to 'next turn'
    const trimmed = trimHistorySafely(history as any, 4);
    expect(trimmed.length).toBe(2);
    expect(trimmed[0].parts?.[0]).toEqual({ text: 'next turn' });
  });
});
