'use strict';

const { NOTE_PAGE_SIZE, VIRTUAL_ALL_NOTES_ID, VIRTUAL_TRASH_ID } = require('../items/itemService');
const {
	parseBody, TRASH_FOLDER_ID, ALL_NOTES_FOLDER_ID, selectedFolderForNav,
	mapNavNotes, nextConflictCopyTitle, navPanelOob, rebuildNavOob, assertVaultNoteBodyEncrypted,
	assertShareWriteAccess,
	decodePathSegment,
} = require('./_helpers');
const {
	resolveItemShareAccess, resolveFolderShareState, assertCanWrite, assertOwnerForDestructive, deriveShareFieldsForMove,
} = require('../items/shareAccess');
const { pendingInvitations } = require('./shares');
const templates = require('../templates');

const editorPanelOob = html => `<div id="editor-panel" hx-swap-oob="innerHTML">${html}</div>`;
const editorEmpty = () => editorPanelOob('<div class="editor-empty">Select a note</div>');

const createdNoteFallback = (created, parentId, title = 'Untitled note', body = '') => ({
	id: created && created.id ? created.id : '',
	title,
	body,
	parentId,
	createdTime: Date.now(),
	updatedTime: Date.now(),
	deletedTime: 0,
});

const handle = async (url, request, response, ctx) => {
	const { sendHtml, authenticatedUser, itemService, itemWriteService, folderOps,
		historyService, upstreamRequestContext, navData, userSettings, saveLastNoteState,
		plainNoteTitle, vaultService, database } = ctx;

	// Helper: enrich a note with vault info from its parent folder
	const enrichNoteWithVault = async (userId, note, folders) => {
		if (!note || !vaultService) return note;
		const vault = await vaultService.getVaultByFolderId(userId, note.parentId).catch(() => null);
		if (!vault) return note;
		const folder = (folders || []).find(f => f.id === note.parentId);
		return {
			...note,
			inVault: true,
			// Notes inside a vault folder must be treated as vault-protected even if an
			// older plaintext body still exists. Client code will either prompt for unlock
			// or, if the vault is already unlocked, immediately encrypt and save it.
			isEncrypted: true,
			vaultId: vault.folderId,
			vaultTitle: folder ? folder.title : '',
		};
	};

	const markNotesInVaults = async (userId, notes) => {
		if (!vaultService || !notes || !notes.length) return notes;
		const vaultFolderIds = await vaultService.getVaultFolderIdSet(userId).catch(() => new Set());
		if (!vaultFolderIds.size) return notes;
		return notes.map(note => vaultFolderIds.has(note.parentId) ? { ...note, inVault: true } : note);
	};

	// GET /fragments/shares/inbox
	if (url.pathname === '/fragments/shares/inbox' && request.method === 'GET') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="empty-hint">Session expired.</div>'); return true; }
			sendHtml(response, 200, templates.shareInboxModal(await pendingInvitations(database, itemService, auth.user.id)));
		} catch (error) {
			sendHtml(response, error.statusCode || 500, `<div class="empty-hint">Error: ${templates.escapeHtml(error.message || `${error}`)}</div>`);
		}
		return true;
	}

	// GET /fragments/shares/inbox-banner — fills the slot at the top of the notebook
	// list (desktop nav and mobile folders): a banner while invitations wait, else nothing.
	if (url.pathname === '/fragments/shares/inbox-banner' && request.method === 'GET') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 200, ''); return true; }
			sendHtml(response, 200, templates.shareInboxBanner(await pendingInvitations(database, itemService, auth.user.id)));
		} catch {
			sendHtml(response, 200, ''); // a banner is never worth an error in the notebook list
		}
		return true;
	}

	// GET /fragments/shares/:notebookId
	if (url.pathname.startsWith('/fragments/shares/') && request.method === 'GET') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="empty-hint">Session expired.</div>'); return true; }
			const notebookId = decodePathSegment(url.pathname.slice('/fragments/shares/'.length).split('/')[0] || '');
			if (!notebookId || notebookId === 'inbox') {
				sendHtml(response, 400, '<div class="empty-hint">Notebook id required.</div>');
				return true;
			}
			const folder = await itemService.folderByUserIdAndJopId(auth.user.id, notebookId);
			if (!folder) {
				sendHtml(response, 404, '<div class="empty-hint">Notebook not found.</div>');
				return true;
			}
			const isOwner = !folder.ownerId || folder.ownerId === auth.user.id;
			let shareId = '';
			if (!isOwner && itemService.database) {
				const r = await itemService.database.query(
					`SELECT su.share_id FROM share_users su WHERE su.user_id = $1 AND su.status = 1 AND su.share_id = $2 LIMIT 1`,
					[auth.user.id, folder.shareId || ''],
				).catch(() => ({ rows: [] }));
				if (r.rows && r.rows[0]) shareId = r.rows[0].share_id;
			}
			if (vaultService) {
				const vault = await vaultService.getVaultByFolderId(auth.user.id, notebookId).catch(() => null);
				if (vault) {
					sendHtml(response, 400, '<div class="empty-hint">Vault notebooks cannot be shared.</div>');
					return true;
				}
			}
			let nested = false;
			if (isOwner) {
				const eligibility = await folderOps.shareEligibility({ user: auth.user, folderId: notebookId });
				if (eligibility.containsVault) {
					sendHtml(response, 400, '<div class="empty-hint">Notebooks containing a vault cannot be shared.</div>');
					return true;
				}
				if (eligibility.insideShare) {
					sendHtml(response, 400, '<div class="empty-hint">This notebook is inside a shared notebook, so it is already shared with it. Share settings belong to the top-level notebook.</div>');
					return true;
				}
				nested = eligibility.nested;
			}
			sendHtml(response, 200, templates.shareDialog(notebookId, folder.title || 'Untitled', isOwner, shareId, nested));
		} catch (error) {
			sendHtml(response, error.statusCode || 500, `<div class="empty-hint">Error: ${templates.escapeHtml(error.message || `${error}`)}</div>`);
		}
		return true;
	}

	// GET /fragments/folder-options — <option> list of notebooks for the move /
	// new-notebook pickers. ?exclude=<id> greys out that notebook and its
	// descendants (a notebook cannot be moved under itself); ?selected=<id>.
	if (url.pathname === '/fragments/folder-options' && request.method === 'GET') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="empty-hint">Session expired.</div>'); return true; }
			const entries = await folderOps.pickerEntries({ user: auth.user, excludeId: url.searchParams.get('exclude') || '' });
			sendHtml(response, 200, templates.folderPickerOptions(entries, { selectedId: url.searchParams.get('selected') || '' }));
		} catch (error) {
			sendHtml(response, error.statusCode || 500, `<div class="empty-hint">Error: ${templates.escapeHtml(error.message || `${error}`)}</div>`);
		}
		return true;
	}

	// POST /fragments/folders
	if (url.pathname === '/fragments/folders' && request.method === 'POST') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="empty-hint">Session expired.</div>'); return true; }
			const body = await parseBody(request);
			const title = `${body.title || ''}`.trim();
			if (!title) { sendHtml(response, 400, '<div class="empty-hint">Folder title is required.</div>'); return true; }
			await folderOps.createFolder({ user: auth.user, title, parentId: body.parentId || '', requestContext: upstreamRequestContext(request) });
			const { folders: fFolders, counts: fCounts } = await navData(auth.user.id);
			sendHtml(response, 200, templates.navigationFragment(fFolders, fCounts, '', '') + templates.folderSelectOob(fFolders));
		} catch (error) {
			sendHtml(response, error.statusCode || 500, `<div class="empty-hint">Error: ${templates.escapeHtml(error.message || `${error}`)}</div>`);
		}
		return true;
	}

	// DELETE /fragments/folders/:id
	if (url.pathname.startsWith('/fragments/folders/') && request.method === 'DELETE') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="empty-hint">Session expired.</div>'); return true; }
			const folderId = decodePathSegment(url.pathname.slice('/fragments/folders/'.length));
			await folderOps.deleteFolder({ user: auth.user, folderId, requestContext: upstreamRequestContext(request) });
			const { folders: dfFolders, counts: dfCounts } = await navData(auth.user.id);
			sendHtml(response, 200, templates.navigationFragment(dfFolders, dfCounts, '', '') + templates.folderSelectOob(dfFolders));
		} catch (error) {
			sendHtml(response, error.statusCode || 500, `<div class="empty-hint">Error: ${templates.escapeHtml(error.message || `${error}`)}</div>`);
		}
		return true;
	}

	// PUT /fragments/folders/:id
	if (url.pathname.startsWith('/fragments/folders/') && request.method === 'PUT') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="empty-hint">Session expired.</div>'); return true; }
			const folderId = decodePathSegment(url.pathname.slice('/fragments/folders/'.length));
			const body = await parseBody(request);
			const hasTitle = Object.prototype.hasOwnProperty.call(body, 'title');
			const hasParent = Object.prototype.hasOwnProperty.call(body, 'parentId');
			const title = `${body.title || ''}`.trim();
			if (!folderId) { sendHtml(response, 404, '<div class="empty-hint">Folder not found.</div>'); return true; }
			if ((hasTitle || !hasParent) && !title) { sendHtml(response, 400, '<div class="empty-hint">Folder title is required.</div>'); return true; }
			const existingFolder = await itemService.folderByUserIdAndJopId(auth.user.id, folderId);
			if (!existingFolder) { sendHtml(response, 404, '<div class="empty-hint">Folder not found.</div>'); return true; }
			if (hasParent) {
				// Move (optionally with a rename in the same write).
				await folderOps.moveFolder({ user: auth.user, folderId, targetParentId: body.parentId || '', title: hasTitle ? title : undefined, requestContext: upstreamRequestContext(request) });
			} else {
				await itemWriteService.updateFolder(auth.user.sessionId, existingFolder, { title }, upstreamRequestContext(request));
			}
			const { folders: ufFolders, counts: ufCounts } = await navData(auth.user.id);
			sendHtml(response, 200, templates.navigationFragment(ufFolders, ufCounts, folderId, '') + templates.folderSelectOob(ufFolders));
		} catch (error) {
			sendHtml(response, error.statusCode || 500, `<div class="empty-hint">Error: ${templates.escapeHtml(error.message || `${error}`)}</div>`);
		}
		return true;
	}

	// GET /fragments/nav
	if (url.pathname === '/fragments/nav' && request.method === 'GET') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="empty-hint">Session expired.</div>'); return true; }
			const rawQuery = url.searchParams.get('q') || '';
			const query = rawQuery.trim();
			const data = await navData(auth.user.id);
			const notesOrCounts = query ? mapNavNotes(await itemService.searchNotes(auth.user.id, query)) : data.counts;
			// /fragments/nav returns the fragment directly (not OOB), so use navigationFragment
			// ?folderId= highlights (and opens the path to) a notebook, e.g. one that was
			// just moved; ?withSelect=1 also refreshes the open note's notebook <select>.
			const selectedFolder = url.searchParams.get('folderId') || '';
			const selectRefresh = url.searchParams.get('withSelect') === '1' ? templates.folderSelectOob(data.folders) : '';
			sendHtml(response, 200, templates.navigationFragment(data.folders, notesOrCounts, selectedFolder, '', rawQuery) + selectRefresh);
		} catch (error) {
			sendHtml(response, 500, `<div class="empty-hint">Error: ${templates.escapeHtml(error.message || `${error}`)}</div>`);
		}
		return true;
	}

	// GET /fragments/folder-notes
	if (url.pathname === '/fragments/folder-notes' && request.method === 'GET') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="empty-hint">Session expired.</div>'); return true; }
			const folderId = url.searchParams.get('folderId') || '__all__';
			const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
			const selectedNoteId = url.searchParams.get('selectedNoteId') || '';
			const normalizedFolderId = (folderId === ALL_NOTES_FOLDER_ID) ? VIRTUAL_ALL_NOTES_ID : (folderId === TRASH_FOLDER_ID ? VIRTUAL_TRASH_ID : folderId);
			const notes = await itemService.noteHeadersByFolder(auth.user.id, normalizedFolderId, NOTE_PAGE_SIZE, offset);
			const enrichedNotes = await markNotesInVaults(auth.user.id, notes);
			const counts = await itemService.folderNoteCountsByUserId(auth.user.id);
			const virtualId = normalizedFolderId === VIRTUAL_ALL_NOTES_ID ? VIRTUAL_ALL_NOTES_ID : (normalizedFolderId === VIRTUAL_TRASH_ID ? VIRTUAL_TRASH_ID : normalizedFolderId);
			const totalCount = counts.get(virtualId) || counts.get(normalizedFolderId) || 0;
			const hasMore = offset + notes.length < totalCount;
			const contextFolderId = normalizedFolderId === VIRTUAL_ALL_NOTES_ID ? VIRTUAL_ALL_NOTES_ID : normalizedFolderId;
			sendHtml(response, 200, templates.folderNotesPageFragment(enrichedNotes, contextFolderId, selectedNoteId, hasMore, offset + notes.length, totalCount));
		} catch (error) {
			sendHtml(response, 500, `<div class="empty-hint">Error: ${templates.escapeHtml(error.message || `${error}`)}</div>`);
		}
		return true;
	}

	// POST /fragments/notes
	if (url.pathname === '/fragments/notes' && request.method === 'POST') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="empty-hint">Session expired.</div>'); return true; }
			const body = await parseBody(request);
			const parentId = `${body.parentId || ''}`;
			const currentFolderId = `${body.currentFolderId || parentId || ''}`;
			if (!parentId) { sendHtml(response, 400, '<div class="empty-hint">Select a folder first.</div>'); return true; }
			const parentState = await resolveFolderShareState(itemService, auth.user.id, parentId);
			if (parentState && parentState.shareId && !parentState.isOwner) {
				sendHtml(response, 403, '<div class="empty-hint">Shared items are read-only</div>');
				return true;
			}
			const shareFields = parentState ? deriveShareFieldsForMove(parentState.folder) : { shareId: '', isShared: false };
			const created = await itemWriteService.createNote(auth.user.sessionId, {
				title: plainNoteTitle(body.title),
				body: '',
				parentId,
				...shareFields,
			}, upstreamRequestContext(request));
			const [{ folders, counts }, rawNote] = await Promise.all([
				navData(auth.user.id),
				itemService.noteByUserIdAndJopId(auth.user.id, created.id),
			]);
			const note = rawNote
				? await enrichNoteWithVault(auth.user.id, rawNote, folders)
				: createdNoteFallback(created, parentId, plainNoteTitle(body.title));
			// Override parentId: DB may not reflect it yet due to Joplin Server async processing
			if (note && parentId) note.parentId = parentId;
			const selFolder = selectedFolderForNav(currentFolderId);
			sendHtml(response, 200,
				`${templates.navigationFragment(folders, counts, selFolder, created.id, '', selFolder)}` +
				editorPanelOob(templates.editorFragment(note, folders, selFolder, auth.user.id))
			);
		} catch (error) {
			sendHtml(response, error.statusCode || 500, `<div class="empty-hint">Error: ${templates.escapeHtml(error.message || `${error}`)}</div>`);
		}
		return true;
	}

	// POST /fragments/notes/in-general
	if (url.pathname === '/fragments/notes/in-general' && request.method === 'POST') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="empty-hint">Session expired.</div>'); return true; }
			const folders = await itemService.foldersByUserId(auth.user.id);
			let general = folders.find(f => !f.deletedTime && f.title === 'General');
			if (!general) {
				const created = await itemWriteService.createFolder(auth.user.sessionId, { title: 'General', parentId: '' }, upstreamRequestContext(request));
				general = { id: created.id, title: 'General' };
			}
			const parentState = { folder: general, shareId: general.shareId || '', isShared: !!(general.isShared || general.shareId), isOwner: !general.ownerId || general.ownerId === auth.user.id };
			const shareFields = deriveShareFieldsForMove(general);
			const created = await itemWriteService.createNote(auth.user.sessionId, {
				title: 'Untitled note',
				body: '',
				parentId: general.id,
				...shareFields,
			}, upstreamRequestContext(request));
			const [{ folders: navFolders, counts }, rawNote] = await Promise.all([
				navData(auth.user.id),
				itemService.noteByUserIdAndJopId(auth.user.id, created.id),
			]);
			const note = rawNote
				? await enrichNoteWithVault(auth.user.id, rawNote, navFolders)
				: createdNoteFallback(created, general.id, 'Untitled note');
			// Override parentId: DB may not reflect it yet due to Joplin Server async processing
			if (note) note.parentId = general.id;
			const selFolder = selectedFolderForNav(general.id);
			sendHtml(response, 200,
				`${templates.navigationFragment(navFolders, counts, selFolder, created.id, '', selFolder)}` +
				editorPanelOob(templates.editorFragment(note, navFolders, selFolder, auth.user.id))
			);
		} catch (error) {
			sendHtml(response, error.statusCode || 500, `<div class="empty-hint">Error: ${templates.escapeHtml(error.message || `${error}`)}</div>`);
		}
		return true;
	}

	// DELETE /fragments/notes/:id (not /fragments/editor/)
	if (url.pathname.startsWith('/fragments/notes/') && !url.pathname.startsWith('/fragments/editor/') && request.method === 'DELETE') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="empty-hint">Session expired.</div>'); return true; }
			const noteId = decodePathSegment(url.pathname.slice('/fragments/notes/'.length));
			let existing = await itemService.noteByUserIdAndJopId(auth.user.id, noteId);
			if (!existing) existing = await itemService.noteByUserIdAndJopId(auth.user.id, noteId, { deleted: 'only' });
			if (!existing) { sendHtml(response, 404, '<div class="empty-hint">Note not found.</div>'); return true; }
			let access = await resolveItemShareAccess(itemService, auth.user.id, noteId, { deleted: 'all' });
			if (!access) access = await resolveItemShareAccess(itemService, auth.user.id, noteId, { deleted: 'only' });
			assertOwnerForDestructive(access);
			if (existing.deletedTime) {
				await itemWriteService.deleteNote(auth.user.sessionId, noteId, upstreamRequestContext(request));
			} else {
				await itemWriteService.trashNote(auth.user.sessionId, existing, upstreamRequestContext(request));
			}
			const { folders, counts } = await navData(auth.user.id);
			sendHtml(response, 200,
				templates.navigationFragment(folders, counts, TRASH_FOLDER_ID, '') +
				editorEmpty()
			);
		} catch (error) {
			sendHtml(response, error.statusCode || 500, `<div class="empty-hint">Error: ${templates.escapeHtml(error.message || `${error}`)}</div>`);
		}
		return true;
	}

	// POST /fragments/notes/:id/restore
	if (url.pathname.startsWith('/fragments/notes/') && url.pathname.endsWith('/restore') && request.method === 'POST') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="empty-hint">Session expired.</div>'); return true; }
			const noteId = decodePathSegment(url.pathname.slice('/fragments/notes/'.length, -'/restore'.length));
			const [existing, folders] = await Promise.all([
				itemService.noteByUserIdAndJopId(auth.user.id, noteId, { deleted: 'only' }),
				itemService.foldersByUserId(auth.user.id),
			]);
			if (!existing) { sendHtml(response, 404, '<div class="empty-hint">Note not found.</div>'); return true; }
			// The note being restored is in the trash: resolve access against trashed notes,
			// otherwise this lookup never finds it and every restore answers 404.
			const access = await resolveItemShareAccess(itemService, auth.user.id, noteId, { deleted: 'only' });
			assertOwnerForDestructive(access);
			let restoreParentId = existing.parentId;
			if (!folders.find(f => f.id === restoreParentId)) {
				if (folders.length) {
					restoreParentId = folders[0].id;
				} else {
					const createdFolder = await itemWriteService.createFolder(auth.user.sessionId, { title: 'Restored items', parentId: '' }, upstreamRequestContext(request));
					restoreParentId = createdFolder.id;
				}
			}
			await itemWriteService.restoreNote(auth.user.sessionId, existing, restoreParentId, upstreamRequestContext(request));
			const [{ folders: navFolders, counts }, restoredNote] = await Promise.all([
				navData(auth.user.id),
				itemService.noteByUserIdAndJopId(auth.user.id, noteId),
			]);
			sendHtml(response, 200,
				`${templates.navigationFragment(navFolders, counts, restoreParentId, noteId, '', restoreParentId)}` +
				editorPanelOob(templates.editorFragment(restoredNote, navFolders, restoreParentId, auth.user.id))
			);
		} catch (error) {
			sendHtml(response, error.statusCode || 500, `<div class="empty-hint">Error: ${templates.escapeHtml(error.message || `${error}`)}</div>`);
		}
		return true;
	}

	// POST /fragments/trash/empty
	if (url.pathname === '/fragments/trash/empty' && request.method === 'POST') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="empty-hint">Session expired.</div>'); return true; }
			const trashedNotes = await itemService.noteHeadersByUserId(auth.user.id, { deleted: 'only' });
			for (const note of trashedNotes) {
				await itemWriteService.deleteNote(auth.user.sessionId, note.id, upstreamRequestContext(request));
			}
			const { folders, counts } = await navData(auth.user.id);
			sendHtml(response, 200,
				templates.navigationFragment(folders, counts, '', '') +
				editorEmpty()
			);
		} catch (error) {
			sendHtml(response, error.statusCode || 500, `<div class="empty-hint">Error: ${templates.escapeHtml(error.message || `${error}`)}</div>`);
		}
		return true;
	}

	// POST /fragments/preview
	if (url.pathname === '/fragments/preview' && request.method === 'POST') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div>Session expired</div>'); return true; }
			const body = await parseBody(request);
			sendHtml(response, 200, templates.renderMarkdown(body.body || ''));
		} catch {
			sendHtml(response, 500, '<div>Preview error</div>');
		}
		return true;
	}

	// GET /fragments/search
	if (url.pathname === '/fragments/search' && request.method === 'GET') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="empty-hint">Session expired.</div>'); return true; }
			const query = url.searchParams.get('q') || '';
			if (!query.trim()) { sendHtml(response, 200, ''); return true; }
			const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
			const notes = await itemService.searchNotes(auth.user.id, query, 50, offset);
			const enrichedNotes = await markNotesInVaults(auth.user.id, notes);
			const hasMore = notes.length === 50;
			sendHtml(response, 200, templates.searchResultsFragment(enrichedNotes, hasMore, offset + notes.length, query));
		} catch {
			sendHtml(response, 500, '<div class="empty-hint">Search error</div>');
		}
		return true;
	}

	// GET /fragments/editor/:id
	if (url.pathname.startsWith('/fragments/editor/') && request.method === 'GET') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<div class="editor-empty">Session expired.</div>'); return true; }
			const noteId = decodePathSegment(url.pathname.slice('/fragments/editor/'.length));
			const currentFolderId = url.searchParams.get('currentFolderId') || '';
			const currentSettings = await userSettings(auth.user.id);
			const [note, folders, vaultFolderIds] = await Promise.all([
				itemService.noteByUserIdAndJopId(auth.user.id, noteId, { deleted: 'all' }),
				itemService.foldersByUserId(auth.user.id),
				vaultService ? vaultService.getVaultFolderIdSet(auth.user.id).catch(() => new Set()) : Promise.resolve(new Set()),
			]);
			if (!note) { sendHtml(response, 404, '<div class="editor-empty">Note not found.</div>'); return true; }
			const enrichedFolders = folders.map(f => ({ ...f, isVault: vaultFolderIds.has(f.id) }));
			const enrichedNote = await enrichNoteWithVault(auth.user.id, note, enrichedFolders);
			let canWrite = true;
			if (note.shareId && note.ownerId && note.ownerId !== auth.user.id && itemService.database) {
				const su = await itemService.database.query(
					`SELECT can_write FROM share_users WHERE share_id = $1 AND user_id = $2 AND status = 1 LIMIT 1`,
					[note.shareId, auth.user.id],
				).catch(() => ({ rows: [] }));
				if (su.rows && su.rows[0]) canWrite = !!(Number(su.rows[0].can_write));
			}
			await saveLastNoteState(auth.user.id, currentSettings, note.id, currentFolderId || note.parentId);
			const uiMode = (currentSettings && currentSettings.uiMode) || 'auto';
			const mobileRequested = uiMode === 'mobile' || request.headers['hx-target'] === 'mobile-editor-body';
			sendHtml(response, 200, mobileRequested
				? templates.mobileEditorFragment(enrichedNote, enrichedFolders, currentFolderId || note.parentId, auth.user.id, canWrite)
				: templates.editorFragment(enrichedNote, enrichedFolders, currentFolderId || note.parentId, auth.user.id, canWrite));
		} catch (error) {
			sendHtml(response, error.statusCode || 500, '<div class="editor-empty">Error</div>');
		}
		return true;
	}

	// PUT /fragments/editor/:id
	if (url.pathname.startsWith('/fragments/editor/') && request.method === 'PUT') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendHtml(response, 401, '<span class="autosave-error">Session expired</span>'); return true; }
			const noteId = decodePathSegment(url.pathname.slice('/fragments/editor/'.length));
			const body = await parseBody(request);
			const currentSettings = await userSettings(auth.user.id);
			const baseUpdatedTime = Number(body.baseUpdatedTime || 0);
			const forceSave = `${body.forceSave || ''}` === '1';
			const createCopy = `${body.createCopy || ''}` === '1';
			let existing = await itemService.noteByUserIdAndJopId(auth.user.id, noteId);
			if (!existing) existing = await itemService.noteByUserIdAndJopId(auth.user.id, noteId, { deleted: 'only' });
			if (!existing) { sendHtml(response, 404, '<span class="autosave-error">Note not found</span>'); return true; }
			const access = await resolveItemShareAccess(itemService, auth.user.id, noteId);
			assertCanWrite(access);
			const parentChanged = (body.parentId !== undefined && `${body.parentId || ''}` !== `${existing.parentId || ''}`);
			if (parentChanged) assertOwnerForDestructive(access);
			const currentFolderId = `${body.currentFolderId || body.parentId || existing.parentId || ''}`;
			if (createCopy) {
				const parentFolderId = body.parentId || existing.parentId || '';
				// A copied vault body would be ciphertext bound to the source
				// note id. Reusing it under a new id defeats that binding; copying
				// unlocked DOM content would instead create a plaintext duplicate.
				// Neither is safe, even when the destination is same vault.
				if (vaultService) {
					const srcVault = await vaultService.getVaultByFolderId(auth.user.id, existing.parentId).catch(() => null);
					if (srcVault) {
						sendHtml(response, 400, '<span class="autosave-error">Cannot create a copy of a vault note</span>');
						return true;
					}
				}
				await assertVaultNoteBodyEncrypted(vaultService, auth.user.id, existing.parentId, parentFolderId, body.body);
				const [{ folders, counts }, siblingNotes] = await Promise.all([
					navData(auth.user.id),
					itemService.noteHeadersByFolder(auth.user.id, parentFolderId || '__all__', 500, 0),
				]);
				const copyTitle = nextConflictCopyTitle(plainNoteTitle(body.title), siblingNotes.map(n => n.title));
				const targetState = await resolveFolderShareState(itemService, auth.user.id, parentFolderId);
				const copyShareFields = targetState ? deriveShareFieldsForMove(targetState.folder) : { shareId: '', isShared: false };
				const created = await itemWriteService.createNote(auth.user.sessionId, {
					title: copyTitle,
					body: body.body,
					parentId: parentFolderId,
					...copyShareFields,
				}, upstreamRequestContext(request));
				const rawCreatedNote = await itemService.noteByUserIdAndJopId(auth.user.id, created.id);
				const createdNote = rawCreatedNote
					? await enrichNoteWithVault(auth.user.id, rawCreatedNote, folders)
					: createdNoteFallback(created, parentFolderId, copyTitle, body.body);
				// Override parentId: DB may not reflect it yet due to Joplin Server async processing
				if (createdNote && parentFolderId) createdNote.parentId = parentFolderId;
				await saveLastNoteState(auth.user.id, currentSettings, created.id, currentFolderId || (createdNote && createdNote.parentId) || parentFolderId);
				const selFolder = selectedFolderForNav(currentFolderId);
				sendHtml(response, 200,
					`${templates.autosaveStatusFragment()}` +
					navPanelOob(templates.navigationFragment(folders, counts, selFolder, created.id, '', selFolder)) +
					editorPanelOob(templates.editorFragment(createdNote, folders, selFolder, auth.user.id))
				);
				return true;
			}
			if (!forceSave && baseUpdatedTime && Number(existing.updatedTime || 0) !== baseUpdatedTime) {
				// Set a header so the client can distinguish a conflict from a real save success.
				// The HTTP status stays 200 to keep htmx's swap into #autosave-status working.
				// Vault bodies are bound to their note id, so they cannot safely use
				// Create copy (the route also enforces this for crafted requests).
				const sourceVault = vaultService
					? await vaultService.getVaultByFolderId(auth.user.id, existing.parentId).catch(() => null)
					: null;
				response.setHeader('X-Note-Conflict', '1');
				response.setHeader('X-Note-Updated-Time', String(existing.updatedTime || 0));
				sendHtml(response, 200, templates.autosaveConflictFragment(noteId, !sourceVault));
				return true;
			}
			const targetParentId = `${body.parentId || existing.parentId || ''}`;
			if (parentChanged && vaultService) {
				const existingVault = await vaultService.getVaultByFolderId(auth.user.id, existing.parentId).catch(() => null);
				if (existingVault) {
					sendHtml(response, 400, '<span class="autosave-error">Vault notes cannot be moved to a different folder</span>');
					return true;
				}
			}
			await assertVaultNoteBodyEncrypted(vaultService, auth.user.id, existing.parentId, targetParentId, body.body, noteId);
			const updateFields = {
				title: plainNoteTitle(body.title),
				body: body.body,
				parentId: body.parentId,
			};
			if (parentChanged) {
				const target = await resolveFolderShareState(itemService, auth.user.id, targetParentId);
				if (!target) { sendHtml(response, 404, '<span class="autosave-error">Target folder not found</span>'); return true; }
				const shareFields = deriveShareFieldsForMove(target.folder);
				updateFields.isShared = shareFields.isShared;
				updateFields.shareId = shareFields.shareId;
			}
			await itemWriteService.updateNote(auth.user.sessionId, existing, updateFields, upstreamRequestContext(request));
			if (historyService) {
				historyService.saveSnapshot(auth.user.id, noteId, existing.title, existing.body).catch(() => {});
			}
			const refreshed = await itemService.noteByUserIdAndJopId(auth.user.id, noteId);
			// Advertise the post-save updated_time in a header so non-htmx save paths
			// (flushSave's raw fetch) can keep the form's baseUpdatedTime in sync.
			// Without this, a flushSave save advances the server clock while the form
			// keeps the old base — the NEXT autosave then trips the conflict guard and
			// shows "A newer version of this note exists on the server" spuriously.
			response.setHeader('X-Note-Updated-Time', String((refreshed && refreshed.updatedTime) || 0));
			await saveLastNoteState(auth.user.id, currentSettings, noteId, currentFolderId || (refreshed && refreshed.parentId) || body.parentId || existing.parentId);
			const titleChanged = plainNoteTitle(body.title) !== `${existing.title || ''}`;
			const folderChanged = `${body.parentId || ''}` !== `${existing.parentId || ''}`;
			let navOob = '';
			if (titleChanged || folderChanged) {
				navOob = await rebuildNavOob(navData, auth.user.id, currentFolderId, noteId);
			}
			sendHtml(response, 200,
				`${templates.autosaveStatusFragment()}${navOob}` +
				`${templates.noteSyncStateFragment(refreshed || existing).replace('<span id="editor-sync-state">', '<span id="editor-sync-state" hx-swap-oob="outerHTML">')}` +
				`${templates.noteMetaFragment(refreshed || existing, 'status-note-meta').replace('<span id="status-note-meta"', '<span id="status-note-meta" hx-swap-oob="outerHTML"')}` +
				`${templates.noteMetaFragment(refreshed || existing).replace('<span id="note-meta"', '<span id="note-meta" hx-swap-oob="outerHTML"')}`
			);
		} catch (error) {
			sendHtml(response, error.statusCode || 500, `<span class="autosave-error">${templates.escapeHtml(error.message || 'Save failed')}</span>`);
		}
		return true;
	}

	return false;
};

module.exports = { handle };
