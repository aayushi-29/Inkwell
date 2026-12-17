import { expect, type Browser, type BrowserContext, type Page, type APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';

export interface Account {
  id: string;
  email: string;
  name: string;
  token: string;
  password: string;
}

const PASSWORD = 'correct horse battery';

/** Create an account over the API (faster and steadier than the form). */
export async function account(request: APIRequestContext, name: string, email?: string): Promise<Account> {
  const addr = email ?? `${name.toLowerCase()}-${randomUUID().slice(0, 8)}@example.com`;
  let r = await request.post('/api/auth/signup', { data: { email: addr, name, password: PASSWORD } });
  if (r.status() === 409) r = await request.post('/api/auth/login', { data: { email: addr, password: PASSWORD } });
  expect(r.ok(), `sign up ${addr}: ${r.status()}`).toBeTruthy();
  const body = (await r.json()) as { token: string; user: { id: string; name: string } };
  return { id: body.user.id, email: addr, name: body.user.name, token: body.token, password: PASSWORD };
}

export async function apiAs<T = unknown>(request: APIRequestContext, who: Account, method: string, path: string, data?: unknown): Promise<T> {
  const r = await request.fetch(path, { method, data, headers: { authorization: `Bearer ${who.token}` } });
  expect(r.ok(), `${method} ${path}: ${r.status()} ${await r.text()}`).toBeTruthy();
  return (await r.json()) as T;
}

export async function newDoc(request: APIRequestContext, owner: Account, title = 'E2E doc'): Promise<string> {
  return (await apiAs<{ id: string }>(request, owner, 'POST', '/api/docs', { title })).id;
}

export async function share(request: APIRequestContext, owner: Account, docId: string, who: Account, role: 'editor' | 'commenter' | 'viewer') {
  await apiAs(request, owner, 'POST', `/api/docs/${docId}/members`, { email: who.email, role });
}

/** A browser window signed in as this account (its own cookies, storage and network). */
export async function signedIn(browser: Browser, who: Account): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  // Seed the session once per tab, so a sign-out (or the server ending the
  // session) is not undone by the next reload.
  await context.addInitScript((s) => {
    if (sessionStorage.getItem('e2e.seeded')) return;
    sessionStorage.setItem('e2e.seeded', '1');
    localStorage.setItem('inkwell.session', s);
  }, JSON.stringify({ token: who.token, user: { id: who.id, email: who.email, name: who.name } }));
  const page = await context.newPage();
  return { context, page };
}

export async function openDoc(page: Page, docId: string) {
  await page.goto(`/#/d/${docId}`);
  await expect(page.getByRole('status')).toHaveText('All changes synced');
}

export const editor = (page: Page) => page.locator('.editor .ProseMirror');

/** The document's text, one line per block, without collaborators' caret labels. */
export async function docText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const root = document.querySelector('.editor .ProseMirror')!.cloneNode(true) as HTMLElement;
    root.querySelectorAll('.collaboration-carets__caret').forEach((n) => n.remove());
    return Array.from(root.children)
      .map((b) => b.textContent ?? '')
      .join('\n');
  });
}

/** Wait until the document's text (without caret labels) equals this. */
export async function expectDoc(page: Page, text: string, timeout = 10_000) {
  await expect.poll(() => docText(page), { timeout }).toBe(text);
}
