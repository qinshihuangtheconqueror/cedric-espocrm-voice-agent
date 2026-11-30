/**
 * Deterministic live check of the Playwright driver against the real EspoCRM demo — no LLM involved.
 * Covers: login, form filling with read-back, network-verified save, the duplicate warning path,
 * background lookup (findContact), and cleanup of every record it created.
 *
 *   pnpm run smoke:driver
 */
import assert from 'node:assert/strict';
import { closeSharedBrowser, EspoBrowserDriver } from '../src/browser/espo.js';
import { fingerprintOf } from '../src/core/state.js';

async function step<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    const out = await fn();
    console.log(`  ok   ${label} (${Date.now() - t0}ms)`);
    return out;
  } catch (err) {
    console.log(`  FAIL ${label} (${Date.now() - t0}ms)`);
    throw err;
  }
}

async function main() {
  const driver = new EspoBrowserDriver();
  const created: string[] = [];
  const suffix = String(Date.now()).slice(-6);
  const first = 'Smoke';
  const last = `Driver${suffix}`;
  const email = `smoke.${suffix}@example.com`;

  try {
    await step('launch + login', () => driver.launch());
    assert.equal(await driver.ensureReady(), 'ok');

    const fill = async () => {
      await step('open create form', async () => {
        const snap = await driver.openCreateContactForm();
        assert.equal(snap.route, 'contact_create');
      });
      for (const [field, value] of [
        ['salutation', 'doctor'],
        ['firstName', first],
        ['lastName', last],
        ['email', email],
        ['phone', '+1 555 0101'],
      ] as const) {
        const res = await step(`fill ${field}`, () => driver.fillField(field, value));
        assert.ok(res.ok, `${field} read-back failed: ${res.error}`);
      }
    };

    await fill();
    const saved = await step('save (network-verified)', () => driver.clickSaveAndVerify());
    assert.equal(saved.outcome, 'saved', saved.error);
    assert.ok(saved.recordId);
    assert.equal(saved.snapshot.route, 'contact_view');
    created.push(saved.recordId);

    const fp = fingerprintOf({ ...saved.snapshot.fields, firstName: first, lastName: last, email });
    const found = await step('findContacts (background tab)', () => driver.findContacts(fp));
    assert.ok(found.status === 'found' && found.matches.some((m) => m.id === saved.recordId), JSON.stringify(found));

    await fill();
    const dup = await step('save identical contact -> duplicate warning', () => driver.clickSaveAndVerify());
    if (dup.outcome === 'duplicate') {
      assert.ok(dup.snapshot.duplicateModalOpen, 'duplicate modal should be visible');
      assert.ok(dup.duplicateIds?.includes(saved.recordId!), `409 payload ids ${JSON.stringify(dup.duplicateIds)}`);
      const forced = await step('confirm duplicate', () => driver.clickSaveAndVerify({ confirmDuplicate: true }));
      assert.equal(forced.outcome, 'saved', forced.error);
      created.push(forced.recordId!);
    } else {
      console.log(`  note duplicate check not triggered by this EspoCRM instance (outcome=${dup.outcome})`);
      if (dup.recordId) created.push(dup.recordId);
    }

    const missing = await step('findContacts for a non-existent contact', () =>
      driver.findContacts({ firstName: 'No', lastName: `Body${suffix}`, email: `nobody.${suffix}@example.com` })
    );
    assert.equal(missing.status, 'not_found');

    console.log('\nDRIVER SMOKE PASSED');
  } finally {
    for (const id of created) {
      const ok = await driver.deleteContactById(id);
      console.log(`  cleanup ${id}: ${ok ? 'deleted' : 'NOT deleted'}`);
    }
    await driver.close();
    await closeSharedBrowser();
  }
}

main().catch((err) => {
  console.error('Driver smoke failed:', err);
  process.exit(1);
});
