import { describe, expect, it } from 'vitest';
import { checkGenericClick, checkGenericType, cleanAccessibleName, parseAriaSnapshot } from '../src/core/explorePolicy.js';

/** Excerpt of the real ARIA snapshot of the EspoCRM demo navigation (icon-only links). */
const ESPO_NAV = `- banner:
  - navigation:
    - button ""
    - list:
      - listitem:
        - link "":
          - /url: "#"
      - listitem:
        - link "":
          - /url: "#Account"
      - listitem:
        - link "":
          - /url: "#Contact"
      - listitem:
        - link "$":
          - /url: "#Opportunity"
      - listitem:
        - link "":
          - /url: "#KnowledgeBaseArticle"
    - list:
      - listitem:
        - searchbox "Search"
      - listitem:
        - button "+"
- main:
  - heading "Contacts" [level=3]
  - button "Create Contact"
  - link "John Smith":
    - /url: "#Contact/view/abc"
  - button "Delete"`;

describe('ARIA snapshot parsing', () => {
  it('names icon-only links from their target and strips icon glyphs', () => {
    const { headings, elements } = parseAriaSnapshot(ESPO_NAV);
    expect(headings).toEqual(['Contacts']);
    const links = elements.filter((e) => e.role === 'link').map((e) => `${e.name}|${e.href}`);
    expect(links).toEqual([
      'Account|#Account',
      'Contact|#Contact',
      'Opportunity|#Opportunity',
      'Knowledge Base Article|#KnowledgeBaseArticle',
      'John Smith|#Contact/view/abc',
    ]);
    expect(elements.find((e) => e.role === 'searchbox')?.name).toBe('Search');
  });

  it('gives every element a stable ref in page order', () => {
    const { elements } = parseAriaSnapshot(ESPO_NAV);
    expect(elements.map((e) => e.ref)).toEqual(elements.map((_, i) => `e${i + 1}`));
  });

  it('cleans private-use glyphs and whitespace', () => {
    expect(cleanAccessibleName('  Contacts ')).toBe('Contacts');
  });
});

describe('generic action policy (never a way around the save gate)', () => {
  it.each(['Save', 'Delete', 'Remove', 'Merge', 'Mass Update', 'Send Email', 'Confirm', 'Log Out', 'Restore'])(
    'refuses to click "%s"',
    (name) => {
      expect(checkGenericClick('button', name, 'contact_list', false).allowed).toBe(false);
    }
  );

  it('allows navigation clicks', () => {
    expect(checkGenericClick('link', 'Account', 'contact_list', false).allowed).toBe(true);
    expect(checkGenericClick('button', 'Create Contact', 'contact_list', false).allowed).toBe(true);
  });

  it('refuses anything while the duplicate dialog is open', () => {
    expect(checkGenericClick('link', 'Account', 'contact_create', true).allowed).toBe(false);
  });

  it('refuses typing into the Create Contact form (fill_contact_field verifies values)', () => {
    expect(checkGenericType('textbox', 'Last Name', 'contact_create').allowed).toBe(false);
    expect(checkGenericType('searchbox', 'Search', 'contact_list').allowed).toBe(true);
    expect(checkGenericType('textbox', 'Password', 'other').allowed).toBe(false);
  });
});
