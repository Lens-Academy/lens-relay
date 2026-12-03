import { test, expect, type Page } from '@playwright/test';

const PUBLIC = 'https://raw.githubusercontent.com/Lens-Academy/lens-edu-staging/staging/attachments/c-acc-how-this-course-works-1a2b3c4d.png';
// 1x1 transparent PNG
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const docText = (page: Page) =>
  page.evaluate(() => (window as unknown as { __view: { state: { doc: { toString(): string } } } }).__view.state.doc.toString());

/** Fire a file drop on the editor's text, as the OS does. */
async function dropFile(page: Page, name: string, type: string) {
  await page.evaluate(({ name, type, b64 }) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], name, type ? { type } : {}));
    const target = document.querySelector('.cm-line')!;
    const r = target.getBoundingClientRect();
    const at = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 5, clientY: r.top + 5 };
    target.dispatchEvent(new DragEvent('dragover', at));
    target.dispatchEvent(new DragEvent('drop', at));
  }, { name, type, b64: PNG_B64 });
}

test.describe('Dropping or pasting an image into a Lens Edu file', () => {
  const errors: string[] = [];
  let importBodies: Record<string, unknown>[] = [];

  test.beforeEach(async ({ page }) => {
    errors.length = 0;
    importBodies = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await page.route('**/api/attachments/import', async (route) => {
      importBodies.push(route.request().postDataJSON());
      await route.fulfill({ json: { path: '/attachments/c-acc-how-this-course-works-1a2b3c4d.png', public_url: PUBLIC } });
    });
    await page.route('https://raw.githubusercontent.com/**', (route) =>
      route.fulfill({ body: Buffer.from(PNG_B64, 'base64'), contentType: 'image/png' }));
    await page.goto('/e2e/fixtures/image-drop.html');
    await expect(page.locator('.cm-line').first()).toHaveText('First line');
  });

  test.afterEach(() => {
    expect(errors).toEqual([]);
  });

  test('a dropped PNG becomes a public image link', async ({ page }) => {
    await dropFile(page, 'shot.png', 'image/png');
    await expect.poll(() => docText(page)).toContain(`![](${PUBLIC})`);
    expect(await docText(page)).not.toContain('uploading-');
    expect(importBodies[0]).toMatchObject({ folder: 'Lens Edu', stem: 'c-acc-how-this-course-works', mimetype: 'image/png' });
    expect(importBodies[0].content_base64).toBe(PNG_B64);
    await expect(page.locator('img.cm-image-preview')).toBeVisible();
  });

  test('a just-hosted image previews once the public URL serves it', async ({ page }) => {
    let misses = 1;
    await page.unroute('https://raw.githubusercontent.com/**');
    await page.route('https://raw.githubusercontent.com/**', (route) => misses-- > 0
      ? route.fulfill({ status: 404, body: '404: Not Found' })
      : route.fulfill({ body: Buffer.from(PNG_B64, 'base64'), contentType: 'image/png' }));
    page.removeAllListeners('console');
    await dropFile(page, 'shot.png', 'image/png');
    await expect(page.locator('img.cm-image-preview')).toBeVisible({ timeout: 10_000 });
  });

  test('a dropped screenshot without a MIME type is uploaded too', async ({ page }) => {
    await dropFile(page, 'Screenshot 2026-12-02 at 17.58.00.png', '');
    await expect.poll(() => docText(page)).toContain(`![](${PUBLIC})`);
    expect(importBodies[0]).not.toHaveProperty('mimetype');
  });

  test('a pasted image becomes a public image link', async ({ page }) => {
    await page.evaluate((b64) => {
      const view = (window as unknown as { __view: import('@codemirror/view').EditorView }).__view;
      view.focus();
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
      view.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, PNG_B64);
    await expect.poll(() => docText(page)).toBe(`First line\n\nLast line![](${PUBLIC})\n`);
  });

  test('a failed upload says why in the file', async ({ page }) => {
    await page.unroute('**/api/attachments/import');
    await page.route('**/api/attachments/import', (route) =>
      route.fulfill({ status: 415, json: { error: 'Only image/png are accepted' } }));
    page.removeAllListeners('console');
    await dropFile(page, 'shot.png', 'image/png');
    await expect.poll(() => docText(page)).toContain('<!-- upload failed: Only image/png are accepted -->');
  });
});
