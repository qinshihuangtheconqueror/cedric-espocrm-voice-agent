import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { envConfig } from '../common/config.js';
import { createLogger } from '../common/logger.js';
import {
  createEmptyFields,
  type ContactFieldName,
  type EspoRoute,
  type ScreenSnapshot,
} from '../core/state.js';
import type {
  FillFieldOutcome,
  IBrowserDriver,
  OpenRecordOutcome,
  SaveOutcome,
} from '../core/tools.js';
import { OVERLAY_INIT_SCRIPT } from './overlay.js';
import { ESPO_SELECTORS, FIELD_CONTAINER_SELECTORS, FIELD_SELECTORS } from './selectors.js';

const logger = createLogger('EspoBrowserDriver');

function resolveChromiumExecutable(): string | undefined {
  const defaultPath = chromium.executablePath();
  if (defaultPath && fs.existsSync(defaultPath)) {
    return defaultPath;
  }

  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return undefined;
  const msPlaywright = path.join(localAppData, 'ms-playwright');
  if (!fs.existsSync(msPlaywright)) return undefined;

  const dirs = fs
    .readdirSync(msPlaywright)
    .filter((d) => d.startsWith('chromium-'))
    .sort(); // Prefer chromium-1217 first (verified fast on Windows/EspoCRM)

  for (const dir of dirs) {
    const candidates = [
      path.join(msPlaywright, dir, 'chrome-win64', 'chrome.exe'),
      path.join(msPlaywright, dir, 'chrome-win', 'chrome.exe'),
    ];
    for (const exe of candidates) {
      if (fs.existsSync(exe)) return exe;
    }
  }
  return undefined;
}

function classifyRoute(url: string, hasLoginBtn: boolean): EspoRoute {
  if (hasLoginBtn) return 'login';
  const hashIdx = url.indexOf('#');
  const hash = hashIdx >= 0 ? url.slice(hashIdx + 1) : '';
  if (!hash) return 'dashboard';
  if (hash.startsWith('Contact/create')) return 'contact_create';
  if (/^Contact\/view\/[a-zA-Z0-9]+/.test(hash)) return 'contact_view';
  if (hash === 'Contact' || hash.startsWith('Contact?')) return 'contact_list';
  if (hash.startsWith('Opportunity/create')) return 'opportunity_create';
  if (hash === 'Opportunity' || hash.startsWith('Opportunity?')) return 'opportunity_list';
  return 'other';
}

function normalizeSalutation(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/\.$/, '');
  if (cleaned === 'mr' || cleaned === 'mister') return 'Mr.';
  if (cleaned === 'ms' || cleaned === 'miss') return 'Ms.';
  if (cleaned === 'mrs') return 'Mrs.';
  if (cleaned === 'dr' || cleaned === 'doctor') return 'Dr.';
  return raw.trim();
}

function valuesMatch(field: ContactFieldName, expected: string, actual: string): boolean {
  const exp = expected.trim();
  const act = actual.trim();
  if (exp === act) return true;
  if (field === 'email') return exp.toLowerCase() === act.toLowerCase();
  if (field === 'phone') {
    const expDigits = exp.replace(/\D/g, '');
    const actDigits = act.replace(/\D/g, '');
    return expDigits.length > 0 && expDigits === actDigits;
  }
  return false;
}

export class EspoBrowserDriver implements IBrowserDriver {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;

  async launch(): Promise<Page> {
    if (this.page) return this.page;
    const executablePath = resolveChromiumExecutable();
    logger.info('Launching Playwright Chromium', {
      headless: envConfig.HEADLESS,
      executablePath: executablePath || 'default',
    });

    this.browser = await chromium.launch({
      headless: envConfig.HEADLESS,
      ...(executablePath ? { executablePath } : {}),
      args: ['--ignore-certificate-errors', '--no-sandbox'],
    });

    this.context = await this.browser.newContext({
      viewport: { width: 1280, height: 720 },
      ignoreHTTPSErrors: true,
    });

    await this.context.addInitScript(OVERLAY_INIT_SCRIPT);
    this.page = await this.context.newPage();

    try {
      await this.page.goto(envConfig.ESPO_URL, {
        waitUntil: 'domcontentloaded',
        timeout: 40000,
      });
    } catch {
      logger.warn('Initial EspoCRM navigation timed out; retrying once');
      await this.page.goto(envConfig.ESPO_URL, {
        waitUntil: 'domcontentloaded',
        timeout: 40000,
      });
    }

    await this.ensureLoggedIn();
    return this.page;
  }

  getPage(): Page {
    if (!this.page) {
      throw new Error('Browser not launched yet');
    }
    return this.page;
  }

  private async ensureOverlayInstalled(): Promise<void> {
    const page = this.getPage();
    await page
      .evaluate((script) => {
        if (!(window as any).__cedricOverlayInstalled) {
          // eslint-disable-next-line no-eval
          eval(script);
        }
      }, OVERLAY_INIT_SCRIPT)
      .catch(() => {});
  }

  private async showSpotlight(selector: string, label: string, ripple = false): Promise<void> {
    const page = this.getPage();
    await this.ensureOverlayInstalled();
    await page
      .evaluate(
        ({ sel, lbl, rip }) => {
          (window as any).__cedricOverlay?.highlight(sel, lbl, rip);
        },
        { sel: selector, lbl: label, rip: ripple }
      )
      .catch(() => {});
    await page.waitForTimeout(200);
  }

  private async dismissDiscardPromptIfOpen(): Promise<void> {
    const page = this.getPage();
    const confirmBtn = page.locator(
      '.modal-dialog button[data-name="confirm"], .modal-dialog button.btn-danger'
    );
    if (await confirmBtn.first().isVisible({ timeout: 500 }).catch(() => false)) {
      await confirmBtn.first().click().catch(() => {});
      await page.waitForTimeout(200);
    }
  }

  private async navigateHash(hash: string): Promise<void> {
    const page = this.getPage();
    await page.evaluate((h) => {
      window.location.hash = h;
    }, hash);
  }

  async ensureLoggedIn(): Promise<void> {
    const page = this.getPage();
    const loginLoc = page.locator(ESPO_SELECTORS.loginButton);
    const navContactsLoc = page.locator(ESPO_SELECTORS.navContacts);

    // EspoCRM renders its login form via Backbone/RequireJS after domcontentloaded
    await loginLoc.or(navContactsLoc).first().waitFor({ state: 'visible', timeout: 25000 });

    if (await loginLoc.isVisible().catch(() => false)) {
      logger.info('EspoCRM login screen detected; clicking Login button');
      await this.showSpotlight(ESPO_SELECTORS.loginButton, 'Logging into EspoCRM', true);
      await loginLoc.click();
    }

    await navContactsLoc.waitFor({ state: 'visible', timeout: 25000 });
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

      if (route === 'contact_create') {
        const extracted = await page.evaluate(() => {
          const val = (sel: string) => {
            const el = document.querySelector(sel) as HTMLInputElement | HTMLTextAreaElement | null;
            return el ? el.value || '' : '';
          };
          const salEl = document.querySelector('.cell[data-name="name"] .selectize-input .item');
          const accountTags = Array.from(
            document.querySelectorAll('.cell[data-name="accounts"] .link-multiple-item')
          ).map((el) => (el.textContent || '').replace(/×/g, '').trim());
          const accountInputVal = val(
            '.cell[data-name="accounts"] input.main-element.form-control[placeholder="Select"]'
          );

          const errors = Array.from(
            document.querySelectorAll('.has-error .help-block, .popover-content, .alert-danger')
          )
            .map((e) => (e.textContent || '').trim())
            .filter(Boolean);

          return {
            salutation: salEl ? (salEl.textContent || '').trim() : '',
            firstName: val('input[data-name="firstName"]'),
            lastName: val('input[data-name="lastName"]'),
            email: val('.cell[data-name="emailAddress"] input[type="email"].form-control.email-address'),
            phone: val('.cell[data-name="phoneNumber"] input.form-control.phone-number'),
            account: accountTags.length > 0 ? accountTags.join(', ') : accountInputVal,
            description: val('textarea[data-name="description"]'),
            addressStreet: val('textarea[data-name="addressStreet"]'),
            addressCity: val('input[data-name="addressCity"]'),
            addressCountry: val('input[data-name="addressCountry"]'),
            errors,
          };
        });

        fields.salutation = extracted.salutation;
        fields.firstName = extracted.firstName;
        fields.lastName = extracted.lastName;
        fields.email = extracted.email;
        fields.phone = extracted.phone;
        fields.account = extracted.account;
        fields.description = extracted.description;
        fields.addressStreet = extracted.addressStreet;
        fields.addressCity = extracted.addressCity;
        fields.addressCountry = extracted.addressCountry;
        validationErrors.push(...extracted.errors);

        if (!fields.lastName.trim()) {
          requiredMissing.push('lastName');
        }
      } else if (route === 'contact_view') {
        const match = /#Contact\/view\/([a-zA-Z0-9]+)/.exec(url);
        const recordId = match ? match[1] : '';
        const detail = await page.evaluate(() => {
          const text = (sel: string) =>
            (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim();
          return {
            name: text('.page-header h3.header-title .header-breadcrumbs .breadcrumb-item .title'),
            email: text('.cell[data-name="emailAddress"] .field'),
            phone: text('.cell[data-name="phoneNumber"] .field'),
            account: text('.cell[data-name="accounts"] .field'),
          };
        });
        savedRecord = {
          id: recordId,
          name: detail.name,
          email: detail.email || undefined,
          phone: detail.phone || undefined,
          account: detail.account || undefined,
          url,
        };
      }
    } catch (err) {
      logger.warn('Snapshot partial read error', { error: (err as Error).message });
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
    await this.ensureLoggedIn();
    const page = this.getPage();

    const navLink = page.locator(ESPO_SELECTORS.navContacts);
    const isNavVisible = await navLink.isVisible().catch(() => false);
    if (!isNavVisible) {
      const toggle = page.locator(ESPO_SELECTORS.navToggle);
      if (await toggle.isVisible().catch(() => false)) {
        await toggle.click();
      }
    }

    if (await navLink.isVisible().catch(() => false)) {
      await this.showSpotlight(ESPO_SELECTORS.navContacts, 'Open Contacts', true);
      await navLink.click();
    } else {
      await this.navigateHash('Contact');
    }

    await this.dismissDiscardPromptIfOpen();
    await page
      .locator(ESPO_SELECTORS.createContactBtn)
      .waitFor({ state: 'visible', timeout: 15000 });
    return this.readScreenSnapshot();
  }

  async openCreateContactForm(): Promise<ScreenSnapshot> {
    await this.ensureLoggedIn();
    const page = this.getPage();
    const current = await this.readScreenSnapshot();
    if (current.route === 'contact_create') {
      await this.showSpotlight(FIELD_SELECTORS.firstName, 'Contact Form Ready', false);
      return current;
    }

    const createBtn = page.locator(ESPO_SELECTORS.createContactBtn);
    if (!(await createBtn.isVisible().catch(() => false))) {
      await this.openContactsList();
    }

    await createBtn.waitFor({ state: 'visible', timeout: 15000 });
    await this.showSpotlight(ESPO_SELECTORS.createContactBtn, 'New Contact Form', true);
    await createBtn.click();

    await page.locator(FIELD_SELECTORS.lastName).waitFor({ state: 'visible', timeout: 15000 });
    await this.showSpotlight(FIELD_SELECTORS.firstName, 'Contact Name Fields', false);
    return this.readScreenSnapshot();
  }

  async highlightField(field: ContactFieldName, label?: string): Promise<ScreenSnapshot> {
    const selector = FIELD_CONTAINER_SELECTORS[field] || FIELD_SELECTORS[field];
    await this.showSpotlight(selector, label || field, false);
    return this.readScreenSnapshot();
  }

  async fillField(field: ContactFieldName, value: string): Promise<FillFieldOutcome> {
    const page = this.getPage();
    const selector = FIELD_SELECTORS[field];
    const containerSelector = FIELD_CONTAINER_SELECTORS[field];

    await this.showSpotlight(containerSelector, `Setting ${field}`, true);

    if (field === 'salutation') {
      const normalized = normalizeSalutation(value);
      const ctrl = page.locator(selector);
      await ctrl.click();
      const option = page.locator(
        `.cell[data-name="name"] .selectize-dropdown-content .option[data-value="${normalized}"]`
      );
      if ((await option.count()) === 0) {
        await page.keyboard.press('Escape');
        const snap = await this.readScreenSnapshot();
        return {
          ok: false,
          verifiedValue: snap.fields.salutation,
          error: `Unsupported salutation "${value}". Valid options: Mr., Ms., Mrs., Dr.`,
          snapshot: snap,
        };
      }
      await option.first().click();
      const snap = await this.readScreenSnapshot();
      return {
        ok: snap.fields.salutation === normalized,
        verifiedValue: snap.fields.salutation,
        snapshot: snap,
      };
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

      const rawCandidates = await suggestions.allInnerTexts().catch(() => [] as string[]);
      const candidates = rawCandidates.map((c) => c.trim()).filter(Boolean);

      if (candidates.length === 0) {
        await input.fill('');
        const snap = await this.readScreenSnapshot();
        return {
          ok: false,
          verifiedValue: snap.fields.account,
          ambiguous: true,
          candidates: [],
          error: `No existing Account matched "${value}" in EspoCRM.`,
          snapshot: snap,
        };
      }

      const normQuery = value.trim().toLowerCase();
      const exactIdx = candidates.findIndex((c) => c.toLowerCase() === normQuery);
      const singlePrefixMatch =
        candidates.length === 1 &&
        normQuery.length >= 3 &&
        candidates[0].toLowerCase().startsWith(normQuery);

      if (exactIdx >= 0 || singlePrefixMatch) {
        const chosenIdx = exactIdx >= 0 ? exactIdx : 0;
        await suggestions.nth(chosenIdx).click();
        await page.waitForTimeout(200);
        const snap = await this.readScreenSnapshot();
        return {
          ok: snap.fields.account.length > 0,
          verifiedValue: snap.fields.account,
          snapshot: snap,
        };
      }

      await input.fill('');
      const snap = await this.readScreenSnapshot();
      return {
        ok: false,
        verifiedValue: snap.fields.account,
        ambiguous: true,
        candidates: candidates.slice(0, 5),
        error: `Found matching accounts: ${candidates.slice(0, 5).join(', ')}`,
        snapshot: snap,
      };
    }

    // Standard text / email / phone / textarea inputs
    const locator = page.locator(selector).first();
    await locator.waitFor({ state: 'visible', timeout: 10000 });
    await locator.click();
    await locator.fill('');
    const delay = value.length > 40 ? 8 : 22;
    await locator.pressSequentially(value, { delay });
    await locator.evaluate((el) => {
      el.dispatchEvent(new Event('change', { bubbles: true }));
      (el as HTMLElement).blur();
    });

    const verified = await locator.inputValue();
    const snap = await this.readScreenSnapshot();
    const matches = valuesMatch(field, value, verified);

    return {
      ok: matches,
      verifiedValue: verified,
      ...(matches ? {} : { error: `DOM readback "${verified}" differed from "${value}"` }),
      snapshot: snap,
    };
  }

  async clearField(field: ContactFieldName): Promise<ScreenSnapshot> {
    const page = this.getPage();
    const selector = FIELD_SELECTORS[field];
    await this.showSpotlight(FIELD_CONTAINER_SELECTORS[field], `Clearing ${field}`, true);

    if (field === 'salutation') {
      await page.locator(selector).click();
      const emptyOpt = page.locator(
        `.cell[data-name="name"] .selectize-dropdown-content .option[data-value=""]`
      );
      if (await emptyOpt.count()) await emptyOpt.first().click();
      return this.readScreenSnapshot();
    }

    if (field === 'account') {
      const removeBtns = page.locator('.cell[data-name="accounts"] .link-multiple-item a.remove');
      const count = await removeBtns.count();
      for (let i = 0; i < count; i++) {
        await removeBtns.first().click();
      }
      await page.locator(selector).first().fill('').catch(() => {});
      return this.readScreenSnapshot();
    }

    await page.locator(selector).first().fill('');
    return this.readScreenSnapshot();
  }

  async clickSaveAndVerify(opts: { confirmDuplicate?: boolean } = {}): Promise<SaveOutcome> {
    const page = this.getPage();

    // If duplicate modal is ALREADY open and user explicitly approved duplicate save:
    const dupSave = page.locator(ESPO_SELECTORS.duplicateSaveBtn);
    if (opts.confirmDuplicate && (await dupSave.isVisible().catch(() => false))) {
      await this.showSpotlight(ESPO_SELECTORS.duplicateSaveBtn, 'Confirm Duplicate Save', true);
      await dupSave.click();
    } else {
      const saveBtn = page.locator(ESPO_SELECTORS.saveBtn);
      await saveBtn.waitFor({ state: 'visible', timeout: 10000 });
      await this.showSpotlight(ESPO_SELECTORS.saveBtn, 'Saving Contact', true);
      await saveBtn.click();
    }

    // Safe non-rejecting race between navigation, duplicate warning modal, and validation errors
    const raceResult = await Promise.race([
      page
        .waitForURL(/#Contact\/view\/[a-zA-Z0-9]+/, { timeout: 10000 })
        .then(() => 'view' as const)
        .catch(() => 'timeout' as const),
      dupSave
        .waitFor({ state: 'visible', timeout: 9500 })
        .then(() => 'dup' as const)
        .catch(() => 'timeout' as const),
      page
        .locator('.has-error .help-block, .popover-content, .alert-danger')
        .first()
        .waitFor({ state: 'visible', timeout: 9500 })
        .then(() => 'validation' as const)
        .catch(() => 'timeout' as const),
    ]);

    if (raceResult === 'dup') {
      if (opts.confirmDuplicate) {
        logger.info('Duplicate warning modal confirmed by user; clicking Save');
        await this.showSpotlight(ESPO_SELECTORS.duplicateSaveBtn, 'Confirm Duplicate Save', true);
        await dupSave.click();
        await page.waitForURL(/#Contact\/view\/[a-zA-Z0-9]+/, { timeout: 10000 }).catch(() => {});
      } else {
        const snap = await this.readScreenSnapshot();
        return {
          ok: false,
          duplicateWarning: true,
          error: 'EspoCRM detected a possible duplicate contact.',
          snapshot: snap,
        };
      }
    }

    if (raceResult === 'validation') {
      const snap = await this.readScreenSnapshot();
      return {
        ok: false,
        error: snap.validationErrors.join('; ') || 'Form validation failed on screen.',
        snapshot: snap,
      };
    }

    await page
      .locator(ESPO_SELECTORS.detailHeaderTitle)
      .waitFor({ state: 'visible', timeout: 8000 })
      .catch(() => {});

    const snap = await this.readScreenSnapshot();
    if (snap.route === 'contact_view' && snap.savedRecord?.id) {
      await this.showSpotlight(ESPO_SELECTORS.detailHeaderTitle, 'Contact Saved!', false);
      return {
        ok: true,
        recordId: snap.savedRecord.id,
        savedName: snap.savedRecord.name,
        url: snap.url,
        snapshot: snap,
      };
    }

    return {
      ok: false,
      error:
        snap.validationErrors.join('; ') ||
        `Page remained on route ${snap.route} instead of transitioning to #Contact/view/<id>`,
      snapshot: snap,
    };
  }

  async openSavedContact(opts: { recordId?: string; name?: string }): Promise<OpenRecordOutcome> {
    const page = this.getPage();

    if (opts.recordId) {
      await this.navigateHash(`Contact/view/${opts.recordId}`);
      await page
        .locator(ESPO_SELECTORS.detailHeaderTitle)
        .waitFor({ state: 'visible', timeout: 10000 })
        .catch(() => {});
      const snap = await this.readScreenSnapshot();
      return {
        ok: snap.route === 'contact_view',
        recordId: snap.savedRecord?.id,
        snapshot: snap,
      };
    }

    await this.openContactsList();
    if (opts.name) {
      const filterInput = page.locator(ESPO_SELECTORS.listSearchInput);
      if (await filterInput.isVisible().catch(() => false)) {
        await filterInput.fill(opts.name);
        await page.locator(ESPO_SELECTORS.listSearchBtn).click();
        await page.waitForTimeout(800);
      }
      const matchLink = page.locator(ESPO_SELECTORS.listFirstLink, { hasText: opts.name }).first();
      if ((await matchLink.count()) > 0) {
        await matchLink.click();
        await page
          .locator(ESPO_SELECTORS.detailHeaderTitle)
          .waitFor({ state: 'visible', timeout: 10000 })
          .catch(() => {});
      }
    }

    const snap = await this.readScreenSnapshot();
    return {
      ok: snap.route === 'contact_view',
      recordId: snap.savedRecord?.id,
      ...(snap.route !== 'contact_view' ? { error: 'Contact record not found on screen' } : {}),
      snapshot: snap,
    };
  }

  async deleteContactById(recordId: string): Promise<boolean> {
    try {
      const page = this.getPage();
      await this.navigateHash(`Contact/view/${recordId}`);
      const toggle = page.locator(ESPO_SELECTORS.detailDropdownToggle).first();
      await toggle.waitFor({ state: 'visible', timeout: 8000 });
      await toggle.click();
      const delAction = page.locator(ESPO_SELECTORS.detailDeleteAction).first();
      await delAction.waitFor({ state: 'visible', timeout: 5000 });
      await delAction.click();
      const confirmBtn = page.locator(ESPO_SELECTORS.deleteConfirmBtn).first();
      await confirmBtn.waitFor({ state: 'visible', timeout: 5000 });
      await confirmBtn.click();
      await page.waitForURL(/#Contact($|\?)/, { timeout: 10000 }).catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  async resetWorkflow(): Promise<ScreenSnapshot> {
    const page = this.getPage();
    const cancelBtn = page.locator(ESPO_SELECTORS.cancelBtn);
    if (await cancelBtn.isVisible().catch(() => false)) {
      await cancelBtn.click();
      await this.dismissDiscardPromptIfOpen();
      await page.waitForTimeout(300);
    }
    return this.openContactsList();
  }

  async close(): Promise<void> {
    try {
      await this.context?.close();
      await this.browser?.close();
    } catch {
      // Ignore cleanup errors
    }
    this.page = null;
    this.context = null;
    this.browser = null;
  }
}
