/**
 * E2E: sidebar row multi-select (⇧ / ⌘⌃) + batch verbs in the right-click menu,
 * in BOTH shells — the redesign (portal) sidebar and the classic sidebar.
 *
 * The sandbox is seeded with four durable sessions; nothing here touches a
 * developer's live window: the harness launches its own Electron instance with
 * its own HERMES_HOME + userData (and it is the only window allowed to receive
 * Escape). Assertions follow the live DOM contract:
 *   - rows carry `data-session-row`, multi-selected rows carry `data-multi-selected`
 *   - the batch bulk bar reads "N selected"
 *   - right-clicking a selected row offers `Archive (N)` / `Delete (N)`;
 *     right-clicking outside a selection offers the plain single-row labels.
 *
 * Prerequisite: `pnpm run build` (dist/) and the repo's `.venv`.
 */

import { spawnSync } from 'node:child_process'
import * as path from 'node:path'

import { writeEnvFile, writeMockProviderConfig } from '../../../tests-js/scripts/mock-provider-config'
import { startMockServer } from '../../../tests-js/scripts/mock-server'

import { buildAppEnv, createSandbox, launchDesktop, type MockBackendFixture, type Sandbox, waitForAppReady } from './fixtures'
import { startScreencast } from './screencast'
import { type ElectronApplication, expect, type Page, test } from './test'
import { CLASSIC_SHELL, seedUiPreferences } from './ui-preferences-seed'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const PORTAL_SHELL = { 'hermes.desktop.agentShell.v1': 'true' }

const SESSIONS = [
  { id: 'msel-alpha', title: 'alpha one multiselect probe' },
  { id: 'msel-bravo', title: 'bravo two multiselect probe' },
  { id: 'msel-charlie', title: 'charlie three multiselect probe' },
  { id: 'msel-delta', title: 'delta four multiselect probe' },
]

/** Write one session into the sandbox `default` home through the storage interface. */
function seedSession(sandbox: Sandbox, sessionId: string, title: string): void {
  const script = [
    'import sys',
    'from pathlib import Path',
    'from persistence.conversation.messages import NewMessage',
    'from persistence.conversation.sessions import NewSession',
    'from persistence_assembly import open_persistence, profile_scope',
    'home, sid, title = sys.argv[1:4]',
    'with open_persistence(profile_scope(home=Path(home))) as store:',
    "    store.sessions.create(NewSession(sid, source='cli'))",
    "    store.messages.append(sid, NewMessage(role='user', content=title))",
    "    store.messages.append(sid, NewMessage(role='assistant', content='ack ' + title))",
  ].join('\n')

  const python = path.join(REPO_ROOT, '.venv', 'bin', 'python')

  const result = spawnSync(python, ['-c', script, sandbox.hermesHome, sessionId, title], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, HERMES_HOME: sandbox.hermesHome, HOME: sandbox.root, PYTHONPATH: REPO_ROOT },
  })

  if (result.status !== 0) {
    throw new Error(`seeding ${sessionId} failed:\n${result.stderr}`)
  }
}

const row = (page: Page, title: string) => page.locator('[data-session-row]', { hasText: title })

async function openShell(
  prefix: string,
  shellPrefs: Record<string, string>,
): Promise<{ mock: Awaited<ReturnType<typeof startMockServer>>; sandbox: Sandbox; app: ElectronApplication; page: Page }> {
  const mock = await startMockServer()
  const sandbox = createSandbox(prefix)

  writeMockProviderConfig(sandbox.hermesHome, mock.url)
  writeEnvFile(sandbox.hermesHome)
  seedUiPreferences(sandbox.hermesHome, shellPrefs)

  for (const { id, title } of SESSIONS) {
    seedSession(sandbox, id, title)
  }

  const { app, page } = await launchDesktop(buildAppEnv(sandbox))

  await waitForAppReady({ app, page, sandbox, mock } as MockBackendFixture, 120_000)

  for (const { title } of SESSIONS) {
    await expect(row(page, title)).toBeVisible({ timeout: 60_000 })
  }

  return { mock, sandbox, app, page }
}

/** The gesture + batch flow, identical in both shells. */
async function runMultiselectBatchFlow(page: Page): Promise<{ archivedTitles: string[] }> {
  // The sidebar orders rows by recency, which need not match seeding order —
  // read the live DOM order and take the first two rows as the range pair.
  const order: string[] = await page.evaluate(() =>
    [...document.querySelectorAll('[data-session-row]')].map(r => r.textContent ?? '')
  )

  const matched = order
    .map(t => SESSIONS.find(s => t.includes(s.title)))
    .filter((s): s is (typeof SESSIONS)[number] => Boolean(s))

  const [first, second] = [matched[0].title, matched[1].title]
  const spare = matched[matched.length - 1]

  // Plain click anchors the first row (and opens its chat); ⇧ extends to its
  // DOM neighbour: exactly two rows selected.
  await row(page, first).click()
  await row(page, second).click({ modifiers: ['Shift'] })
  await expect(page.getByText('2 selected')).toBeVisible({ timeout: 10_000 })

  // Right-click on a selected row: the menu offers the batch verbs with the count.
  // (Not followed by Escape: Escape also drops the selection — go straight to the verb.)
  await row(page, second).click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Archive (2)', exact: true })).toBeVisible({ timeout: 10_000 })
  await expect(page.getByRole('menuitem', { name: 'Delete (2)', exact: true })).toBeVisible()

  // Batch archive dispatches one archive per selected row and clears the selection.
  await page.getByRole('menuitem', { name: 'Archive (2)', exact: true }).click()
  await expect(row(page, first)).toHaveCount(0, { timeout: 20_000 })
  await expect(row(page, second)).toHaveCount(0, { timeout: 20_000 })
  await expect(page.getByText('2 selected')).toHaveCount(0)

  // ⌘/⌃ toggles rows in and out of the selection without a range. The bulk bar
  // only renders for more than one row, so toggle a second row to observe it,
  // then toggle it back out and the bar disappears.
  const other = matched[matched.length - 2].title
  await row(page, spare.title).click({ modifiers: ['ControlOrMeta'] })
  await row(page, other).click({ modifiers: ['ControlOrMeta'] })
  await expect(page.getByText('2 selected')).toBeVisible({ timeout: 10_000 })
  await row(page, other).click({ modifiers: ['ControlOrMeta'] })
  await expect(page.getByText('2 selected')).toHaveCount(0)

  // Outside any selection the context menu stays the plain single-row menu.
  await row(page, spare.title).click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Archive', exact: true })).toBeVisible({ timeout: 10_000 })
  await page.keyboard.press('Escape')

  return { archivedTitles: [first, second] }
}

for (const shell of ['redesign', 'classic'] as const) {
  test.describe(`sidebar multiselect + batch verbs — ${shell} shell`, () => {
    test.describe.configure({ mode: 'serial' })

    let mock: Awaited<ReturnType<typeof startMockServer>>
    let sandbox: Sandbox
    let app: ElectronApplication
    let page: Page
    let stopScreencast: ((outFile: string) => void) | undefined

    test.beforeAll(async () => {
      test.setTimeout(240_000)
      ;({ mock, sandbox, app, page } = await openShell(`msel-${shell}`, shell === 'classic' ? CLASSIC_SHELL : PORTAL_SHELL))
      stopScreencast = await startScreencast(page)
    })

    test.afterAll(async () => {
      stopScreencast?.(path.join(import.meta.dirname, 'recordings', `sidebar-multiselect-${shell}.webm`))
      await app?.close().catch(() => undefined)
      await mock?.close()

      if (!process.env.KEEP_SANDBOX) {sandbox?.cleanup()}
      else {console.log('SANDBOX_KEPT', sandbox?.hermesHome)}
    })

    let archivedTitles: string[] = []

    test('⇧ range-select → right-click → Archive (N) archives both rows', async () => {
      test.setTimeout(240_000)
      archivedTitles = (await runMultiselectBatchFlow(page)).archivedTitles
    })

    test('right-click menu offers every row verb; Pin, Rename and batch Delete work', async () => {
      test.setTimeout(240_000)
      // Test 1 archived two of the four seeded rows (the two most recent in
      // sidebar order). The survivors keep their titles; reference them by
      // title rather than DOM position, since the portal shell can briefly
      // repaint archived rows after a refresh.
      const survivors = SESSIONS.filter(s => !archivedTitles.includes(s.title))

      expect(survivors).toHaveLength(2)
      const [pinRow, renameRow] = survivors

      // The full single-row menu (openItems are UI-state dependent and checked
      // separately; submenus appear as triggers).
      await row(page, pinRow.title).click({ button: 'right' })

      for (const label of ['Rename…', 'Pin', 'Mark as unread', 'Copy ID', 'Branch', 'Export', 'Move to project', 'Archive', 'Delete']) {
        await expect(page.getByRole('menuitem', { name: label, exact: true }).first()).toBeVisible({ timeout: 10_000 })
      }

      // Pin straight from that menu; the next menu shows the row is pinned.
      await page.getByRole('menuitem', { name: 'Pin', exact: true }).click()
      await row(page, pinRow.title).click({ button: 'right' })
      await expect(page.getByRole('menuitem', { name: 'Unpin', exact: true })).toBeVisible({ timeout: 10_000 })
      await page.keyboard.press('Escape')

      // Rename through its dialog (Enter submits).
      const renamedTitle = 'renamed via row menu'
      await row(page, renameRow.title).click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click()
      const dialog = page.getByRole('dialog')

      await expect(dialog).toBeVisible({ timeout: 10_000 })
      await dialog.locator('input').fill(renamedTitle)
      await dialog.locator('input').press('Enter')
      await expect(row(page, renamedTitle)).toBeVisible({ timeout: 20_000 })
      await expect(row(page, renameRow.title)).toHaveCount(0)

      // Batch Delete: select the surviving pair, confirm against "2 selected".
      await row(page, pinRow.title).click({ modifiers: ['ControlOrMeta'] })
      await row(page, renamedTitle).click({ modifiers: ['ControlOrMeta'] })
      await expect(page.getByText('2 selected')).toBeVisible({ timeout: 10_000 })
      await row(page, pinRow.title).click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Delete (2)', exact: true }).click()

      const confirm = page.getByRole('dialog')

      await expect(confirm).toBeVisible({ timeout: 10_000 })
      await expect(confirm.getByText('2 selected')).toBeVisible()
      await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
      await expect(row(page, pinRow.title)).toHaveCount(0, { timeout: 20_000 })
      await expect(row(page, renamedTitle)).toHaveCount(0, { timeout: 20_000 })
      await expect(page.getByText('2 selected')).toHaveCount(0)
    })
  })
}
