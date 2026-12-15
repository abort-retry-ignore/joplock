'use strict';

const { expect } = require('@playwright/test');

// Admin credentials are read from the environment only — never hardcoded.
// The dev container (docker-compose.dev.yml / .env) provisions the admin
// account via JOPLOCK_ADMIN_EMAIL / JOPLOCK_ADMIN_PASSWORD, so tests use those
// by default. PLAYWRIGHT_* variables override them (e.g. for CI or a staging
// account). If none are set, login() fails loudly rather than silently trying
// a bogus credential.
const DEV_EMAIL =
	process.env.PLAYWRIGHT_ADMIN_EMAIL ||
	process.env.PLAYWRIGHT_EMAIL ||
	process.env.JOPLOCK_ADMIN_EMAIL ||
	'';
const DEV_PASSWORD =
	process.env.PLAYWRIGHT_ADMIN_PASSWORD ||
	process.env.PLAYWRIGHT_PASSWORD ||
	process.env.JOPLOCK_ADMIN_PASSWORD ||
	'';

function requireCredentials() {
	if (!DEV_EMAIL || !DEV_PASSWORD) {
		throw new Error(
			'Missing admin credentials. Set JOPLOCK_ADMIN_EMAIL/JOPLOCK_ADMIN_PASSWORD ' +
			'(as the dev container does) or PLAYWRIGHT_ADMIN_EMAIL/PLAYWRIGHT_ADMIN_PASSWORD. ' +
			'Credentials are never hardcoded in the test suite.',
		);
	}
}

const slug = prefix => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const desktopEditor = page => page.locator('#editor-panel #note-editor-form');

async function login(page) {
	requireCredentials();
	await page.goto('/login');
	await expect(page.getByRole('heading', { name: 'Joplock' })).toBeVisible();
	await page.getByPlaceholder('Email').fill(DEV_EMAIL);
	await page.locator('#login-password').fill(DEV_PASSWORD);
	await page.getByRole('button', { name: 'Login' }).click();
	await page.waitForURL(/\/$/);
	await expect(page.locator('body.app-shell')).toBeVisible();
}

function acceptDialogs(page) {
	page.on('dialog', dialog => dialog.accept());
}

async function waitForSaved(page) {
	await expect(page.locator('#editor-panel #autosave-status .autosave-ok, #mobile-editor-body #autosave-status .autosave-ok').first()).toHaveText('Saved', { timeout: 10000 });
	const mobileSaved = page.locator('#mobile-editor-status .autosave-ok');
	if (await mobileSaved.count()) {
		await expect(mobileSaved).toHaveText('Saved', { timeout: 10000 });
	}
}

async function setNoteBody(page, body) {
	// Notes can open in rich (TinyMCE) or markdown (CodeMirror) mode
	// depending on account/editor preference. Typing must go through
	// whichever editor is actually mounted — poking the hidden
	// #note-body textarea directly does NOT work reliably: TinyMCE owns
	// that element and will overwrite it with its own (unchanged)
	// content the next time it syncs, silently discarding the injected
	// text. Force markdown mode first so CodeMirror (which keeps
	// #note-body in sync on every edit) is always the one driving input.
	// The mobile shell hides the editor fragment's own MD toggle and shows the
	// header #mobile-md-toggle instead - click whichever is actually visible.
	const mdToggle = page.locator('#editor-panel #markdown-toggle:visible, #mobile-editor-body #markdown-toggle:visible, #mobile-md-toggle:visible').first();
	if (await mdToggle.count()) await mdToggle.click();
	const cmContent = page.locator('#editor-panel .cm-content, #mobile-editor-body .cm-content').first();
	await expect(cmContent).toBeVisible();
	await cmContent.click();
	await page.keyboard.press('Control+A');
	await page.keyboard.press('Delete');
	await page.keyboard.type(body);
}

async function setNoteTitle(page, title) {
	// The note-creation response can settle in two phases: right after the form
	// first appears, a follow-up swap re-renders the editor with server state
	// (title back to "Untitled note"), wiping an early injected title. Wait for
	// the swaps to land, then set the title and VERIFY it sticks, retrying if a
	// late swap clobbers it.
	const hiddenInput = page.locator('#editor-panel .editor-title-hidden, #mobile-editor-body .editor-title-hidden').first();
	const titleDiv = page.locator('#editor-panel .editor-title, #mobile-editor-body .editor-title').first();
	await page.waitForTimeout(1000);
	for (let attempt = 0; attempt < 8; attempt++) {
		await hiddenInput.evaluate((el, value) => {
			el.value = value;
			el.dispatchEvent(new Event('input', { bubbles: true }));
		}, title);
		if (await titleDiv.count()) {
			await titleDiv.evaluate((el, value) => {
				el.textContent = value;
				el.dispatchEvent(new Event('input', { bubbles: true }));
			}, title);
		}
		try {
			await expect(hiddenInput).toHaveValue(title, { timeout: 800 });
			return;
		} catch {
			// A late swap re-rendered the editor; set the title again.
		}
	}
	throw new Error(`setNoteTitle: title did not stick for ${JSON.stringify(title)}`);
}

async function createNotebook(page, title) {
	await page.locator('button[title="New notebook"]').click();
	await expect(page.locator('#new-folder-modal')).toBeVisible();
	await page.locator('#new-folder-title').fill(title);
	await page.locator('#new-folder-modal-form').evaluate(form => form.requestSubmit());
	await expect(page.locator('#new-folder-modal')).toBeHidden();
	await expect(page.locator('.nav-folder-title', { hasText: title })).toBeVisible();
}

async function deleteNotebook(page, folderName) {
	// If a nav-affecting action (empty trash, note move) ran just before, the
	// #nav-panel swap may still be settling and can transiently duplicate or
	// leave a stale folder row; retry the delete until the row is really gone.
	await page.waitForTimeout(1500);
	for (let attempt = 0; attempt < 3; attempt++) {
		const folderTitle = page.locator('#nav-panel .nav-folder-title', { hasText: folderName }).first();
		if (!(await folderTitle.count())) return;
		const row = folderTitle.locator('xpath=ancestor::div[contains(@class,"nav-folder-row")]').first();
		await row.click({ button: 'right' });
		await expect(page.locator('#folder-context-menu')).toBeVisible();
		await page.getByRole('button', { name: 'Delete notebook' }).click();
		try {
			await expect(page.locator('#nav-panel .nav-folder-title', { hasText: folderName })).toHaveCount(0, { timeout: 4000 });
			return;
		} catch {
			// Transient nav state (mid-swap duplicate); retry the delete.
		}
	}
	throw new Error(`deleteNotebook: folder still present after retries: ${folderName}`);
}

async function trashDesktopNote(page) {
	const deleteBtn = page.locator('#editor-panel .btn-danger').first();
	await expect(deleteBtn).toBeVisible();
	await deleteBtn.click();
	await expect(page.locator('.nav-folder[data-folder-id="de1e7ede1e7ede1e7ede1e7ede1e7ede"]')).toBeVisible();
}

async function createDesktopNote(page, folderName) {
	const button = page.locator(`.nav-folder[data-folder-title="${folderName}"] .nav-folder-add`).first();
	await expect(button).toBeVisible();
	// A note may already be open (resume last note). Waiting only for "an editor is visible" returned
	// before the new note's editor replaced it, so the next action hit the outgoing form (flaky:
	// depended on which note the account last had open). Wait for the new note, initialised.
	const before = await getActiveNoteId(page);
	await button.click();
	await expect(desktopEditor(page)).toBeVisible();
	await expect.poll(() => getActiveNoteId(page), { timeout: 15000 }).not.toBe(before);
	await expect(page.locator('#editor-panel #note-editor-form[data-editor-init="1"]')).toBeVisible();
}

async function openDesktopNote(page, noteTitle) {
	await page.getByRole('button', { name: noteTitle, exact: true }).click();
	await expect(desktopEditor(page)).toBeVisible();
	await expect(page.locator('#editor-panel .editor-title')).toContainText(noteTitle);
}

async function searchDesktop(page, query) {
	const search = page.locator('#nav-search');
	await search.fill(query);
	await search.press('Enter');
	await expect(page.locator('.nav-folder-title', { hasText: 'Search Results' })).toBeVisible();
}

async function openSettings(page) {
	await page.goto('/settings');
	await page.waitForURL(/\/settings/);
	await expect(page.getByRole('heading', { name: 'Joplock Settings' })).toBeVisible();
}

async function ensureMobileFoldersScreen(page) {
	await expect(page.locator('#mobile-app[aria-hidden="false"]')).toBeVisible();
	if (await page.locator('#mobile-editor-screen.mobile-screen-active').count()) {
		await page.locator('#mobile-editor-back').click();
	}
	if (await page.locator('#mobile-notes-screen.mobile-screen-active').count()) {
		await page.locator('#mobile-notes-screen .mobile-back-btn').click();
	}
	await expect(page.locator('#mobile-folders-screen.mobile-screen-active')).toBeVisible();
}

async function setUiMode(page, mode) {
	const result = await page.evaluate(async value => {
		const res = await fetch('/api/web/settings', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			credentials: 'same-origin',
			body: JSON.stringify({ uiMode: value }),
		});
		return res.status;
	}, mode);
	if (result !== 204) throw new Error(`setUiMode failed: ${result}`);
}

async function logout(page) {
	await page.goto('/logout');
	await expect(page.locator('#logout-login-link')).toBeVisible({ timeout: 15000 });
	await page.locator('#logout-login-link').click();
	await page.waitForURL(/\/login\?loggedOut=1/);
	await expect(page.getByRole('button', { name: 'Login' })).toBeVisible();
}

async function openMobileFolder(page, folderName) {
	await expect(page.locator('#mobile-app[aria-hidden="false"]')).toBeVisible();
	const row = page.locator('#mobile-folders-body .mobile-folder-row', { hasText: folderName }).first();
	await expect(row).toBeVisible();
	await row.click();
	await expect(page.locator('#mobile-notes-screen.mobile-screen-active')).toBeVisible();
	await expect(page.locator('#mobile-notes-title')).toContainText(folderName);
}

// Best-effort id of the note currently open in the editor (desktop or mobile),
// read from the editor form's hx-put target. Returns '' if none.
async function getActiveNoteId(page) {
	const form = page.locator('#editor-panel #note-editor-form, #mobile-editor-body #note-editor-form').first();
	if (!(await form.count())) return '';
	const hxPut = (await form.getAttribute('hx-put')) || '';
	const id = hxPut.split('/').pop() || '';
	return /^[0-9a-fA-F]{32}$/.test(id) ? id : '';
}

// Permanently remove test-created data so runs never leave notes/notebooks/
// resources in the shared Joplin DB. Best-effort: never throws, safe to call in
// a finally block even after a failed test. Requires an authenticated page.
//
// It deletes:
//   - every non-deleted note whose parent is one of `folders` (matched by name)
//     OR whose title matches one of `titlePrefixes`; each note is trashed then
//     permanently deleted (DELETE /fragments/notes/:id twice).
//   - the named `folders` themselves (DELETE /api/web/folders/:id).
//   - any resources left orphaned afterwards (admin cleanup).
//
// NOTE: deleting a notebook in the app moves its notes to "General" rather than
// removing them, which is why we purge the notes explicitly BEFORE the folders.
async function teardownTestData(page, { folders = [], folderPrefixes = [], titlePrefixes = [], noteIds = [] } = {}) {
	try {
		await page.evaluate(async ({ folderNames, folderPrefixes, prefixes, ids }) => {
			const j = async (url, opts) => {
				try {
					const res = await fetch(url, { credentials: 'same-origin', ...opts });
					const text = await res.text();
					try { return { status: res.status, data: JSON.parse(text) }; }
					catch { return { status: res.status, data: null }; }
				} catch { return { status: 0, data: null }; }
			};

			// Resolve target folders by exact name or name-prefix.
			const folderRes = await j('/api/web/folders');
			const allFolders = (folderRes.data && folderRes.data.items) || [];
			const targetFolderIds = new Set(
				allFolders
					.filter(f =>
						folderNames.includes(f.title) ||
						folderPrefixes.some(p => p && typeof f.title === 'string' && f.title.startsWith(p)),
					)
					.map(f => f.id),
			);

			// Find notes to purge: explicit ids, notes in a target folder, or
			// notes whose title matches a prefix.
			const headerRes = await j('/api/web/notes/headers');
			const notes = (headerRes.data && headerRes.data.items) || [];
			const doomed = new Set(ids || []);
			for (const n of notes) {
				if (doomed.has(n.id)) continue;
				if ((n.parentId && targetFolderIds.has(n.parentId)) ||
					prefixes.some(p => p && typeof n.title === 'string' && n.title.startsWith(p))) {
					doomed.add(n.id);
				}
			}

			// Trash then permanently delete each note (DELETE twice).
			for (const id of doomed) {
				await j('/fragments/notes/' + encodeURIComponent(id), { method: 'DELETE' });
				await j('/fragments/notes/' + encodeURIComponent(id), { method: 'DELETE' });
			}

			// Purge anything else already sitting in Trash from this run.
			await j('/fragments/trash/empty', { method: 'POST' });

			// Delete the test folders.
			for (const id of targetFolderIds) {
				await j('/api/web/folders/' + encodeURIComponent(id), { method: 'DELETE' });
			}

			// Remove now-orphaned resources (uploaded images/files).
			await j('/admin/orphaned-resources/cleanup', { method: 'POST' });
		}, { folderNames: folders, folderPrefixes, prefixes: titlePrefixes, ids: noteIds });
	} catch {
		// best-effort cleanup — never fail a test because teardown hiccuped
	}
}

async function loginAs(page, email, password) {
	await page.goto('/login');
	await expect(page.getByRole('heading', { name: 'Joplock' })).toBeVisible();
	await page.getByPlaceholder('Email').fill(email);
	await page.locator('#login-password').fill(password);
	await page.getByRole('button', { name: 'Login' }).click();
	await page.waitForURL(/\/$/);
	await expect(page.locator('body.app-shell')).toBeVisible();
}

const SHARE_OWNER_EMAIL = 'share-owner@joplock.test';
const SHARE_OWNER_PASSWORD = 'ShareOwner1!';
const SHARE_READER_EMAIL = 'share-reader@joplock.test';
const SHARE_READER_PASSWORD = 'ShareReader1!';

async function createUserViaAdmin(page, { email, password, fullName = '' }) {
	// Must already be logged in as admin. Navigates to admin tab and POSTs.
	await page.goto('/settings?tab=admin');
	await page.waitForURL(/\/settings/);
	// POST to /admin/users via API request context (shares cookies with page).
	await page.request.post('/admin/users', {
		form: { email, fullName, password },
		// maxRedirects: follow redirect is fine — we don't parse the response.
	});
	// Brief settle for redirect/creation to complete.
	await page.waitForTimeout(400);
}

async function ensureShareTestUsers(page) {
	// Creates the share-reader test user. Admin is already logged in as owner.
	// If the user already exists, the admin route redirects with an error
	// parameter, which is harmless.
	await createUserViaAdmin(page, {
		email: SHARE_READER_EMAIL,
		password: SHARE_READER_PASSWORD,
	});
}

async function openShareModalForNotebook(page, folderTitle) {
	const folder = page.locator(`.nav-folder[data-folder-title="${folderTitle}"]`).first();
	await folder.locator('.nav-folder-row').first().click({ button: 'right' });
	await expect(page.locator('#folder-context-menu')).toBeVisible();
	// Button inside the context menu has class folder-context-item and
	// calls openShareForFolderFromMenu().
	await page.locator('#folder-context-menu button.folder-context-item:has-text("Share")').click();
	await expect(page.locator('#share-modal')).toBeVisible({ timeout: 10000 });
}

async function shareNotebookWithEmail(page, folderTitle, email) {
	await openShareModalForNotebook(page, folderTitle);
	await page.locator('#share-invite-email').fill(email);
	await page.locator('#share-invite-btn').click();
	await expect(page.locator('.share-person-email', { hasText: email })).toBeVisible({ timeout: 15000 });
}

// An invitation waits for the recipient's answer: the banner at the top of the
// notebook list opens the inbox, where they accept it.
async function acceptShareInvitation(page, folderTitle) {
	const banner = page.locator('#nav-panel .share-inbox-banner');
	await expect(banner).toBeVisible({ timeout: 15000 });
	await banner.click();
	const item = shareInvitationItem(page, folderTitle);
	await expect(item).toBeVisible({ timeout: 10000 });
	await item.locator('.share-inbox-accept').click();
	await expect(item).toBeHidden({ timeout: 10000 });
}

function shareInvitationItem(page, folderTitle) {
	return page.locator('#share-inbox-modal .share-inbox-item', { has: page.locator('.share-inbox-notebook', { hasText: folderTitle }) });
}

async function closeShareDialog(page) {
	await page.locator('#share-modal button:has-text("Close")').click();
	await expect(page.locator('#share-modal')).toBeHidden({ timeout: 5000 });
}

async function leaveSharedNotebook(page, folderTitle) {
	await openShareModalForNotebook(page, folderTitle);
	await page.locator('#share-leave-btn').click();
	await page.waitForTimeout(500);
	await expect(page.locator('#share-modal')).toBeHidden({ timeout: 5000 });
}

async function verifyEditorReadOnly(page) {
	await expect(page.locator('[data-share-readonly="1"]')).toBeVisible({ timeout: 5000 });
	const title = page.locator('.editor-title');
	await expect(title).toHaveAttribute('contenteditable', 'false');
}

async function verifyEditorEditable(page) {
	const form = page.locator('#note-editor-form');
	await expect(form).not.toHaveAttribute('data-share-readonly', '1', { timeout: 5000 });
	const title = page.locator('.editor-title');
	await expect(title).toHaveAttribute('contenteditable', 'true');
}

async function toggleShareCanWrite(page, email, checked) {
	const row = page.locator('.share-person-row', { has: page.locator('.share-person-email', { hasText: email }) });
	const cb = row.locator('.share-can-write-cb');
	if (checked) {
		if (!(await cb.isChecked())) await cb.check();
	} else {
		if (await cb.isChecked()) await cb.uncheck();
	}
	await page.waitForTimeout(300);
}

async function removeShareUserFromModal(page, email) {
	const row = page.locator('.share-person-row', { has: page.locator('.share-person-email', { hasText: email }) });
	await row.locator('button:has-text("Remove")').click();
	await expect(row).toBeHidden({ timeout: 5000 });
}

async function stopSharingNotebookFromModal(page) {
	await expect(page.locator('#share-stop-btn')).toBeVisible({ timeout: 15000 });
	await page.locator('#share-stop-btn').click();
	await page.waitForTimeout(500);
}

module.exports = {
	acceptDialogs,
	ADMIN_EMAIL: DEV_EMAIL,
	ADMIN_PASSWORD: DEV_PASSWORD,
	hasAdminCredentials: () => !!(DEV_EMAIL && DEV_PASSWORD),
	acceptShareInvitation,
	shareInvitationItem,
	createDesktopNote,
	createNotebook,
	createUserViaAdmin,
	deleteNotebook,
	ensureShareTestUsers,
	login,
	loginAs,
	logout,
	ensureMobileFoldersScreen,
	openDesktopNote,
	openMobileFolder,
	openSettings,
	openShareModalForNotebook,
	getActiveNoteId,
	searchDesktop,
	setNoteBody,
	setNoteTitle,
	setUiMode,
	SHARE_OWNER_EMAIL,
	SHARE_OWNER_PASSWORD,
	SHARE_READER_EMAIL,
	SHARE_READER_PASSWORD,
	shareNotebookWithEmail,
	closeShareDialog,
	leaveSharedNotebook,
	verifyEditorReadOnly,
	verifyEditorEditable,
	toggleShareCanWrite,
	removeShareUserFromModal,
	stopSharingNotebookFromModal,
	slug,
	teardownTestData,
	trashDesktopNote,
	waitForSaved,
};
