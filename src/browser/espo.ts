import fs from 'node:fs';
import path from 'node:path';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
  type Response,
} from 'playwright';
import { envConfig } from '../common/config.js';
import { createLogger, type Logger } from '../common/logger.js';
import {
  createEmptyFields,
  type ContactFieldName,
  type ContactFingerprint,
  type EspoRoute,
  type ScreenSnapshot,
} from '../core/state.js';
import type {
  FillFieldOutcome,
  FindContactsResult,
  IBrowserDriver,
  OpenRecordOutcome,
  ReadyState,
  SaveOutcome,
} from '../core/tools.js';
import { clickElement, observePage, typeIntoElement } from './explore.js';
import type { AxElement } from '../core/explorePolicy.js';
import type { GenericActionOutcome, PageObservationResult } from '../core/tools.js';
import { OVERLAY_INIT_SCRIPT } from './overlay.js';
import {
  ESPO_SELECTORS,
  FIELD_CONTAINER_SELECTORS,
  FIELD_SELECTORS,
  SALUTATION_OPTIONS,
  VALIDATION_SELECTOR,
} from './selectors.js';

const baseLogger = createLogger('EspoBrowserDriver');

/** Deliberate pause after moving the on-screen pointer, so a human watching can follow the agent. */
const UI_PACING_MS = 200;
const NAV_TIMEOUT_MS = 40_000;
const ELEMENT_TIMEOUT_MS = 15_000;
const SAVE_RESPONSE_TIMEOUT_MS = 12_000;
const VIEW_TRANSITION_TIMEOUT_MS = 8_000;
const SEARCH_RESPONSE_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------------------------
// Shared Chromium process: one browser per server, one isolated BrowserContext per session.
// ---------------------------------------------------------------------------------------------

let sharedBrowser: Promise<Browser> | null = null;

function resolveChromiumExecutable(): string | undefined {
  const defaultPath = chromium.executablePath();
  if (defaultPath && fs.existsSync(defaultPath)) return defaultPath;

  // Windows: fall back to any Playwright-managed Chromium build that is installed.
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return undefined;
  const msPlaywright = path.join(localAppData, 'ms-playwright');
  if (!fs.existsSync(msPlaywright)) return undefined;
  const dirs = fs
    .readdirSync(msPlaywright)
    .filter((d) => d.startsWith('chromium-'))
    .sort()
    .reverse();
  for (const dir of dirs) {
    for (const exe of [
      path.join(msPlaywright, dir, 'chrome-win64', 'chrome.exe'),
      path.join(msPlaywright, dir, 'chrome-win', 'chrome.exe'),
    ]) {
      if (fs.existsSync(exe)) return exe;
    }
  }
  return undefined;
}

function chromiumArgs(): string[] {
  const args: string[] = [];
  if (envConfig.INSECURE_TLS) args.push('--ignore-certificate-errors');
  if (envConfig.CHROMIUM_NO_SANDBOX) args.push('--no-sandbox');
  return args;
}

export function getSharedBrowser(): Promise<Browser> {
  if (!sharedBrowser) {
    const executablePath = resolveChromiumExecutable();
    baseLogger.info('Launching shared Chromium', {
      headless: envConfig.HEADLESS,
      insecureTls: envConfig.INSECURE_TLS,
      noSandbox: envConfig.CHROMIUM_NO_SANDBOX,
    });
    const launching = chromium
      .launch({
        headless: envConfig.HEADLESS,
        ...(executablePath ? { executablePath } : {}),
        args: chromiumArgs(),
      })
      .then((browser) => {
        browser.on('disconnected', () => {
          if (sharedBrowser === launching) sharedBrowser = null;
        });
        return browser;
      })
      .catch((err) => {
        sharedBrowser = null;
        throw err;
      });
    sharedBrowser = launching;
  }
  return sharedBrowser;
}

export async function closeSharedBrowser(): Promise<void> {
  const pending = sharedBrowser;
  sharedBrowser = null;
  if (!pending) return;
  const browser = await pending.catch(() => null);
  await browser?.close().catch(() => {});
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

export function classifyRoute(url: string, hasLoginBtn: boolean): EspoRoute {
  if (hasLoginBtn) return 'login';
  const hashIdx = url.indexOf('#');
  const hash = hashIdx >= 0 ? url.slice(hashIdx + 1) : '';
  if (!hash) return 'dashboard';
  if (hash.startsWith('Contact/create')) return 'contact_create';
  if (/^Contact\/view\/[a-zA-Z0-9]+/.test(hash)) return 'contact_view';
  if (hash === 'Contact' || hash.startsWith('Contact?') || hash.startsWith('Contact/list')) return 'contact_list';
  return 'other';
}

export function normalizeSalutation(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase().replace(/\.$/, '');
  const map: Record<string, string> = {
    mr: 'Mr.',
    mister: 'Mr.',
    ms: 'Ms.',
    miss: 'Ms.',
    mrs: 'Mrs.',
    missus: 'Mrs.',
    dr: 'Dr.',
    doctor: 'Dr.',
  };
  return map[cleaned] ?? null;
}

export function valuesMatch(field: ContactFieldName, expected: string, actual: string): boolean {
  const exp = expected.trim();
  const act = actual.trim();
  if (exp === act) return true;
  if (field === 'email') return exp.toLowerCase() === act.toLowerCase();
  if (field === 'phone') {
    const expDigits = exp.replace(/\D/g, '');
    return expDigits.length > 0 && expDigits === act.replace(/\D/g, '');
  }
  return false;
}

function isContactCollectionUrl(url: string): boolean {
  try {
    return /\/api\/v1\/Contact\/?$/.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

function isContactApi(resp: Response, method: 'GET' | 'POST'): boolean {
  return resp.request().method() === method && isContactCollectionUrl(resp.url());
}

interface ContactApiRecord {
  id?: string;
  name?: string;
  emailAddress?: string | null;
}

const BODY_READ_TIMEOUT_MS = 5_000;

/** Playwright resolves responses at headers; reading the body has no deadline of its own. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/** Collects record ids from EspoCRM's duplicate (409) payload, whatever its exact shape. */
export function collectRecordIds(payload: unknown, out = new Set<string>()): string[] {
  if (Array.isArray(payload)) payload.forEach((p) => collectRecordIds(p, out));
  else if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    if (typeof rec.id === 'string' && /^[a-zA-Z0-9]{6,64}$/.test(rec.id)) out.add(rec.id);
    Object.values(rec).forEach((v) => collectRecordIds(v, out));
  }
  return [...out];
}

export function sameContactName(recordName: string | undefined, first: string, last: string): boolean {
  const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
  return norm(recordName ?? '') === norm(`${first} ${last}`);
}

// ---------------------------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------------------------

export class EspoBrowserDriver implements IBrowserDriver {
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private crashed = false;
  private pageListener: ((page: Page) => void) | null = null;
  private readonly log: Logger;

  constructor(log: Logger = baseLogger) {
    this.log = log;
  }

  /** Called with the new Page whenever the driver had to replace a crashed/closed page. */
  onPageReplaced(listener: (page: Page) => void): void {
    this.pageListener = listener;
  }

  async launch(): Promise<Page> {
    if (this.page && !this.page.isClosed()) return this.page;
    const browser = await getSharedBrowser();
    this.context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      ignoreHTTPSErrors: envConfig.INSECURE_TLS,
    });
    await this.context.addInitScript(OVERLAY_INIT_SCRIPT);
    return this.openMainPage();
  }

  private async openMainPage(): Promise<Page> {
    if (!this.context) throw new Error('Browser context not created');
    const page = await this.context.newPage();
    this.crashed = false;
    page.on('crash', () => {
      this.crashed = true;
      this.log.error('Main page crashed');
    });
    this.page = page;

    try {
      await page.goto(envConfig.ESPO_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    } catch {
      this.log.warn('Initial EspoCRM navigation timed out; retrying once');
      await page.goto(envConfig.ESPO_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    }
    await this.loginOn(page);
    return page;
  }

  private getPage(): Page {
    if (!this.page || this.page.isClosed()) throw new Error('Browser page is not available');
    return this.page;
  }

  async ensureReady(): Promise<ReadyState> {
    const contextAlive = this.context && this.context.browser()?.isConnected();
    if (!contextAlive) {
      this.log.warn('Browser context lost; relaunching');
      this.page = null;
      this.context = null;
      const page = await this.launch();
      this.pageListener?.(page);
      return 'relaunched';
    }
    if (!this.page || this.page.isClosed() || this.crashed) {
      this.log.warn('Main page unavailable; opening a new one', { crashed: this.crashed });
      await this.page?.close().catch(() => {});
      const page = await this.openMainPage();
      this.pageListener?.(page);
      return 'relaunched';
    }
    const page = this.page;
    if (await page.locator(ESPO_SELECTORS.loginButton).isVisible().catch(() => false)) {
      this.log.warn('EspoCRM session expired; logging in again');
      await this.loginOn(page);
      return 'relogged_in';
    }
    return 'ok';
  }

  async captureScreenshot(): Promise<Buffer | null> {
    if (!this.page || this.page.isClosed()) return null;
    return this.page.screenshot({ type: 'jpeg', quality: 70, timeout: 5000 }).catch(() => null);
  }

  private async showSpotlight(selector: string, label: string, ripple = false): Promise<void> {
    const page = this.getPage();
    // The overlay is installed on every document by the context init script.
    await page
      .evaluate(
        ({ sel, lbl, rip }) => {
          const w = window as unknown as {
            __cedricOverlay?: { highlight(s: string, l: string, r: boolean): boolean };
          };
          w.__cedricOverlay?.highlight(sel, lbl, rip);
        },
        { sel: selector, lbl: label, rip: ripple }
      )
      .catch(() => {});
    await page.waitForTimeout(UI_PACING_MS);
  }

  private async dismissDiscardPromptIfOpen(page: Page): Promise<void> {
    const confirmBtn = page.locator(ESPO_SELECTORS.discardConfirmBtn).first();
    if (await confirmBtn.isVisible({ timeout: 500 }).catch(() => false)) {
      await confirmBtn.click().catch(() => {});
      await confirmBtn.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
    }
  }

  private async navigateHash(page: Page, hash: string): Promise<void> {
    await page.evaluate((h) => {
      window.location.hash = h;
    }, hash);
  }

  /**
   * Signs in with the demo account if the login form is shown. The shared public demo logs
   * sessions out and periodically resets, so a login attempt is retried once before failing with
   * an explicit error (seen in traces: a click on Login that never completes during a reset).
   */
  private async loginOn(page: Page): Promise<void> {
    const loginLoc = page.locator(ESPO_SELECTORS.loginButton);
    const navContactsLoc = page.locator(ESPO_SELECTORS.navContacts);
    // EspoCRM renders the login form client-side after domcontentloaded.
    await loginLoc.or(navContactsLoc).first().waitFor({ state: 'visible', timeout: 25_000 });

    for (let attempt = 1; attempt <= 2; attempt++) {
      if (!(await loginLoc.isVisible().catch(() => false))) break;
      this.log.info('EspoCRM login screen detected; signing in with the demo account', { attempt });
      if (page === this.page) await this.showSpotlight(ESPO_SELECTORS.loginButton, 'Logging into EspoCRM', true);
      await loginLoc.click().catch(() => {});
      const ok = await navContactsLoc
        .waitFor({ state: 'visible', timeout: 12_000 })
        .then(() => true)
        .catch(() => false);
      if (ok) return;
    }

    if (!(await navContactsLoc.isVisible().catch(() => false))) {
      throw new Error('EspoCRM login did not complete (the shared public demo may be resetting). Try again shortly.');
    }
  }

  async readScreenSnapshot(): Promise<ScreenSnapshot> {
    const page = this.getPage();
    const url = page.url();
    const loginVisible = await page
      .locator(ESPO_SELECTORS.loginButton)
      .isVisible()
      .catch(() => false);
    const route = classifyRoute(url, loginVisible);

    const fields = createEmptyFields();
    let pageTitle = '';
    const validationErrors: string[] = [];
    const requiredMissing: string[] = [];
    let duplicateModalOpen = false;
    let savedRecord: ScreenSnapshot['savedRecord'] | undefined;

    try {
      pageTitle = (await page.title()) || '';
      duplicateModalOpen = await page
        .locator(ESPO_SELECTORS.duplicateSaveBtn)
        .isVisible()
        .catch(() => false);

      // NOTE: page.evaluate callbacks must not declare named helper functions. Dev builds (tsx /
      // esbuild keepNames) wrap them in a `__name()` helper that does not exist in the page.
      if (route === 'contact_create') {
        const extracted = await page.evaluate(
          ({ inputs, salutationItem, accountTag, validationText }) => ({
            values: Object.fromEntries(
              Object.entries(inputs).map(([key, s]) => [
                key,
                (document.querySelector(s) as HTMLInputElement | HTMLTextAreaElement | null)?.value ?? '',
              ])
            ),
            salutation: (document.querySelector(salutationItem)?.textContent || '').trim(),
            accountTags: Array.from(document.querySelectorAll(accountTag)).map((el) =>
              (el.textContent || '').replace(/×/g, '').trim()
            ),
            errors: Array.from(document.querySelectorAll(validationText))
              .map((e) => (e.textContent || '').trim())
              .filter(Boolean),
          }),
          {
            inputs: {
              firstName: FIELD_SELECTORS.firstName,
              lastName: FIELD_SELECTORS.lastName,
              email: FIELD_SELECTORS.email,
              phone: FIELD_SELECTORS.phone,
              account: FIELD_SELECTORS.account,
              description: FIELD_SELECTORS.description,
              addressStreet: FIELD_SELECTORS.addressStreet,
              addressCity: FIELD_SELECTORS.addressCity,
              addressCountry: FIELD_SELECTORS.addressCountry,
            },
            salutationItem: ESPO_SELECTORS.salutationItem,
            accountTag: ESPO_SELECTORS.accountTag,
            validationText: ESPO_SELECTORS.validationText,
          }
        );

        Object.assign(fields, extracted.values);
        fields.salutation = extracted.salutation;
        if (extracted.accountTags.length > 0) fields.account = extracted.accountTags.join(', ');
        validationErrors.push(...extracted.errors);
        if (!fields.lastName.trim()) requiredMissing.push('lastName');
      } else if (route === 'contact_view') {
        const match = /#Contact\/view\/([a-zA-Z0-9]+)/.exec(url);
        const detail = await page.evaluate(
          (selectors) =>
            Object.fromEntries(
              Object.entries(selectors).map(([key, s]) => [
                key,
                (document.querySelector(s)?.textContent || '').replace(/\s+/g, ' ').trim(),
              ])
            ) as Record<'name' | 'email' | 'phone' | 'account', string>,
          {
            name: ESPO_SELECTORS.detailHeaderTitle,
            email: '.cell[data-name="emailAddress"] .field',
            phone: '.cell[data-name="phoneNumber"] .field',
            account: '.cell[data-name="accounts"] .field',
          }
        );
        savedRecord = {
          id: match ? match[1] : '',
          name: detail.name,
          email: detail.email || undefined,
          phone: detail.phone || undefined,
          account: detail.account || undefined,
          url,
        };
      }
    } catch (err) {
      this.log.warn('Snapshot partial read error', { error: (err as Error).message });
    }

    return {
      url,
      route,
      pageTitle,
      fields,
      requiredMissing,
      validationErrors,
      duplicateModalOpen,
      ...(savedRecord ? { savedRecord } : {}),
      capturedAt: new Date().toISOString(),
    };
  }

  async openContactsList(): Promise<ScreenSnapshot> {
    const page = this.getPage();
    const navLink = page.locator(ESPO_SELECTORS.navContacts);
    if (!(await navLink.isVisible().catch(() => false))) {
      const toggle = page.locator(ESPO_SELECTORS.navToggle);
      if (await toggle.isVisible().catch(() => false)) await toggle.click();
    }

    if (await navLink.isVisible().catch(() => false)) {
      await this.showSpotlight(ESPO_SELECTORS.navContacts, 'Open Contacts', true);
      await navLink.click();
    } else {
      await this.navigateHash(page, 'Contact');
    }

    await this.dismissDiscardPromptIfOpen(page);
    await page.locator(ESPO_SELECTORS.createContactBtn).waitFor({ state: 'visible', timeout: ELEMENT_TIMEOUT_MS });
    return this.readScreenSnapshot();
  }

  async openCreateContactForm(): Promise<ScreenSnapshot> {
    const page = this.getPage();
    const current = await this.readScreenSnapshot();
    if (current.route === 'contact_create') {
      await this.showSpotlight(FIELD_SELECTORS.firstName, 'Contact Form Ready', false);
      return current;
    }

    const createBtn = page.locator(ESPO_SELECTORS.createContactBtn);
    if (!(await createBtn.isVisible().catch(() => false))) await this.openContactsList();

    await createBtn.waitFor({ state: 'visible', timeout: ELEMENT_TIMEOUT_MS });
    await this.showSpotlight(ESPO_SELECTORS.createContactBtn, 'New Contact Form', true);
    await createBtn.click();

    await page.locator(FIELD_SELECTORS.lastName).waitFor({ state: 'visible', timeout: ELEMENT_TIMEOUT_MS });
    await this.showSpotlight(FIELD_SELECTORS.firstName, 'Contact Name Fields', false);
    return this.readScreenSnapshot();
  }

  async highlightField(field: ContactFieldName, label?: string): Promise<ScreenSnapshot> {
    await this.showSpotlight(FIELD_CONTAINER_SELECTORS[field], label || field, false);
    return this.readScreenSnapshot();
  }

  async fillField(field: ContactFieldName, value: string): Promise<FillFieldOutcome> {
    const page = this.getPage();
    const selector = FIELD_SELECTORS[field];
    await this.showSpotlight(FIELD_CONTAINER_SELECTORS[field], `Setting ${field}`, true);

    if (field === 'salutation') {
      const normalized = normalizeSalutation(value);
      if (!normalized) {
        const snap = await this.readScreenSnapshot();
        return {
          ok: false,
          verifiedValue: snap.fields.salutation,
          error: `Unsupported salutation "${value}". Valid options: ${SALUTATION_OPTIONS.join(', ')}`,
          snapshot: snap,
        };
      }
      await page.locator(selector).click();
      const option = page.locator(ESPO_SELECTORS.salutationOption(normalized));
      if ((await option.count()) === 0) {
        await page.keyboard.press('Escape');
        const snap = await this.readScreenSnapshot();
        return {
          ok: false,
          verifiedValue: snap.fields.salutation,
          error: `Salutation option "${normalized}" is not offered by this EspoCRM instance.`,
          snapshot: snap,
        };
      }
      await option.first().click();
      const snap = await this.readScreenSnapshot();
      return { ok: snap.fields.salutation === normalized, verifiedValue: snap.fields.salutation, snapshot: snap };
    }

    if (field === 'account') {
      await this.clearField('account');
      const input = page.locator(selector).first();
      await input.click();
      await input.fill('');
      await input.pressSequentially(value, { delay: 25 });

      const suggestions = page.locator(ESPO_SELECTORS.autocompleteSuggestion);
      await suggestions
        .first()
        .waitFor({ state: 'visible', timeout: 2500 })
        .catch(() => {});
      const candidates = (await suggestions.allInnerTexts().catch(() => [] as string[]))
        .map((c) => c.trim())
        .filter(Boolean);

      if (candidates.length === 0) {
        await input.fill('');
        const snap = await this.readScreenSnapshot();
        return {
          ok: false,
          verifiedValue: snap.fields.account,
          ambiguous: true,
          candidates: [],
          error: `No existing Account matched "${value}".`,
          snapshot: snap,
        };
      }

      // Only auto-link on an exact name match, or a single unambiguous prefix match.
      const normQuery = value.trim().toLowerCase();
      const exactIdx = candidates.findIndex((c) => c.toLowerCase() === normQuery);
      const singlePrefixMatch =
        candidates.length === 1 && normQuery.length >= 3 && candidates[0].toLowerCase().startsWith(normQuery);

      if (exactIdx >= 0 || singlePrefixMatch) {
        await suggestions.nth(exactIdx >= 0 ? exactIdx : 0).click();
        await page
          .locator(ESPO_SELECTORS.accountTag)
          .first()
          .waitFor({ state: 'visible', timeout: 3000 })
          .catch(() => {});
        const snap = await this.readScreenSnapshot();
        return { ok: snap.fields.account.length > 0, verifiedValue: snap.fields.account, snapshot: snap };
      }

      await input.fill('');
      const snap = await this.readScreenSnapshot();
      return {
        ok: false,
        verifiedValue: snap.fields.account,
        ambiguous: true,
        candidates: candidates.slice(0, 5),
        error: `Several accounts matched "${value}".`,
        snapshot: snap,
      };
    }

    const locator = page.locator(selector).first();
    await locator.waitFor({ state: 'visible', timeout: 10_000 });
    await locator.click();
    await locator.fill('');
    await locator.pressSequentially(value, { delay: value.length > 40 ? 8 : 22 });
    await locator.evaluate((el) => {
      el.dispatchEvent(new Event('change', { bubbles: true }));
      (el as HTMLElement).blur();
    });

    // Verification by read-back: what matters is what the page holds, not what we typed.
    const verified = await locator.inputValue();
    const snap = await this.readScreenSnapshot();
    const matches = valuesMatch(field, value, verified);
    return {
      ok: matches,
      verifiedValue: verified,
      ...(matches ? {} : { error: `Field shows "${verified}" instead of "${value}"` }),
      snapshot: snap,
    };
  }

  async clearField(field: ContactFieldName): Promise<ScreenSnapshot> {
    const page = this.getPage();
    const selector = FIELD_SELECTORS[field];
    await this.showSpotlight(FIELD_CONTAINER_SELECTORS[field], `Clearing ${field}`, true);

    if (field === 'salutation') {
      await page.locator(selector).click();
      const emptyOpt = page.locator(ESPO_SELECTORS.salutationOption(''));
      if (await emptyOpt.count()) await emptyOpt.first().click();
      else await page.keyboard.press('Escape');
      return this.readScreenSnapshot();
    }

    if (field === 'account') {
      const removeBtns = page.locator(ESPO_SELECTORS.accountRemoveBtn);
      const count = await removeBtns.count();
      for (let i = 0; i < count; i++) await removeBtns.first().click();
      await page.locator(selector).first().fill('').catch(() => {});
      return this.readScreenSnapshot();
    }

    await page.locator(selector).first().fill('');
    return this.readScreenSnapshot();
  }

  /**
   * Clicks Save and determines the outcome from EspoCRM's own API response (POST /api/v1/Contact),
   * cross-checked with the UI. Possible outcomes:
   *  - saved      : 2xx with a record id (then the detail view is opened if the SPA did not navigate)
   *  - duplicate  : 409 / duplicate dialog — nothing was written
   *  - validation : client-side validation stopped the request — nothing was written
   *  - failed     : the server rejected the request
   *  - unknown    : no response observed in time — the record may or may not exist
   */
  async clickSaveAndVerify(opts: { confirmDuplicate?: boolean } = {}): Promise<SaveOutcome> {
    const page = this.getPage();
    const dupSave = page.locator(ESPO_SELECTORS.duplicateSaveBtn);

    // Whether THIS click actually dispatched a create request. Once it has, only the response (or
    // its absence -> "unknown") may decide the outcome; a validation marker no longer proves
    // that nothing was written.
    let postIssued = false;
    const onRequest = (req: { method(): string; url(): string }) => {
      if (req.method() === 'POST' && isContactCollectionUrl(req.url())) postIssued = true;
    };
    page.on('request', onRequest);
    try {
      return await this.clickSaveAndClassify(page, dupSave, Boolean(opts.confirmDuplicate), () => postIssued);
    } finally {
      page.off('request', onRequest);
    }
  }

  private async clickSaveAndClassify(
    page: Page,
    dupSave: ReturnType<Page['locator']>,
    confirmDuplicate: boolean,
    postIssued: () => boolean
  ): Promise<SaveOutcome> {
    const responsePromise = page
      .waitForResponse((r) => isContactApi(r, 'POST'), { timeout: SAVE_RESPONSE_TIMEOUT_MS })
      .catch(() => null);

    if (confirmDuplicate && (await dupSave.isVisible().catch(() => false))) {
      await this.showSpotlight(ESPO_SELECTORS.duplicateSaveBtn, 'Confirm Duplicate Save', true);
      await dupSave.click();
    } else {
      const saveBtn = page.locator(ESPO_SELECTORS.saveBtn);
      await saveBtn.waitFor({ state: 'visible', timeout: 10_000 });
      await this.showSpotlight(ESPO_SELECTORS.saveBtn, 'Saving Contact', true);
      await saveBtn.click();
    }

    // Client-side validation means no request is sent at all, so it must race the response.
    const validationPromise = page
      .locator(VALIDATION_SELECTOR)
      .first()
      .waitFor({ state: 'visible', timeout: SAVE_RESPONSE_TIMEOUT_MS })
      .then(() => 'validation' as const)
      .catch(() => null);

    type SaveSignal = { kind: 'response'; r: Response | null } | { kind: 'validation' };
    const viaResponse = responsePromise.then((r): SaveSignal => ({ kind: 'response', r }));
    const viaValidation = validationPromise.then(
      (v): SaveSignal | Promise<SaveSignal> => (v ? { kind: 'validation' } : viaResponse)
    );
    let first: SaveSignal = await Promise.race([viaResponse, viaValidation]);

    if (first.kind === 'validation') {
      // Give a request a moment to be dispatched; if one was, its response decides — a leftover
      // error marker must not mask a write that is actually in flight.
      await new Promise((r) => setTimeout(r, 400));
      if (postIssued()) first = { kind: 'response', r: await responsePromise };
    }

    if (first.kind === 'validation') {
      const snap = await this.readScreenSnapshot();
      return {
        ok: false,
        outcome: 'validation',
        error: snap.validationErrors.join('; ') || 'EspoCRM rejected the form (validation).',
        snapshot: snap,
      };
    }

    const response = first.r;
    if (!response) {
      // No API response observed. The SPA may still have navigated (e.g. response missed).
      const snap = await this.readScreenSnapshot();
      if (snap.route === 'contact_view' && snap.savedRecord?.id) {
        return {
          ok: true,
          outcome: 'saved',
          recordId: snap.savedRecord.id,
          savedName: snap.savedRecord.name,
          url: snap.url,
          snapshot: snap,
        };
      }
      if (snap.duplicateModalOpen) {
        return { ok: false, outcome: 'duplicate', duplicateWarning: true, error: 'Possible duplicate contact.', snapshot: snap };
      }
      return {
        ok: false,
        outcome: 'unknown',
        error: `No response from EspoCRM within ${SAVE_RESPONSE_TIMEOUT_MS / 1000}s.`,
        snapshot: snap,
      };
    }

    const status = response.status();
    if (status === 409) {
      // The 409 payload lists the existing records EspoCRM considers duplicates; remember them so a
      // later reconciliation never mistakes one of them for the record this save creates.
      const payload = await withTimeout(response.json(), BODY_READ_TIMEOUT_MS, 'duplicate body').catch(() => null);
      await dupSave.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
      const snap = await this.readScreenSnapshot();
      return {
        ok: false,
        outcome: 'duplicate',
        duplicateWarning: true,
        duplicateIds: collectRecordIds(payload),
        error: 'EspoCRM detected a possible duplicate contact.',
        snapshot: snap,
      };
    }

    if (status >= 500) {
      // A server error does not prove the insert was rolled back.
      const snap = await this.readScreenSnapshot();
      return { ok: false, outcome: 'unknown', error: `EspoCRM returned HTTP ${status}; the record may or may not exist.`, snapshot: snap };
    }

    if (status < 200 || status >= 300) {
      const reason = response.headers()['x-status-reason'] || response.statusText();
      const snap = await this.readScreenSnapshot();
      return {
        ok: false,
        outcome: 'failed',
        error: `EspoCRM rejected the save (HTTP ${status}${reason ? `: ${reason}` : ''}).`,
        snapshot: snap,
      };
    }

    let body: ContactApiRecord;
    try {
      body = (await withTimeout(response.json(), BODY_READ_TIMEOUT_MS, 'save response body')) as ContactApiRecord;
    } catch (err) {
      const snap = await this.readScreenSnapshot();
      return { ok: false, outcome: 'unknown', error: (err as Error).message, snapshot: snap };
    }
    if (!body?.id) {
      const snap = await this.readScreenSnapshot();
      return { ok: false, outcome: 'unknown', error: 'Save response had no record id.', snapshot: snap };
    }

    await page
      .waitForURL(new RegExp(`#Contact/view/${body.id}`), { timeout: VIEW_TRANSITION_TIMEOUT_MS })
      .catch(async () => {
        await this.navigateHash(page, `Contact/view/${body.id}`);
      });
    await page
      .locator(ESPO_SELECTORS.detailHeaderTitle)
      .waitFor({ state: 'visible', timeout: VIEW_TRANSITION_TIMEOUT_MS })
      .catch(() => {});
    const snap = await this.readScreenSnapshot();
    if (snap.route === 'contact_view') {
      await this.showSpotlight(ESPO_SELECTORS.detailHeaderTitle, 'Contact Saved', false);
    }
    return {
      ok: true,
      outcome: 'saved',
      recordId: body.id,
      savedName: body.name || snap.savedRecord?.name || '',
      url: snap.url,
      snapshot: snap,
    };
  }

  /**
   * Runs a Contacts list text search and returns EspoCRM's own JSON result. Throws on any failure
   * (no response, HTTP error, malformed body) — a failed search must never read as "no results".
   */
  private async searchContacts(page: Page, query: string): Promise<ContactApiRecord[]> {
    const input = page.locator(ESPO_SELECTORS.listSearchInput);
    await input.waitFor({ state: 'visible', timeout: ELEMENT_TIMEOUT_MS });
    // Await the response waiter together with the actions so its rejection is always handled.
    const [resp] = await Promise.all([
      page.waitForResponse((r) => isContactApi(r, 'GET') && r.url().includes('textFilter'), {
        timeout: SEARCH_RESPONSE_TIMEOUT_MS,
      }),
      (async () => {
        await input.fill(query);
        await page.locator(ESPO_SELECTORS.listSearchBtn).click();
      })(),
    ]);
    if (!resp.ok()) throw new Error(`Contact search returned HTTP ${resp.status()}`);
    const json = (await withTimeout(resp.json(), BODY_READ_TIMEOUT_MS, 'search body')) as { list?: unknown };
    if (!Array.isArray(json?.list)) throw new Error('Contact search returned an unexpected body');
    return json.list as ContactApiRecord[];
  }

  /**
   * Looks contacts up in a background tab of the same (logged-in) context, so the user's form on
   * the visible page is never disturbed. Exact name (and email, when given) match only.
   */
  async findContacts(fp: ContactFingerprint): Promise<FindContactsResult> {
    if (!this.context) return { status: 'lookup_failed', error: 'No browser context' };
    let page: Page | null = null;
    try {
      page = await this.context.newPage();
      await page.goto(`${envConfig.ESPO_URL.replace(/#.*$/, '')}#Contact`, {
        waitUntil: 'domcontentloaded',
        timeout: NAV_TIMEOUT_MS,
      });
      await this.loginOn(page);
      const query = fp.email || `${fp.firstName} ${fp.lastName}`.trim();
      const list = await this.searchContacts(page, query);
      const matches = list
        .filter(
          (rec) =>
            Boolean(rec.id) &&
            sameContactName(rec.name, fp.firstName, fp.lastName) &&
            (!fp.email || (rec.emailAddress || '').toLowerCase() === fp.email)
        )
        .map((rec) => ({ id: rec.id!, name: rec.name || '', email: rec.emailAddress || undefined }));
      return matches.length ? { status: 'found', matches } : { status: 'not_found' };
    } catch (err) {
      this.log.warn('findContacts failed', { error: (err as Error).message });
      return { status: 'lookup_failed', error: (err as Error).message.split('\n')[0] };
    } finally {
      await page?.close().catch(() => {});
    }
  }

  async openSavedContact(opts: { recordId?: string; name?: string }): Promise<OpenRecordOutcome> {
    const page = this.getPage();

    if (opts.recordId) {
      await this.navigateHash(page, `Contact/view/${opts.recordId}`);
      await this.dismissDiscardPromptIfOpen(page);
      await page
        .locator(ESPO_SELECTORS.detailHeaderTitle)
        .waitFor({ state: 'visible', timeout: 10_000 })
        .catch(() => {});
      const snap = await this.readScreenSnapshot();
      // The hash alone proves nothing: the requested record's header must actually be rendered.
      const loaded = snap.route === 'contact_view' && snap.savedRecord?.id === opts.recordId && Boolean(snap.savedRecord?.name);
      return {
        ok: loaded,
        recordId: loaded ? opts.recordId : undefined,
        ...(loaded ? {} : { error: 'The record view did not load' }),
        snapshot: snap,
      };
    }

    await this.openContactsList();
    if (opts.name) {
      const list = await this.searchContacts(page, opts.name).catch(() => []);
      const wanted = opts.name.toLowerCase();
      const match = list.find((r) => (r.name || '').toLowerCase().includes(wanted)) ?? list[0];
      if (match?.id) return this.openSavedContact({ recordId: match.id });
    }

    const snap = await this.readScreenSnapshot();
    return { ok: false, error: `No contact named "${opts.name}" was found`, snapshot: snap };
  }

  /** True when the open record view shows EspoCRM's "Restore" action, i.e. it is soft-deleted. */
  private async isOpenRecordDeleted(page: Page): Promise<boolean> {
    return (await page.locator(ESPO_SELECTORS.detailRestoreAction).count()) > 0;
  }

  /** Test/cleanup helper: deletes a contact through the UI. Idempotent; verifies the result. */
  async deleteContactById(recordId: string): Promise<boolean> {
    try {
      const page = this.getPage();
      await this.navigateHash(page, `Contact/view/${recordId}`);
      await page.locator(ESPO_SELECTORS.detailHeaderTitle).waitFor({ state: 'visible', timeout: 10_000 });
      if (await this.isOpenRecordDeleted(page)) return true;

      const toggle = page.locator(`${ESPO_SELECTORS.detailDropdownToggle}:visible`).first();
      await toggle.click();
      const delAction = page.locator(`${ESPO_SELECTORS.detailDeleteAction}:visible`).first();
      await delAction.waitFor({ state: 'visible', timeout: 5000 });
      await delAction.click();
      const confirmBtn = page.locator(ESPO_SELECTORS.deleteConfirmBtn).first();
      await confirmBtn.waitFor({ state: 'visible', timeout: 5000 });
      await confirmBtn.click();
      await page.waitForURL(/#Contact($|\?)/, { timeout: 10_000 });
      return true;
    } catch (err) {
      this.log.warn('deleteContactById failed', { recordId, error: (err as Error).message.slice(0, 200) });
      return false;
    }
  }

  async resetWorkflow(): Promise<ScreenSnapshot> {
    const page = this.getPage();
    const cancelBtn = page.locator(ESPO_SELECTORS.cancelBtn);
    if (await cancelBtn.isVisible().catch(() => false)) {
      await cancelBtn.click();
      await this.dismissDiscardPromptIfOpen(page);
    }
    return this.openContactsList();
  }

  async observePage(): Promise<PageObservationResult> {
    return observePage(this.getPage());
  }

  async clickElement(el: Pick<AxElement, 'role' | 'name' | 'href'>): Promise<GenericActionOutcome> {
    const page = this.getPage();
    const target = el.href ? `a[href="${el.href.replace(/"/g, '\\"')}"]` : null;
    if (target) await this.showSpotlight(target, el.name, true);
    const outcome = await clickElement(page, el);
    await this.dismissDiscardPromptIfOpen(page);
    return outcome;
  }

  async typeInto(el: Pick<AxElement, 'role' | 'name'>, text: string, submit: boolean): Promise<GenericActionOutcome> {
    return typeIntoElement(this.getPage(), el, text, submit);
  }

  getMainPage(): Page | null {
    return this.page && !this.page.isClosed() ? this.page : null;
  }

  async close(): Promise<void> {
    await this.context?.close().catch(() => {});
    this.page = null;
    this.context = null;
  }
}
