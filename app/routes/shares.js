'use strict';
// Sharing model, and why share SQL must never decode items.content for every item: docs/agents/notebooks-and-sharing.md
//
// Who may see a shared notebook is decided by Joplin Server, never by Joplock: an
// invitation stays pending until the recipient accepts it (in Joplock or any Joplin
// app), and accepting, declining, removing a person, leaving and stopping a share all
// go through the server's own API. Only then does the server write the recipient's
// `user_items` rows and the change events that make their Joplin apps follow along.
// (Joplock used to mark invitations accepted in the database and keep its own rows,
// which no Joplin app could see: GitHub issues #4 and #5.)

const { sendJson, parseBody } = require('./_helpers');
const { requestUpstream } = require('../items/itemWriteService');
const { subtreeIds } = require('../items/folderTree');

const STATUS_WAITING = 0;
const STATUS_ACCEPTED = 1;
const STATUS_REJECTED = 2;

const upstream = (ctx, sessionId, method, path, body) => {
	const { joplinServerOrigin, joplinServerPublicUrl } = ctx;
	const configuredPublicUrl = new URL(joplinServerPublicUrl);
	const headers = { 'x-api-auth': sessionId };
	if (body) headers['content-type'] = 'application/json';
	return requestUpstream(joplinServerOrigin, {
		method,
		path,
		publicHost: configuredPublicUrl.host,
		publicProtocol: configuredPublicUrl.protocol.replace(':', ''),
		headers,
	}, body ? JSON.stringify(body) : null);
};

const jsonResult = result => {
	const text = result.body.toString('utf8');
	if (!text) return {};
	try {
		return JSON.parse(text);
	} catch {
		return { error: text || `Upstream ${result.statusCode}` };
	}
};

const sharesList = data => {
	if (Array.isArray(data)) return data;
	if (data && Array.isArray(data.items)) return data.items;
	if (data && Array.isArray(data.shares)) return data.shares;
	return [];
};

const inviteesList = data => {
	if (Array.isArray(data)) return data;
	if (data && Array.isArray(data.items)) return data.items;
	if (data && Array.isArray(data.share_users)) return data.share_users;
	return [];
};

const shareFolderId = share => share && (share.folder_id || share.notebook_id || share.folderId || share.notebookId || '');

// `share_id` of an item.
//
// The authoritative value is the `jop_share_id` COLUMN: Joplin Server moves share_id
// out of the item JSON on every API save, so the JSON copy is absent or stale for any
// item that has been edited. The JSON is only a fallback for items stamped directly in
// the database.
//
// `items` also holds binary resource blobs (jop_type 0, e.g. every uploaded
// image/PDF). Those are not valid UTF-8, so convert_from() raises
// "invalid byte sequence" and aborts the WHOLE statement - and SQL gives no
// guarantee that a sibling `jop_type = ...` predicate runs first. The CASE
// guarantees only note/folder rows are ever decoded. (With an unguarded
// expression every share fan-out / revoke silently did nothing once the
// account owned a single uploaded attachment: the callers swallow errors.)
const shareIdOf = (alias = '') => `(COALESCE(NULLIF(${alias}jop_share_id, ''), CASE WHEN ${alias}jop_type IN (1, 2) THEN convert_from(${alias}content, 'UTF8')::json->>'share_id' END))`;

// Every notebook at or below `rootFolderId` and every note directly inside any of
// them (trashed notes included: they keep their share membership until purged).
// Notebooks nest, so a share covers the whole subtree, not just direct children.
const collectSubtreeItems = async (itemService, database, ownerId, rootFolderId) => {
	const folders = await itemService.foldersByUserId(ownerId);
	const folderIds = subtreeIds(folders, rootFolderId);
	const result = await database.query(
		`SELECT jop_id FROM items WHERE owner_id = $1 AND jop_type = 1 AND jop_parent_id = ANY($2::text[])`,
		[ownerId, folderIds],
	);
	return { folderIds, noteIds: (result.rows || []).map(r => r.jop_id).filter(Boolean) };
};

// Stamp (or, with shareId '', clear) share_id/is_shared on notes and notebooks.
//
// Written straight into the item JSON because re-serializing a note through the
// sidecar would rewrite fields we do not model. `jop_share_id` is the column the
// Joplin Server share service reads, so it is kept in step with the JSON; if a
// server version lacks the column we fall back to the JSON alone.
const setShareOnItems = async (database, ownerId, itemIds, shareId) => {
	if (!database || !itemIds || !itemIds.length) return;
	const now = Date.now();
	const jsonSet = `convert_to(
		jsonb_set(jsonb_set(convert_from(content,'UTF8')::jsonb, '{share_id}', $2::jsonb), '{is_shared}', $3::jsonb)::text,
		'UTF8'
	)`;
	const shareJson = JSON.stringify(shareId || '');
	const sharedJson = JSON.stringify(shareId ? 1 : 0);
	try {
		await database.query(
			`UPDATE items SET content = ${jsonSet}, jop_share_id = $5, updated_time = $4
			 WHERE jop_id = ANY($1::text[]) AND jop_type IN (1, 2) AND owner_id = $6`,
			[itemIds, shareJson, sharedJson, now, shareId || '', ownerId],
		);
	} catch (error) {
		if (!error || error.code !== '42703') throw error; // undefined_column
		await database.query(
			`UPDATE items SET content = ${jsonSet}, updated_time = $4
			 WHERE jop_id = ANY($1::text[]) AND jop_type IN (1, 2) AND owner_id = $5`,
			[itemIds, shareJson, sharedJson, now, ownerId],
		);
	}
};

const ensureShareIdsOnNotebook = async (ctx, auth, notebookId, shareId) => {
	const { itemService, database } = ctx;
	if (!database) return;
	const folder = await itemService.folderByUserIdAndJopId(auth.user.id, notebookId);
	if (!folder) return;
	const { folderIds, noteIds } = await collectSubtreeItems(itemService, database, auth.user.id, notebookId);
	await setShareOnItems(database, auth.user.id, folderIds.concat(noteIds), shareId);
};

// `share_users.master_key` holds the notebook key (JSON) for an end-to-end encrypted
// share. Joplin apps send JSON.stringify(null), i.e. the text "null", when the notebook
// is not encrypted, and Joplin reads it back as no key.
const hasMasterKey = value => {
	if (!value) return false;
	try {
		return !!JSON.parse(value);
	} catch {
		return true; // unreadable: assume encrypted, so Joplock never accepts it
	}
};

// The invitations waiting for this user's answer, newest last. Read from the database
// (Joplock's convention for reads); answering one goes through the API.
//   encrypted: the notebook is Joplin end-to-end encrypted. Accepting it needs the
//   notebook key re-encrypted for the recipient, which only a Joplin app can do.
const pendingInvitations = async (database, itemService, userId) => {
	if (!database || !userId) return [];
	const result = await database.query(
		`SELECT su.id, su.share_id, COALESCE(su.master_key, '') AS master_key, s.folder_id, s.owner_id,
		        COALESCE(u.email, '') AS owner_email, COALESCE(u.full_name, '') AS owner_name
		 FROM share_users su
		 JOIN shares s ON s.id = su.share_id
		 LEFT JOIN users u ON u.id = s.owner_id
		 WHERE su.user_id = $1 AND su.status = $2
		 ORDER BY su.created_time`,
		[userId, STATUS_WAITING],
	);
	const invitations = [];
	for (const row of result.rows || []) {
		const folder = row.folder_id && itemService
			? await itemService.folderByUserIdAndJopId(row.owner_id, row.folder_id).catch(() => null)
			: null;
		invitations.push({
			id: row.id,
			shareId: row.share_id,
			notebookId: row.folder_id || '',
			notebookTitle: (folder && !folder.e2ee && folder.title) || '',
			ownerEmail: row.owner_email,
			ownerName: row.owner_name,
			encrypted: hasMasterKey(row.master_key) || !!(folder && folder.e2ee),
		});
	}
	return invitations;
};

// The invitation, if it is addressed to this user.
const ownInvitation = async (database, invitationId, userId) => {
	const result = await database.query(
		`SELECT id, status, COALESCE(master_key, '') AS master_key FROM share_users WHERE id = $1 AND user_id = $2 LIMIT 1`,
		[invitationId, userId],
	);
	return (result.rows || [])[0] || null;
};

// What folder operations (create/move/delete) call to keep sharing consistent
// when notebooks or notes cross a share boundary. All methods are no-ops without
// a database (unit tests with fakes). Recipients follow on their own: Joplin Server
// adds or removes their access when it sees the API write change the share id.
//   shareId          the share the items now belong to ('' = none)
//   previousShareId  the share they belonged to before ('' = none)
const createShareSync = ({ itemService, itemWriteService, database }) => {
	// Re-save every notebook and note of the subtree THROUGH THE API with the new share
	// fields. This is what gives recipients access (in Joplock and their Joplin apps):
	// Joplin Server only adds/removes a recipient's copy (and tells their client to
	// delete it) when it sees a change event with previous_share_id, and only API
	// writes create those.
	// Direct database writes are silent, so a subtree moved OUT of a share used to
	// stay in the recipient's Joplin app. Items the API cannot rewrite (Joplin
	// end-to-end encrypted ones) are left to the database stamping below.
	const stampThroughApi = async ({ ownerId, folderIds, noteIds, shareId, sessionId, requestContext }) => {
		if (!itemWriteService || !sessionId) return;
		const fields = { shareId, isShared: !!shareId };
		const skipped = [];
		for (const id of folderIds) {
			const folder = await itemService.folderByUserIdAndJopId(ownerId, id).catch(() => null);
			if (!folder || folder.e2ee || (folder.shareId || '') === shareId) continue;
			try { await itemWriteService.updateFolder(sessionId, folder, fields, requestContext); } catch (error) { skipped.push(error); }
		}
		for (const id of noteIds) {
			const note = await itemService.noteByUserIdAndJopId(ownerId, id, { deleted: 'all' }).catch(() => null);
			if (!note || note.e2ee || (note.shareId || '') === shareId) continue;
			try { await itemWriteService.updateNote(sessionId, note, fields, requestContext); } catch (error) { skipped.push(error); }
		}
		if (skipped.length) throw skipped[0];
	};

	return {
		// A notebook and everything beneath it changes share.
		async setSubtreeShare({ ownerId, folderId, shareId = '', previousShareId = '', sessionId, requestContext }) {
			if (!database) return;
			const { folderIds, noteIds } = await collectSubtreeItems(itemService, database, ownerId, folderId);
			// API first (it compares against the current share), then the database sweep
			// for anything the API could not write.
			let apiError = null;
			try {
				await stampThroughApi({ ownerId, folderIds, noteIds, shareId, sessionId, requestContext });
			} catch (error) { apiError = error; }
			await setShareOnItems(database, ownerId, folderIds.concat(noteIds), shareId);
			if (apiError) throw apiError;
		},
		// Individual items (e.g. notes moved out of a deleted notebook) change share. The
		// caller has already written them through the API; this keeps the stored JSON
		// in step.
		async setItemsShare({ ownerId, itemIds, shareId = '' }) {
			if (!database || !itemIds || !itemIds.length) return;
			await setShareOnItems(database, ownerId, itemIds, shareId);
		},
	};
};

const createShareUpstream = async (ctx, sessionId, notebookId) => {
	// Joplin Server has used both folder_id and notebook_id historically.
	let result = await upstream(ctx, sessionId, 'POST', '/api/shares', { folder_id: notebookId });
	if (result.statusCode >= 400) {
		result = await upstream(ctx, sessionId, 'POST', '/api/shares', { notebook_id: notebookId });
	}
	return result;
};

const handle = async (url, request, response, ctx) => {
	const { authenticatedUser, itemService, itemWriteService, folderOps, database, vaultService, upstreamRequestContext } = ctx;
	const p = url.pathname;
	const method = request.method;
	ctx._request = request;

	// POST /api/web/shares — create share for a notebook
	if (p === '/api/web/shares' && method === 'POST') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendJson(response, 401, { error: 'Session expired' }); return true; }
			const body = await parseBody(request);
			const notebookId = `${body.notebookId || body.folderId || ''}`.trim();
			if (!notebookId) { sendJson(response, 400, { error: 'notebookId is required' }); return true; }

			const folder = await itemService.folderByUserIdAndJopId(auth.user.id, notebookId);
			if (!folder) { sendJson(response, 404, { error: 'Notebook not found' }); return true; }
			if (vaultService) {
				const vault = await vaultService.getVaultByFolderId(auth.user.id, notebookId).catch(() => null);
				if (vault) { sendJson(response, 400, { error: 'Vault notebooks cannot be shared' }); return true; }
			}

			// Notebooks nest: a share root must be top level (Joplin's rule), a notebook
			// inside a share is already shared, and a vault below cannot be shared.
			if (folderOps) {
				await folderOps.prepareForShare({ user: auth.user, folderId: notebookId, requestContext: upstreamRequestContext(request) });
			}

			// Reuse existing share for this notebook if present.
			const listResult = await upstream(ctx, auth.user.sessionId, 'GET', '/api/shares', null);
			const existing = sharesList(jsonResult(listResult)).find(s => shareFolderId(s) === notebookId);
			let share = existing;
			if (!share) {
				const result = await createShareUpstream(ctx, auth.user.sessionId, notebookId);
				const data = jsonResult(result);
				if (result.statusCode < 200 || result.statusCode >= 300) {
					sendJson(response, result.statusCode, data.error ? data : { error: data.error || 'Share creation failed', ...data });
					return true;
				}
				share = data;
			}
			const shareId = share && share.id;
			if (shareId) {
				await ensureShareIdsOnNotebook(ctx, auth, notebookId, shareId);
			}
			sendJson(response, 200, share);
		} catch (e) {
			sendJson(response, e.statusCode || 500, { error: e.message || 'Share creation failed' });
		}
		return true;
	}

	// GET /api/web/shares — list shares (optional ?notebook_id=)
	if (p === '/api/web/shares' && method === 'GET') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendJson(response, 401, { error: 'Session expired' }); return true; }
			const result = await upstream(ctx, auth.user.sessionId, 'GET', '/api/shares', null);
			let items = sharesList(jsonResult(result));
			const notebookId = (url.searchParams.get('notebook_id') || url.searchParams.get('folder_id') || '').trim();
			if (notebookId) items = items.filter(s => shareFolderId(s) === notebookId);
			sendJson(response, 200, { items });
		} catch (e) {
			sendJson(response, e.statusCode || 500, { error: e.message || 'Failed to list shares' });
		}
		return true;
	}

	// GET /api/web/shares/invitations — invitations waiting for my answer
	if (p === '/api/web/shares/invitations' && method === 'GET') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendJson(response, 401, { error: 'Session expired' }); return true; }
			sendJson(response, 200, { items: await pendingInvitations(database, itemService, auth.user.id) });
		} catch (e) {
			sendJson(response, e.statusCode || 500, { error: e.message || 'Failed to list invitations' });
		}
		return true;
	}

	// GET /api/web/shares/:id/invites — list people on a share
	const invitesGetMatch = p.match(/^\/api\/web\/shares\/([^/]+)\/invites$/);
	if (invitesGetMatch && method === 'GET') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendJson(response, 401, { error: 'Session expired' }); return true; }
			const shareId = invitesGetMatch[1];
			let result = await upstream(ctx, auth.user.sessionId, 'GET', `/api/shares/${encodeURIComponent(shareId)}/users`, null);
			if (result.statusCode >= 400) {
				result = await upstream(ctx, auth.user.sessionId, 'GET', `/api/share_users?share_id=${encodeURIComponent(shareId)}`, null);
			}
			let items = inviteesList(jsonResult(result));
			// Normalize /api/shares/:id/users format: {items:[{id,status,user:{id,email}}]}
			items = items.map(i => ({
				...i,
				user_id: i.user_id || i.userId || (i.user && i.user.id) || '',
				email: i.email || (i.user && i.user.email) || '',
			}));
			// Enrich with emails and can_write from users/share_users tables
			if (database && items.length) {
				const userIds = items.map(i => i.user_id).filter(Boolean);
				if (userIds.length) {
					const users = await database.query(
						`SELECT id, email, full_name FROM users WHERE id = ANY($1::text[])`,
						[userIds],
					).catch(() => ({ rows: [] }));
					const byId = new Map((users.rows || []).map(u => [u.id, u]));
					const suRows = await database.query(
						`SELECT user_id, can_write FROM share_users WHERE share_id = $1 AND user_id = ANY($2::text[])`,
						[shareId, userIds],
					).catch(() => ({ rows: [] }));
					const canWriteByUser = new Map((suRows.rows || []).map(r => [r.user_id, !!(Number(r.can_write))]));
					items = items.map(i => {
						const u = byId.get(i.user_id);
						const cw = canWriteByUser.has(i.user_id) ? canWriteByUser.get(i.user_id) : true;
						return Object.assign(i, {
							email: i.email || (u ? u.email : ''),
							full_name: u ? u.full_name : (i.full_name || ''),
							can_write: cw,
						});
					});
				}
			}
			sendJson(response, 200, { items });
		} catch (e) {
			sendJson(response, e.statusCode || 500, { error: e.message || 'Failed to list invitees' });
		}
		return true;
	}

	// POST /api/web/shares/:id/invites — invite someone. The invitation stays pending
	// until they accept it, in Joplock or in any Joplin app.
	const invitesPostMatch = p.match(/^\/api\/web\/shares\/([^/]+)\/invites$/);
	if (invitesPostMatch && method === 'POST') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendJson(response, 401, { error: 'Session expired' }); return true; }
			const shareId = invitesPostMatch[1];
			if (database) {
				const ownerCheck = await database.query(
					`SELECT 1 FROM shares WHERE id = $1 AND owner_id = $2 LIMIT 1`,
					[shareId, auth.user.id],
				).catch(() => ({ rows: [] }));
				if (!ownerCheck.rows || !ownerCheck.rows.length) {
					sendJson(response, 403, { error: 'Only the owner can invite users' });
					return true;
				}
			}
			const body = await parseBody(request);
			const email = `${body.email || ''}`.trim().toLowerCase();
			const canWrite = body.can_write !== undefined ? !!Number(body.can_write) : true;
			if (!email) { sendJson(response, 400, { error: 'email is required' }); return true; }
			if (auth.user.email && email === `${auth.user.email}`.toLowerCase()) {
				sendJson(response, 400, { error: 'Cannot share with yourself' });
				return true;
			}

			const result = await upstream(ctx, auth.user.sessionId, 'POST', `/api/shares/${encodeURIComponent(shareId)}/users`, {
				email,
			});
			const data = jsonResult(result);
			if (result.statusCode < 200 || result.statusCode >= 300) {
				sendJson(response, result.statusCode, data.error ? data : { error: data.error || data.message || 'Invitation failed', ...data });
				return true;
			}

			const inviteId = data.id || data.share_user_id;
			if (inviteId && database) {
				// "Can edit" is Joplock's own flag (Joplin Server has none); it sits next to
				// the invitation.
				await database.query(`UPDATE share_users SET can_write = $1 WHERE id = $2`, [canWrite ? 1 : 0, inviteId]).catch(() => null);
				// When the invitation is accepted, Joplin Server gives the recipient every
				// item whose jop_share_id column names this share. Notebooks shared by older
				// Joplock versions carry the share id only in the item JSON: stamp the column.
				const share = await database.query(`SELECT folder_id FROM shares WHERE id = $1 LIMIT 1`, [shareId]).catch(() => ({ rows: [] }));
				const notebookId = share.rows && share.rows[0] ? share.rows[0].folder_id : '';
				if (notebookId) await ensureShareIdsOnNotebook(ctx, auth, notebookId, shareId);
			}

			// Joplin Server answers with the saved row, without the status column's default.
			sendJson(response, 200, { ...data, status: data.status !== undefined ? data.status : STATUS_WAITING });
		} catch (e) {
			sendJson(response, e.statusCode || 500, { error: e.message || 'Invitation failed' });
		}
		return true;
	}

	// GET /api/web/shares/:id
	const shareGetMatch = p.match(/^\/api\/web\/shares\/([^/]+)$/);
	if (shareGetMatch && method === 'GET') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendJson(response, 401, { error: 'Session expired' }); return true; }
			const shareId = shareGetMatch[1];
			const result = await upstream(ctx, auth.user.sessionId, 'GET', `/api/shares/${shareId}`, null);
			sendJson(response, result.statusCode, jsonResult(result));
		} catch (e) {
			sendJson(response, e.statusCode || 500, { error: e.message || 'Failed to load share' });
		}
		return true;
	}

	// DELETE /api/web/shares/:id — the owner stops sharing
	if (shareGetMatch && method === 'DELETE') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendJson(response, 401, { error: 'Session expired' }); return true; }
			const shareId = shareGetMatch[1];
			// Only owner can stop sharing
			if (database) {
				const ownerCheck = await database.query(
					`SELECT 1 FROM shares WHERE id = $1 AND owner_id = $2 LIMIT 1`,
					[shareId, auth.user.id],
				).catch(() => ({ rows: [] }));
				if (!ownerCheck.rows || !ownerCheck.rows.length) {
					sendJson(response, 403, { error: 'Only the owner can stop sharing' });
					return true;
				}
			}
			// Joplin Server removes every recipient and their access, and tells their
			// Joplin apps to drop the notebook.
			const result = await upstream(ctx, auth.user.sessionId, 'DELETE', `/api/shares/${encodeURIComponent(shareId)}`, null);
			const ok = result.statusCode >= 200 && result.statusCode < 300;
			if (ok && database) {
				// Clear the dead share id from the owner's notebook tree (the notebook, every
				// sub-notebook and their notes), as Joplin's own client does when unsharing.
				// Left behind, Joplin Server answers any later write of those items with
				// "share not found" (422), so they could no longer be edited or trashed.
				const stale = await database.query(
					`SELECT i.jop_id FROM items i WHERE i.owner_id = $1 AND COALESCE(${shareIdOf('i.')}, '') = $2`,
					[auth.user.id, shareId],
				).catch(() => ({ rows: [] }));
				await setShareOnItems(database, auth.user.id, (stale.rows || []).map(r => r.jop_id), '').catch(() => null);
			}
			sendJson(response, result.statusCode, ok ? { ok: true } : jsonResult(result));
		} catch (e) {
			sendJson(response, e.statusCode || 500, { error: e.message || 'Failed to delete share' });
		}
		return true;
	}

	// POST /api/web/shares/:id/leave — a recipient leaves a notebook shared with them
	const leaveMatch = p.match(/^\/api\/web\/shares\/([^/]+)\/leave$/);
	if (leaveMatch && method === 'POST') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendJson(response, 401, { error: 'Session expired' }); return true; }
			if (!database) { sendJson(response, 500, { error: 'Database not available' }); return true; }
			const shareId = leaveMatch[1];
			const found = await database.query(
				`SELECT s.folder_id, s.owner_id, root.jop_share_id, root.jop_parent_id
				 FROM share_users su
				 JOIN shares s ON s.id = su.share_id
				 LEFT JOIN items root ON root.jop_id = s.folder_id AND root.owner_id = s.owner_id AND root.jop_type = 2
				 WHERE su.share_id = $1 AND su.user_id = $2 AND su.status = $3
				 LIMIT 1`,
				[shareId, auth.user.id, STATUS_ACCEPTED],
			);
			const row = (found.rows || [])[0];
			if (!row) { sendJson(response, 200, { ok: true }); return true; } // nothing to leave
			// Joplin's own "Leave notebook": the recipient deletes the share's top notebook.
			// Seeing a recipient delete a shared root, Joplin Server removes them from the
			// share and keeps the notebook for its owner. It recognises the root only by a
			// top-level notebook with the share id in its column; for anything else the same
			// request is an ordinary delete (for everyone), so it is never sent then.
			const isSharedRoot = row.folder_id && row.owner_id !== auth.user.id
				&& row.jop_share_id === shareId && !row.jop_parent_id;
			if (!isSharedRoot) {
				sendJson(response, 409, { error: 'This notebook cannot be left from Joplock. Ask its owner to remove you from the share.' });
				return true;
			}
			const result = await upstream(ctx, auth.user.sessionId, 'DELETE', `/api/items/root:/${encodeURIComponent(row.folder_id)}.md:`, null);
			const ok = result.statusCode >= 200 && result.statusCode < 300;
			sendJson(response, ok ? 200 : result.statusCode, ok ? { ok: true } : jsonResult(result));
		} catch (e) {
			sendJson(response, e.statusCode || 500, { error: e.message || 'Leave failed' });
		}
		return true;
	}

	// PATCH /api/web/shares/invites/:id — the owner changes "Can edit"
	const invitePatchMatch = p.match(/^\/api\/web\/shares\/invites\/([^/]+)$/);
	if (invitePatchMatch && method === 'PATCH') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendJson(response, 401, { error: 'Session expired' }); return true; }
			if (!database) { sendJson(response, 500, { error: 'Database not available' }); return true; }
			const inviteId = invitePatchMatch[1];
			const ownerCheck = await database.query(
				`SELECT 1 FROM share_users su JOIN shares s ON s.id = su.share_id WHERE su.id = $1 AND s.owner_id = $2 LIMIT 1`,
				[inviteId, auth.user.id],
			).catch(() => ({ rows: [] }));
			if (!ownerCheck.rows || !ownerCheck.rows.length) {
				sendJson(response, 403, { error: 'Only the owner can modify permissions' });
				return true;
			}
			const body = await parseBody(request);
			// Only Joplock's own flag. Whether someone has access at all is theirs to
			// answer (accept/decline) and the owner's to take away (remove).
			if (body.can_write === undefined) { sendJson(response, 400, { error: 'can_write is required' }); return true; }
			await database.query(`UPDATE share_users SET can_write = $1 WHERE id = $2`, [Number(body.can_write) ? 1 : 0, inviteId]);
			sendJson(response, 200, { ok: true });
		} catch (e) {
			sendJson(response, e.statusCode || 500, { error: e.message || 'Permission update failed' });
		}
		return true;
	}

	// POST /api/web/shares/invites/:id/accept and .../reject — the recipient answers
	// an invitation. Joplin Server, on accept, gives them the notebook (here and in
	// their Joplin apps).
	const answerMatch = p.match(/^\/api\/web\/shares\/invites\/([^/]+)\/(accept|reject)$/);
	if (answerMatch && method === 'POST') {
		const accept = answerMatch[2] === 'accept';
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendJson(response, 401, { error: 'Session expired' }); return true; }
			if (!database) { sendJson(response, 500, { error: 'Database not available' }); return true; }
			const inviteId = answerMatch[1];
			const invitation = await ownInvitation(database, inviteId, auth.user.id);
			if (!invitation) { sendJson(response, 404, { error: 'Invitation not found' }); return true; }
			const status = accept ? STATUS_ACCEPTED : STATUS_REJECTED;
			if (Number(invitation.status) === status) { sendJson(response, 200, { ok: true }); return true; }
			if (accept && hasMasterKey(invitation.master_key)) {
				sendJson(response, 409, { error: 'This notebook is end-to-end encrypted. Accept the invitation in a Joplin app.' });
				return true;
			}
			const result = await upstream(ctx, auth.user.sessionId, 'PATCH', `/api/share_users/${encodeURIComponent(inviteId)}`, { status });
			const ok = result.statusCode >= 200 && result.statusCode < 300;
			sendJson(response, ok ? 200 : result.statusCode, ok ? { ok: true } : jsonResult(result));
		} catch (e) {
			sendJson(response, e.statusCode || 500, { error: e.message || (accept ? 'Accept failed' : 'Reject failed') });
		}
		return true;
	}

	// DELETE /api/web/shares/invites/:id — the owner removes someone from the share
	if (invitePatchMatch && method === 'DELETE') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendJson(response, 401, { error: 'Session expired' }); return true; }
			const inviteId = invitePatchMatch[1];
			// Only share owner can remove users
			if (database) {
				const ownerCheck = await database.query(
					`SELECT 1 FROM share_users su JOIN shares s ON s.id = su.share_id WHERE su.id = $1 AND s.owner_id = $2 LIMIT 1`,
					[inviteId, auth.user.id],
				).catch(() => ({ rows: [] }));
				if (!ownerCheck.rows || !ownerCheck.rows.length) {
					sendJson(response, 403, { error: 'Only the owner can remove users' });
					return true;
				}
			}
			// Joplin Server takes their access away and tells their Joplin apps.
			const result = await upstream(ctx, auth.user.sessionId, 'DELETE', `/api/share_users/${encodeURIComponent(inviteId)}`, null);
			const ok = result.statusCode >= 200 && result.statusCode < 300;
			sendJson(response, ok ? 200 : result.statusCode, ok ? { ok: true } : jsonResult(result));
		} catch (e) {
			sendJson(response, e.statusCode || 500, { error: e.message || 'Revoke failed' });
		}
		return true;
	}

	// GET /api/web/users/search?q=
	if (p === '/api/web/users/search' && method === 'GET') {
		try {
			const auth = await authenticatedUser(request);
			if (auth.error) { sendJson(response, 401, { error: 'Session expired' }); return true; }
			const q = (url.searchParams.get('q') || '').trim();
			if (!q || q.length < 2) { sendJson(response, 200, { users: [] }); return true; }

			if (database) {
				const result = await database.query(`
					SELECT id, email, full_name
					FROM users
					WHERE (email ILIKE $1 OR full_name ILIKE $1)
					  AND id <> $2
					ORDER BY email ASC
					LIMIT 10
				`, [`%${q}%`, auth.user.id]);
				sendJson(response, 200, { users: result.rows || [] });
				return true;
			}

			const upstreamResult = await upstream(ctx, auth.user.sessionId, 'GET', `/api/users?search=${encodeURIComponent(q)}`, null);
			sendJson(response, upstreamResult.statusCode, jsonResult(upstreamResult));
		} catch (e) {
			sendJson(response, e.statusCode || 500, { error: e.message || 'User search failed' });
		}
		return true;
	}

	return false;
};

module.exports = {
	handle, STATUS_WAITING, STATUS_ACCEPTED, STATUS_REJECTED, ensureShareIdsOnNotebook,
	collectSubtreeItems, setShareOnItems, createShareSync, pendingInvitations,
};
