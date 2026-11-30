import type { EspoRoute } from './state.js';

/**
 * Policy for the generic, accessibility-tree browser tools (observe_page / click_element / type_into).
 *
 * The generic tools let the agent explore EspoCRM beyond the scripted Contact workflow (open other
 * modules, search lists, switch tabs). They must never become a way around the save gate, so:
 * - anything that writes, deletes or sends is refused (the only write path is save_contact);
 * - typing into the Create Contact form is refused (fill_contact_field has field-aware read-back);
 * - every click on the Create Contact form invalidates a pending save question (handled by caller).
 */

export const CLICKABLE_ROLES = ['link', 'button', 'tab', 'menuitem', 'option', 'checkbox', 'radio', 'treeitem'] as const;
export const TYPEABLE_ROLES = ['textbox', 'searchbox', 'combobox'] as const;
export type ClickableRole = (typeof CLICKABLE_ROLES)[number];
export type TypeableRole = (typeof TYPEABLE_ROLES)[number];

/** Accessible names of controls that write, delete, send or bypass a confirmation. */
const DENIED_ACTION_NAME =
  /\b(save|delete|remove|merge|mass|import|export|duplicate|send|submit|confirm|unlink|convert|archive|restore|approve|reject|apply|update|upload|publish|post|log ?out|sign ?out|reset password)\b/i;

export type PolicyDecision = { allowed: true } | { allowed: false; reason: string };

export function checkGenericClick(role: string, name: string, route: EspoRoute, duplicateModalOpen: boolean): PolicyDecision {
  if (!(CLICKABLE_ROLES as readonly string[]).includes(role)) {
    return { allowed: false, reason: `Role "${role}" is not clickable by the generic tool.` };
  }
  if (duplicateModalOpen) {
    return { allowed: false, reason: 'A duplicate-warning dialog is open; only save_contact may resolve it.' };
  }
  if (DENIED_ACTION_NAME.test(name)) {
    return {
      allowed: false,
      reason: `"${name}" would change or delete data. Generic tools may only navigate and read; saving goes through the save gate.`,
    };
  }
  if (route === 'login') {
    return { allowed: false, reason: 'The CRM session is logged out; the driver re-authenticates automatically.' };
  }
  return { allowed: true };
}

export function checkGenericType(role: string, name: string, route: EspoRoute): PolicyDecision {
  if (!(TYPEABLE_ROLES as readonly string[]).includes(role)) {
    return { allowed: false, reason: `Role "${role}" does not accept text.` };
  }
  if (route === 'contact_create') {
    return {
      allowed: false,
      reason: 'On the Create Contact form use fill_contact_field, which verifies each value after typing.',
    };
  }
  if (/password/i.test(name)) return { allowed: false, reason: 'Credential fields are off limits.' };
  return { allowed: true };
}

export interface AxElement {
  /** Stable handle for this observation, e.g. "e7". */
  ref: string;
  role: string;
  /** Accessible name; for icon-only links it is derived from the link target ("#Account" -> "Account"). */
  name: string;
  /** Link target as exposed in the accessibility tree, used to disambiguate icon-only links. */
  href?: string;
}

/** Icon fonts put Private Use Area glyphs into accessible names; they carry no meaning. */
export function cleanAccessibleName(raw: string): string {
  return raw
    .replace(/\\"/g, '"')
    .replace(/[-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function nameFromHref(href: string): string {
  const hash = href.split('#')[1] ?? '';
  return hash
    .split(/[/?]/)[0]
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim();
}

/**
 * Parses Playwright's ARIA snapshot (YAML-like lines such as `- link "Accounts":` followed by
 * `- /url: "#Account"`) into the elements the agent can act on, deduplicated, in page order.
 *
 * EspoCRM's navigation links are icon-only (empty accessible names at desktop width), so a link's
 * `/url` child is used to name and target it.
 */
export function parseAriaSnapshot(snapshot: string, limit = 80): { headings: string[]; elements: AxElement[] } {
  const headings: string[] = [];
  const raw: Array<{ role: string; name: string; href?: string }> = [];
  const roles = new Set<string>([...CLICKABLE_ROLES, ...TYPEABLE_ROLES]);
  let lastLink: { role: string; name: string; href?: string } | null = null;

  for (const line of snapshot.split('\n')) {
    const url = /^\s*-\s+\/url:\s+"?([^"]*)"?\s*$/.exec(line);
    if (url) {
      if (lastLink && !lastLink.href) lastLink.href = url[1];
      continue;
    }
    const m = /^\s*-\s+([a-z]+)(?:\s+"((?:[^"\\]|\\.)*)")?/.exec(line);
    if (!m) continue;
    const role = m[1];
    const name = cleanAccessibleName(m[2] ?? '');
    if (role === 'heading') {
      if (name && headings.length < 5) headings.push(name);
      continue;
    }
    if (!roles.has(role)) {
      if (role !== 'text' && role !== 'img') lastLink = null;
      continue;
    }
    const entry = { role, name };
    raw.push(entry);
    lastLink = role === 'link' ? entry : null;
  }

  const elements: AxElement[] = [];
  const seen = new Set<string>();
  for (const el of raw) {
    // Symbol-only names ("$", "+") say little; for links, the target names them better.
    const meaningful = /[\p{L}\p{N}]/u.test(el.name);
    const name = (!meaningful && el.href ? nameFromHref(el.href) : '') || el.name;
    if (!name) continue;
    const key = `${el.role}|${name}|${el.href ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    elements.push({ ref: `e${elements.length + 1}`, role: el.role, name, ...(el.href ? { href: el.href } : {}) });
    if (elements.length >= limit) break;
  }
  return { headings, elements };
}
