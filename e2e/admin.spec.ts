import { expect, test } from '@playwright/test';
import { account, editor, newDoc, openDoc, share, signedIn } from './helpers';

// Named as admin in e2e.env (ADMIN_EMAILS).
const ADMIN_EMAIL = 'e2e-admin@example.com';

test.describe('admin page', () => {
  test('suspending someone closes their open editor at once, and reactivating lets them back', async ({ browser, request }) => {
    const admin = await account(request, 'Admin', ADMIN_EMAIL);
    const sam = await account(request, 'Sam');
    const id = await newDoc(request, sam, 'Sam doc');

    const s = await signedIn(browser, sam);
    await openDoc(s.page, id);

    const ad = await signedIn(browser, admin);
    await ad.page.goto('/#/');
    await ad.page.getByRole('link', { name: 'Admin' }).click();
    await ad.page.getByPlaceholder('Search by name or email').fill(sam.email);
    await ad.page.getByRole('button', { name: 'Search' }).click();
    const row = ad.page.getByRole('row').filter({ hasText: sam.email });
    await row.getByRole('button', { name: 'Suspend' }).click();
    await expect(row.getByText('Suspended')).toBeVisible();

    // Sam's open editor is closed by the server within a moment, not at token
    // expiry: the socket drops, the reconnect is refused, and Sam is signed out.
    await expect(s.page.getByRole('button', { name: 'Sign in' })).toBeVisible({ timeout: 5000 });

    // The suspension is in the audit log.
    await expect(ad.page.locator('.audit li').first()).toContainText('admin_update_user');
    await expect(ad.page.locator('.audit li').first()).toContainText('"disabled":true');

    await row.getByRole('button', { name: 'Reactivate' }).click();
    await expect(row.getByText('Suspended')).toHaveCount(0);
    // Suspending also ended Sam's sessions, so Sam signs in again.
    const back = await account(request, 'Sam', sam.email);
    const s2 = await signedIn(browser, back);
    await openDoc(s2.page, id);
    await ad.context.close();
    await s.context.close();
    await s2.context.close();
  });

  test('making someone a guest hides New document, and members never see the admin link', async ({ browser, request }) => {
    const admin = await account(request, 'Admin', ADMIN_EMAIL);
    const gus = await account(request, 'Gus');
    const g = await signedIn(browser, gus);
    await g.page.goto('/#/');
    await expect(g.page.getByRole('button', { name: 'New document' })).toBeVisible();
    await expect(g.page.getByRole('link', { name: 'Admin' })).toHaveCount(0);
    await g.page.goto('/#/admin');
    await expect(g.page.getByText(/not allowed|admins only|don't have access/i)).toBeVisible();

    const ad = await signedIn(browser, admin);
    await ad.page.goto('/#/admin');
    await ad.page.getByPlaceholder('Search by name or email').fill(gus.email);
    await ad.page.getByRole('button', { name: 'Search' }).click();
    await ad.page.getByLabel(`Role for ${gus.email}`).selectOption('guest');
    await expect(ad.page.getByLabel(`Role for ${gus.email}`)).toHaveValue('guest');

    // A role change ends Gus's current sessions, so the old window is signed out...
    await g.page.goto('/#/');
    await expect(g.page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    // ...and after signing in again Gus is a guest.
    await g.page.getByLabel('Email').fill(gus.email);
    await g.page.getByLabel('Password').fill(gus.password);
    await g.page.getByRole('button', { name: 'Sign in' }).click();
    await expect(g.page.getByText('You have a guest account')).toBeVisible();
    await expect(g.page.getByRole('button', { name: 'New document' })).toHaveCount(0);
    await ad.context.close();
    await g.context.close();
  });

  test('taking a document down closes it for everyone who has it open', async ({ browser, request }) => {
    const admin = await account(request, 'Admin', ADMIN_EMAIL);
    const ana = await account(request, 'Ana');
    const ben = await account(request, 'Ben');
    const id = await newDoc(request, ana, 'To be removed');
    await share(request, ana, id, ben, 'editor');
    const a = await signedIn(browser, ana);
    const b = await signedIn(browser, ben);
    await openDoc(a.page, id);
    await openDoc(b.page, id);
    await editor(a.page).click();
    await a.page.keyboard.type('Soon gone.');

    const ad = await signedIn(browser, admin);
    await ad.page.goto('/#/admin');
    ad.page.once('dialog', (d) => void d.accept());
    await ad.page.getByPlaceholder('Document id').fill(id);
    await ad.page.getByRole('button', { name: 'Take down' }).click();
    for (const p of [a.page, b.page]) await expect(p.getByText('This document was deleted.')).toBeVisible({ timeout: 5000 });
    await ad.context.close();
    await a.context.close();
    await b.context.close();
  });
});
