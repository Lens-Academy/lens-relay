/**
 * After answering (or dismissing) the "who wrote this?" prompt that follows a
 * large paste, the writer carries on typing where the cursor was. A dictated
 * paste (marked in its HTML) is not asked about at all.
 *
 * Runs against the local stack, with its seeded documents:
 *   npm run relay:start                    # terminal 1
 *   npm run dev:local                      # terminal 2
 *   PLAYWRIGHT_BASE_URL=https://localhost:<vite port> npx playwright test paste-author-focus
 */
import { test, expect, type Page } from '@playwright/test';
import { signShareToken } from '../server/share-token';

const FOLDER_1_ID = 'b0000001-0000-4000-8000-000000000001';

async function openGettingStarted(page: Page) {
  const token = signShareToken({
    purpose: 'share',
    role: 'edit',
    folder: FOLDER_1_ID,
    expiry: Math.floor(Date.now() / 1000) + 3600,
  });
  await page.goto(`/?t=${token}`);
  const name = page.getByPlaceholder('Enter your display name');
  await name.fill('Tester');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByText('Getting Started', { exact: true }).click();
  await expect(page.locator('.cm-content')).toContainText('Getting Started');
}

/** Paste `text` on a fresh line at the end of the document. */
async function pasteAtEnd(page: Page, text: string) {
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.evaluate((text) => navigator.clipboard.writeText(text), text);
  await page.keyboard.press('Control+V');
  return page.getByTestId('paste-classification-popover');
}

test.describe('Paste author prompt', () => {
  test.beforeEach(async ({ context, baseURL }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(baseURL!).origin });
  });

  test('typing goes on after the paste once an author is picked', async ({ page }) => {
    await openGettingStarted(page);
    const marker = `Pasted ${Date.now()} from somewhere else. `;
    const popover = await pasteAtEnd(page, marker);
    await popover.getByRole('button', { name: 'Tester', exact: true }).click();
    await expect(popover).toHaveCount(0);
    await page.keyboard.type('Typed on.');
    await expect(page.locator('.cm-content')).toContainText(`${marker}Typed on.`);
  });

  test('typing goes on after the paste once the prompt is dismissed', async ({ page }) => {
    await openGettingStarted(page);
    const marker = `Pasted ${Date.now()} and dismissed. `;
    const popover = await pasteAtEnd(page, marker);
    await popover.getByRole('button', { name: 'Dismiss (leave as unknown)' }).click();
    await expect(popover).toHaveCount(0);
    await page.keyboard.type('Typed on.');
    await expect(page.locator('.cm-content')).toContainText(`${marker}Typed on.`);
  });

  test('a dictated paste is not asked about', async ({ page }) => {
    await openGettingStarted(page);
    await page.locator('.cm-content').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.press('Enter');
    const marker = `Dictated ${Date.now()} by speech to text. `;
    // What a dictation tool puts on the clipboard: the plain text, and an HTML
    // version of it carrying the marker
    await page.evaluate((text) => navigator.clipboard.write([new ClipboardItem({
      'text/plain': new Blob([text], { type: 'text/plain' }),
      'text/html': new Blob([`<span data-lens-author="speech-to-text">${text}</span>`], { type: 'text/html' }),
    })]), marker);
    await page.keyboard.press('Control+V');
    await page.keyboard.type('Typed on.');
    await expect(page.locator('.cm-content')).toContainText(`${marker}Typed on.`);
    await expect(page.getByTestId('paste-classification-popover')).toHaveCount(0);
  });
});
