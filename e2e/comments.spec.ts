import { expect, test, type Page } from '@playwright/test';
import { account, editor, expectDoc, newDoc, openDoc, share, signedIn } from './helpers';

/** Select a phrase in the editor with the mouse-free DOM selection API. */
async function selectText(page: Page, phrase: string) {
  await page.evaluate((p) => {
    const root = document.querySelector('.editor .ProseMirror') as HTMLElement;
    if (root.isContentEditable) root.focus();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent!.indexOf(p);
      if (i >= 0) {
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + p.length);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(r);
        return;
      }
    }
    throw new Error(`text not found: ${p}`);
  }, phrase);
}

test.describe('comments and suggestions', () => {
  test('a commenter comments on text, the owner replies and resolves it, live in both windows', async ({ browser, request }) => {
    const ana = await account(request, 'Ana');
    const cara = await account(request, 'Cara');
    const id = await newDoc(request, ana, 'Review me');
    await share(request, ana, id, cara, 'commenter');
    const a = await signedIn(browser, ana);
    const c = await signedIn(browser, cara);
    await openDoc(a.page, id);
    await openDoc(c.page, id);

    await editor(a.page).click();
    await a.page.keyboard.type('The launch is on Friday the 13th.');
    await expectDoc(c.page, 'The launch is on Friday the 13th.');

    // A commenter can't type, but can comment.
    await expect(c.page.getByText('Can comment')).toBeVisible();
    await expect(editor(c.page)).toHaveAttribute('contenteditable', 'false');
    await selectText(c.page, 'Friday the 13th');
    await c.page.getByRole('button', { name: 'Comment', exact: true }).click();
    await c.page.getByLabel('New comment').fill('Is that date final?');
    await c.page.getByTestId('comments-panel').getByRole('button', { name: 'Comment' }).click();

    // Ana sees the count and the highlight without reloading.
    await expect(a.page.getByTestId('comments-toggle')).toHaveText('Comments (1)');
    await expect(a.page.locator('.comment-anchor')).toHaveText('Friday the 13th');

    // Typing before the highlight moves it along with the text.
    await editor(a.page).click();
    await a.page.keyboard.press('Control+Home');
    await a.page.keyboard.type('Update: ');
    await expect(c.page.locator('.comment-anchor')).toHaveText('Friday the 13th');

    // Clicking the highlight opens the thread; Ana replies and resolves.
    await a.page.locator('.comment-anchor').click();
    const thread = a.page.getByTestId('thread').filter({ hasText: 'Is that date final?' });
    await expect(thread).toHaveClass(/active/);
    await thread.getByLabel('Reply').fill('Yes, confirmed with the team.');
    await thread.getByLabel('Reply').press('Enter');
    // Cara's comments panel is still open from writing the comment; the reply appears there.
    await expect(c.page.getByTestId('thread')).toContainText('Yes, confirmed with the team.');

    // Cara can't resolve Ana's threads, but this one is Cara's, so both may. Ana resolves it.
    await thread.getByRole('button', { name: 'Resolve' }).click();
    await expect(a.page.getByTestId('comments-toggle')).toHaveText('Comments');
    await expect(c.page.locator('.comment-anchor')).toHaveCount(0);
    await expect(c.page.getByRole('button', { name: 'Show resolved (1)' })).toBeVisible();
    await a.context.close();
    await c.context.close();
  });

  test('an editor suggests changes and the owner accepts one and rejects the other', async ({ browser, request }) => {
    const ana = await account(request, 'Ana');
    const ed = await account(request, 'Ed');
    const id = await newDoc(request, ana, 'Suggestions');
    await share(request, ana, id, ed, 'editor');
    const a = await signedIn(browser, ana);
    const e = await signedIn(browser, ed);
    await openDoc(a.page, id);
    await openDoc(e.page, id);
    await editor(a.page).click();
    await a.page.keyboard.type('We ship on Monday.');
    await expectDoc(e.page, 'We ship on Monday.');

    await e.page.getByTestId('mode').selectOption('suggesting');
    await expect(e.page.getByRole('note')).toContainText('Suggesting');
    await expect(e.page.getByRole('toolbar', { name: 'Formatting' })).toHaveCount(0);

    // Suggest replacing "Monday" with "Tuesday": select it and type over it.
    await selectText(e.page, 'Monday');
    await e.page.keyboard.type('Tuesday');
    // And suggest removing "We " at the start with Backspace.
    // Put the cursor at the very start by clicking there.
    await editor(e.page).locator('p').first().click({ position: { x: 1, y: 8 } });
    await expect.poll(() => e.page.evaluate(() => getSelection()?.anchorOffset)).toBe(0);
    for (let i = 0; i < 3; i++) await e.page.keyboard.press('Delete');

    // Nothing is lost: the old text is struck out, the new text underlined, in both windows.
    for (const p of [a.page, e.page]) {
      await expect(p.locator('del.suggest-del')).toHaveText([/^\s*We\s*$/, /^Monday$/]);
      await expect(p.locator('ins.suggest-ins')).toHaveText('Tuesday');
    }

    // Enter (a paragraph split) is not allowed while suggesting.
    await e.page.keyboard.press('Enter');
    await expect(editor(e.page).locator('p')).toHaveCount(1);

    await a.page.getByTestId('comments-toggle').click();
    const items = a.page.getByTestId('suggestion');
    await expect(items).toHaveCount(3);
    await expect(items.first()).toContainText('Ed suggested removing');

    // Accept the Monday→Tuesday change (both halves), reject the deletion of "We ".
    await items.filter({ hasText: 'suggested removing' }).filter({ hasText: 'Monday' }).getByRole('button', { name: 'Accept' }).click();
    await items.filter({ hasText: 'suggested adding' }).getByRole('button', { name: 'Accept' }).click();
    await items.filter({ hasText: 'suggested removing' }).getByRole('button', { name: 'Reject' }).click();

    for (const p of [a.page, e.page]) {
      await expectDoc(p, 'We ship on Tuesday.');
      await expect(p.locator('ins.suggest-ins, del.suggest-del')).toHaveCount(0);
    }
    await a.context.close();
    await e.context.close();
  });

  test('suggestions typed offline merge like any other edit', async ({ browser, request }) => {
    const ana = await account(request, 'Ana');
    const ed = await account(request, 'Ed');
    const id = await newDoc(request, ana, 'Offline suggestion');
    await share(request, ana, id, ed, 'editor');
    const a = await signedIn(browser, ana);
    const e = await signedIn(browser, ed);
    await openDoc(a.page, id);
    await openDoc(e.page, id);
    await editor(a.page).click();
    await a.page.keyboard.type('Draft one.');
    await expectDoc(e.page, 'Draft one.');

    await e.context.setOffline(true);
    await expect(e.page.getByRole('status')).toContainText('Offline');
    await e.page.getByTestId('mode').selectOption('suggesting');
    await editor(e.page).click();
    await e.page.keyboard.press('End');
    await e.page.keyboard.type(' Draft two.');
    await expectDoc(a.page, 'Draft one.');

    await e.context.setOffline(false);
    await expect(a.page.locator('ins.suggest-ins')).toHaveText(/Draft two\./, { timeout: 20_000 });
    await a.context.close();
    await e.context.close();
  });
});
