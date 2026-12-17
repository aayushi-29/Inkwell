import { expect, test } from '@playwright/test';
import { account, editor, expectDoc, newDoc, openDoc, share, signedIn } from './helpers';

test.describe('two browsers on one document', () => {
  test('sign in through the form, create a document, and see it in the list', async ({ page, request }) => {
    const me = await account(request, 'Formuser');
    await page.goto('/#/login');
    await page.getByLabel('Email').fill(me.email);
    await page.getByLabel('Password').fill(me.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByPlaceholder('New document title').fill('Made in a browser');
    await page.getByRole('button', { name: 'New document' }).click();
    await expect(page.getByRole('status')).toHaveText('All changes synced');
    await editor(page).click();
    await page.keyboard.type('Saved through the gateway.');
    await page.goto('/#/');
    await expect(page.getByRole('link', { name: 'Made in a browser' })).toBeVisible();
  });

  test('typing in one browser shows up live in the other, with presence', async ({ browser, request }) => {
    const ana = await account(request, 'Ana');
    const ben = await account(request, 'Ben');
    const id = await newDoc(request, ana, 'Live typing');
    await share(request, ana, id, ben, 'editor');

    const a = await signedIn(browser, ana);
    const b = await signedIn(browser, ben);
    await openDoc(a.page, id);
    await openDoc(b.page, id);

    // Each sees the other in the presence bar.
    await expect(a.page.getByLabel('1 others here')).toBeVisible();
    await expect(b.page.getByLabel('1 others here')).toBeVisible();

    await editor(a.page).click();
    await a.page.keyboard.type('Hello from Ana. ');
    await expect(editor(b.page)).toContainText('Hello from Ana.');

    await editor(b.page).click();
    await b.page.keyboard.press('End');
    await b.page.keyboard.type('And Ben replies.');
    await expect(editor(a.page)).toContainText('Hello from Ana. And Ben replies.');

    // Ana's caret label is drawn in Ben's window.
    await expect(b.page.locator('.collaboration-carets__label', { hasText: 'Ana' })).toBeVisible();
    await a.context.close();
    await b.context.close();
  });

  test('a browser that goes offline keeps editing and both sides merge on return', async ({ browser, request }) => {
    const ana = await account(request, 'Ana');
    const ben = await account(request, 'Ben');
    const id = await newDoc(request, ana, 'Offline');
    await share(request, ana, id, ben, 'editor');
    const a = await signedIn(browser, ana);
    const b = await signedIn(browser, ben);
    await openDoc(a.page, id);
    await openDoc(b.page, id);

    await editor(a.page).click();
    await a.page.keyboard.type('Start.');
    await expectDoc(b.page, 'Start.');

    // Ben loses the network.
    await b.context.setOffline(true);
    await expect(b.page.getByRole('status')).toContainText('Offline');

    // Both keep writing in different places while apart.
    await editor(b.page).click();
    await b.page.keyboard.press('Control+End');
    await b.page.keyboard.press('Enter');
    await b.page.keyboard.type('Ben wrote this offline.');
    await editor(a.page).click();
    await a.page.keyboard.press('Control+Home');
    await a.page.keyboard.type('Ana online: ');
    await expect(editor(b.page)).not.toContainText('Ana online');
    await expect(editor(a.page)).not.toContainText('Ben wrote this offline');

    await b.context.setOffline(false);
    await expect(b.page.getByRole('status')).toHaveText('All changes synced', { timeout: 20_000 });
    for (const p of [a.page, b.page]) await expectDoc(p, 'Ana online: Start.\nBen wrote this offline.');
    // Presence comes back after reconnecting.
    await expect(a.page.getByLabel('1 others here')).toBeVisible();
    await a.context.close();
    await b.context.close();
  });

  test('a viewer sees edits live but cannot type', async ({ browser, request }) => {
    const ana = await account(request, 'Ana');
    const vic = await account(request, 'Vic');
    const id = await newDoc(request, ana, 'Read only');
    await share(request, ana, id, vic, 'viewer');
    const a = await signedIn(browser, ana);
    const v = await signedIn(browser, vic);
    await openDoc(a.page, id);
    await openDoc(v.page, id);
    await expect(v.page.getByText('View only')).toBeVisible();
    await expect(editor(v.page)).toHaveAttribute('contenteditable', 'false');
    await editor(a.page).click();
    await a.page.keyboard.type('Only Ana can write.');
    await expectDoc(v.page, 'Only Ana can write.');
    await editor(v.page).click();
    await v.page.keyboard.type('nope');
    await expectDoc(v.page, 'Only Ana can write.');
    await a.context.close();
    await v.context.close();
  });
});
