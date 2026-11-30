import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { envConfig } from '../src/common/config.js';

function resolveChromiumExecutable(): string | undefined {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return undefined;
  const msPlaywright = path.join(localAppData, 'ms-playwright');
  if (!fs.existsSync(msPlaywright)) return undefined;

  const dirs = fs
    .readdirSync(msPlaywright)
    .filter((d) => d.startsWith('chromium-'))
    .sort();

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

async function main() {
  const executablePath = resolveChromiumExecutable();
  console.log('Using Chromium executable:', executablePath || '(Playwright default)');

  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--ignore-certificate-errors'],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    ignoreHTTPSErrors: true,
  });
  const page = await context.newPage();

  try {
    console.log(`Navigating to ${envConfig.ESPO_URL}...`);
    await page.goto(envConfig.ESPO_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // Check login form
    const loginBtn = page.locator('button#btn-login[type="submit"]');
    await loginBtn.waitFor({ state: 'visible', timeout: 15000 });
    console.log('Login form visible. Clicking Login...');
    await loginBtn.click();

    await page.locator('li[data-name="Contact"] > a.nav-link[href="#Contact"]').waitFor({
      state: 'visible',
      timeout: 20000,
    });
    console.log('Logged in! URL:', page.url());

    // Navigate to Contacts -> Create Contact
    await page.locator('li[data-name="Contact"] > a.nav-link[href="#Contact"]').click();
    const createBtn = page.locator('a[data-name="create"][data-action="create"][href="#Contact/create"]');
    await createBtn.waitFor({ state: 'visible', timeout: 15000 });
    await createBtn.click();

    const firstName = page.locator('input[data-name="firstName"]');
    const lastName = page.locator('input[data-name="lastName"]');
    const emailInput = page.locator('.cell[data-name="emailAddress"] input[type="email"].form-control.email-address').first();
    const phoneInput = page.locator('.cell[data-name="phoneNumber"] input.form-control.phone-number').first();

    await firstName.waitFor({ state: 'visible', timeout: 15000 });
    await firstName.fill('CedricProbe');
    await lastName.fill('Verification');
    await emailInput.fill('cedric.probe@example.com');
    await phoneInput.fill('+1-555-0101');

    console.log('Readback check:', {
      firstName: await firstName.inputValue(),
      lastName: await lastName.inputValue(),
      email: await emailInput.inputValue(),
      phone: await phoneInput.inputValue(),
    });

    // Save
    const saveBtn = page.locator('button[data-action="save"][data-name="save"]');
    await saveBtn.click();

    // Handle optional duplicate modal if triggered
    const dupSave = page.locator('.modal-dialog button[data-name="save"]');
    const navigated = await Promise.race([
      page.waitForURL(/#Contact\/view\/[a-zA-Z0-9]+/, { timeout: 10000 }).then(() => 'view'),
      dupSave.waitFor({ state: 'visible', timeout: 5000 }).then(() => 'dup'),
    ]).catch(() => 'timeout');

    if (navigated === 'dup') {
      console.log('Duplicate modal appeared, confirming save...');
      await dupSave.click();
      await page.waitForURL(/#Contact\/view\/[a-zA-Z0-9]+/, { timeout: 10000 });
    }

    const viewUrl = page.url();
    const headerTitle = await page
      .locator('.page-header h3.header-title .header-breadcrumbs .breadcrumb-item .title')
      .innerText();
    console.log('Saved Contact Detail View:', { viewUrl, headerTitle: headerTitle.trim() });

    // Cleanup: delete probe record
    const dropdownToggle = page.locator('.detail-button-container .dropdown-toggle').first();
    await dropdownToggle.click();
    const deleteAction = page.locator('a[data-action="delete"]').first();
    await deleteAction.waitFor({ state: 'visible', timeout: 5000 });
    await deleteAction.click();
    const modal = page.locator('.modal-dialog');
    await modal.waitFor({ state: 'visible', timeout: 5000 });
    console.log('Delete modal buttons:', await modal.locator('.modal-footer button').allInnerTexts());
    const confirmDelete = modal.locator('button.btn-danger, button[data-name="confirm"], button[data-name="delete"]').first();
    await confirmDelete.click();
    await page.waitForURL(/#Contact($|\?)/, { timeout: 10000 }).catch(() => {});
    console.log('Probe record deleted cleanly. Final URL:', page.url());
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('EspoCRM probe failed:', err);
  process.exit(1);
});
