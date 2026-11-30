import type { Locator, Page } from 'playwright';
import { parseAriaSnapshot, type AxElement } from '../core/explorePolicy.js';

/**
 * Generic, accessibility-tree based observation and actions, used by the observe_page /
 * click_element / type_into tools. The page is described by roles and accessible names (what a
 * screen reader would announce), not by CSS, and every action is verified after it runs.
 */

export interface PageObservation {
  url: string;
  title: string;
  headings: string[];
  elements: AxElement[];
}

export async function observePage(page: Page, limit = 80): Promise<PageObservation> {
  const snapshot = await page.locator('body').ariaSnapshot({ timeout: 8000 });
  const { headings, elements } = parseAriaSnapshot(snapshot, limit);
  return { url: page.url(), title: await page.title().catch(() => ''), headings, elements };
}

/** Finds the visible element for an observed entry: by role + exact name, else by link target. */
export async function resolveElement(page: Page, el: Pick<AxElement, 'role' | 'name' | 'href'>): Promise<Locator | null> {
  const role = el.role as Parameters<Page['getByRole']>[0];
  const byName = page.getByRole(role, { name: el.name, exact: true }).filter({ visible: true });
  if ((await byName.count()) > 0) return byName.first();
  if (el.href) {
    const byHref = page.locator(`a[href="${el.href.replace(/"/g, '\\"')}"]`).filter({ visible: true });
    if ((await byHref.count()) > 0) return byHref.first();
  }
  return null;
}

async function settle(page: Page): Promise<void> {
  // EspoCRM is a single-page app: wait for its XHRs to finish rather than for a page load.
  await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
}

export interface ActionOutcome {
  ok: boolean;
  error?: string;
  urlBefore: string;
  urlAfter: string;
  /** Whether anything observable changed (URL or headings); a click that changed nothing is suspicious. */
  changed: boolean;
  headingsAfter: string[];
}

async function headingsOf(page: Page): Promise<string[]> {
  return page
    .locator('h1, h2, h3, .page-header .header-title')
    .allInnerTexts()
    .then((t) => t.map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 5))
    .catch(() => []);
}

export async function clickElement(page: Page, el: Pick<AxElement, 'role' | 'name' | 'href'>): Promise<ActionOutcome> {
  const urlBefore = page.url();
  const headingsBefore = await headingsOf(page);
  const target = await resolveElement(page, el);
  if (!target) {
    return { ok: false, error: `No visible ${el.role} named "${el.name}" on the page.`, urlBefore, urlAfter: urlBefore, changed: false, headingsAfter: headingsBefore };
  }
  try {
    await target.click({ timeout: 6000 });
  } catch (err) {
    return { ok: false, error: (err as Error).message.split('\n')[0], urlBefore, urlAfter: page.url(), changed: false, headingsAfter: headingsBefore };
  }
  await settle(page);
  const headingsAfter = await headingsOf(page);
  const urlAfter = page.url();
  return {
    ok: true,
    urlBefore,
    urlAfter,
    changed: urlAfter !== urlBefore || headingsAfter.join('|') !== headingsBefore.join('|'),
    headingsAfter,
  };
}

export async function typeIntoElement(
  page: Page,
  el: Pick<AxElement, 'role' | 'name'>,
  text: string,
  pressEnter: boolean
): Promise<ActionOutcome & { valueAfter?: string }> {
  const urlBefore = page.url();
  const target = await resolveElement(page, el);
  if (!target) {
    return { ok: false, error: `No visible ${el.role} named "${el.name}" on the page.`, urlBefore, urlAfter: urlBefore, changed: false, headingsAfter: [] };
  }
  try {
    await target.fill(text, { timeout: 6000 });
    const valueAfter = await target.inputValue().catch(() => '');
    if (valueAfter !== text) {
      return { ok: false, error: `Field shows "${valueAfter}" instead of "${text}".`, urlBefore, urlAfter: page.url(), changed: false, headingsAfter: [], valueAfter };
    }
    if (pressEnter) await target.press('Enter');
    await settle(page);
    const urlAfter = page.url();
    return { ok: true, urlBefore, urlAfter, changed: urlAfter !== urlBefore, headingsAfter: await headingsOf(page), valueAfter };
  } catch (err) {
    return { ok: false, error: (err as Error).message.split('\n')[0], urlBefore, urlAfter: page.url(), changed: false, headingsAfter: [] };
  }
}
