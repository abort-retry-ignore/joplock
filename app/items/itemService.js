const MODEL_TYPE_NOTE = 1;
const MODEL_TYPE_FOLDER = 2;
const MODEL_TYPE_RESOURCE = 4;
const TRASH_FOLDER_ID = 'de1e7ede1e7ede1e7ede1e7ede1e7ede';

const safeJsonExpression = expr => `CASE WHEN left(trim(${expr}), 1) = '{' THEN (${expr})::json ELSE '{}'::json END`;

const decodeItemContent = content => {
	if (!content) return {};
	const raw = Buffer.isBuffer(content) ? content.toString('utf8') : `${content}`;
	if (!raw) return {};
	return JSON.parse(raw);
};

// Joplin Server keeps an item's share id in the `jop_share_id` COLUMN and drops it
// from the stored JSON as soon as the item is saved through the sync API (any save,
// by Joplock or a Joplin app). The JSON copy only exists on items Joplock stamped
// itself and goes stale. Reading only the JSON made a shared item look unshared after
// its first edit, so the next Joplock edit wrote `share_id: ''` and silently took the
// note away from every recipient.
const shareIdOfRow = (row, content) => `${row.jop_share_id || content.share_id || ''}`;

// Items encrypted by Joplin's own end-to-end encryption (not Joplock vaults).
// The stored content is ciphertext: title/body are empty and rewriting the item
// from here would replace the ciphertext with plaintext. They are shown as a
// locked placeholder and never written.
const E2EE_NOTE_TITLE = '\u{1F512} Encrypted note';
const E2EE_FOLDER_TITLE = '\u{1F512} Encrypted notebook';
const MARKUP_MARKDOWN = 1;
const MARKUP_HTML = 2;
const isJoplinE2ee = (row, content) => Number(row.jop_encryption_applied || 0) === 1 || Number(content.encryption_applied || 0) === 1;

const mapFolderRow = row => {
	const content = decodeItemContent(row.content);
	const e2ee = isJoplinE2ee(row, content);
	return {
		id: row.jop_id,
		parentId: row.jop_parent_id || '',
		title: e2ee ? E2EE_FOLDER_TITLE : (content.title || ''),
		e2ee,
		// Every field the item carries, so a rewrite can pass through what Joplock
		// does not edit (see serializeFolder / serializeNote).
		fields: content,
		icon: content.icon || '',
		deletedTime: Number(content.deleted_time || 0),
		createdTime: Number(content.created_time || row.created_time || 0),
		userCreatedTime: Number(content.user_created_time || 0),
		masterKeyId: content.master_key_id || '',
		updatedTime: Number(row.jop_updated_time || content.updated_time || 0),
		ownerId: row.owner_id || '',
		shareId: shareIdOfRow(row, content),
		isShared: !!(Number(content.is_shared || 0)) || !!shareIdOfRow(row, content),
	};
};

const ENCRYPTED_MARKER = '<!--joplock-encrypted-start-->';

const isEncryptedBody = body => typeof body === 'string' && body.indexOf(ENCRYPTED_MARKER) >= 0;

// Split a raw search query into whitespace-separated terms and build the WHERE
// fragment for them. Each term matches case-insensitively (ILIKE substring) in
// the note title OR the cleaned body (body stripped of encrypted blobs,
// resource links and inline base64 data). Clauses are ANDed, so every term must
// appear somewhere in the note, but terms may appear in any order or spread
// across title and body.
const buildNoteSearchConditions = (query, firstParamIndex) => {
	const terms = `${query || ''}`.trim().split(/\s+/).filter(Boolean);
	const params = terms.map(term => `%${term}%`);
	const clauses = terms.map((term, i) => {
		const p = firstParamIndex + i;
		return `(parsed->>'title' ILIKE $${p} OR (
					COALESCE(parsed->>'body', '') NOT LIKE '%${ENCRYPTED_MARKER}%'
					AND regexp_replace(
						regexp_replace(parsed->>'body', '!?\[[^\]]*\]\(:/[a-f0-9]+\)', '', 'g'),
						'data:image/[^;]+;base64,[A-Za-z0-9+/=]+', '', 'g'
					) ILIKE $${p}
				))`;
	});
	return { terms, params, sql: clauses.join(' AND ') };
};

const mapNoteRow = row => {
	const content = decodeItemContent(row.content);
	const e2ee = isJoplinE2ee(row, content);
	const body = e2ee ? '' : (content.body || '');
	const encrypted = isEncryptedBody(body);
	return {
		id: row.jop_id,
		parentId: row.jop_parent_id || '',
		title: e2ee ? E2EE_NOTE_TITLE : (content.title || ''),
		e2ee,
		markupLanguage: Number(content.markup_language || MARKUP_MARKDOWN),
		isConflict: !!Number(content.is_conflict || 0),
		fields: content,
		body,
		bodyPreview: encrypted ? 'Encrypted' : body.slice(0, 240),
		isEncrypted: encrypted,
		isTodo: !!Number(content.is_todo || 0),
		todoCompleted: Number(content.todo_completed || 0),
		deletedTime: Number(content.deleted_time || 0),
		createdTime: Number(content.created_time || row.created_time || 0),
		updatedTime: Number(row.jop_updated_time || content.updated_time || 0),
		ownerId: row.owner_id || '',
		shareId: shareIdOfRow(row, content),
		isShared: !!(Number(content.is_shared || 0)) || !!shareIdOfRow(row, content),
	};
};

const mapNoteHeaderRow = row => {
	const encrypted = !!(row.is_encrypted || false);
	const e2ee = Number(row.jop_encryption_applied || 0) === 1;
	return {
		id: row.jop_id,
		parentId: row.jop_parent_id || '',
		title: e2ee ? E2EE_NOTE_TITLE : (row.title || ''),
		e2ee,
		isEncrypted: encrypted,
		deletedTime: Number(row.deleted_time || 0),
		updatedTime: Number(row.jop_updated_time || 0),
		ownerId: row.owner_id || '',
		shareId: `${row.jop_share_id || row.share_id || ''}`,
		isShared: !!Number(row.is_shared || 0) || !!(row.jop_share_id || row.share_id),
	};
};

const deletedFilterSql = mode => {
	if (mode === 'only') return ' AND COALESCE((convert_from(content, \'UTF8\')::json->>\'deleted_time\')::bigint, 0) > 0';
	if (mode === 'all') return '';
	return ' AND COALESCE((convert_from(content, \'UTF8\')::json->>\'deleted_time\')::bigint, 0) = 0';
};

// Joplin keeps conflict copies out of the normal notebooks (they live under its
// "Conflicts" notebook), so they are hidden here too. Resolving them is done in a
// Joplin app; Joplock only has to leave them untouched.
const conflictFilterSql = () => ` AND COALESCE((convert_from(content, 'UTF8')::json->>'is_conflict')::int, 0) = 0`;

const NOTE_PAGE_SIZE = 100;
const VIRTUAL_ALL_NOTES_ID = '__all__';
const VIRTUAL_TRASH_ID = '__trash__';

// What a user may see: their own items, plus everything Joplin Server has given them
// in `user_items`. Joplin Server keys those rows by `items.id` (its internal row id,
// NOT the Joplin `jop_id`) and writes them itself when a share invitation is
// accepted, so a notebook shared from any Joplin app shows up here exactly as it
// does in the recipient's Joplin apps. (Joplock used to write its own rows keyed by
// jop_id; see shareMigration.js.)
const itemAccessExpression = () => `
	(items.owner_id = $1 OR items.id IN (
		SELECT ui.item_id FROM user_items ui
		WHERE ui.user_id = $1
	))`;

const ensureIndexes = async database => {
	await database.query(`
		CREATE OR REPLACE FUNCTION joplock_content_utf8(data bytea)
		RETURNS text
		LANGUAGE sql
		IMMUTABLE
		PARALLEL SAFE
		AS $$
			SELECT convert_from(data, 'UTF8')
		$$
	`);
	await database.query(`
		CREATE INDEX IF NOT EXISTS idx_items_owner_type_parent_updated
		ON items (owner_id, jop_type, jop_parent_id, jop_updated_time DESC)
	`);
	// pg_trgm enables GIN trigram indexes for fast ILIKE body/title search
	await database.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
	await database.query(`
		DROP INDEX IF EXISTS idx_items_search_trgm
	`);
	await database.query(`
		CREATE INDEX IF NOT EXISTS idx_items_search_trgm
		ON items
		USING GIN (
			(
				COALESCE(${safeJsonExpression('joplock_content_utf8(content)')}->>'title', '') || ' ' ||
				COALESCE(${safeJsonExpression('joplock_content_utf8(content)')}->>'body', '')
			) gin_trgm_ops
		)
		WHERE jop_type = 1
	`);
	await database.query(`CREATE INDEX IF NOT EXISTS idx_user_items_user_item ON user_items (user_id, item_id)`);
	await database.query(`CREATE INDEX IF NOT EXISTS idx_share_users_user_status ON share_users (user_id, status)`);
	await database.query(`ALTER TABLE share_users ADD COLUMN IF NOT EXISTS can_write INTEGER NOT NULL DEFAULT 1`).catch(() => null);
};

const createItemService = database => {
	return {
		// The share checks (shareAccess.js, shareProxyGuard.js, the share dialog and editor
		// fragments) read share_users through this. It was missing, so all of them silently
		// took their "no database" branch in production: a recipient was always read-only
		// whatever "Can edit" said, and their share dialog had no share to leave.
		database,
		async foldersByUserId(userId) {
			const result = await database.query(`
				SELECT id, jop_id, jop_parent_id, jop_updated_time, created_time, content, owner_id, jop_encryption_applied, jop_share_id
				FROM items
				WHERE jop_type = $2${deletedFilterSql('exclude')} AND ${itemAccessExpression()}
				ORDER BY LOWER(COALESCE(convert_from(content, 'UTF8')::json->>'title', '')) ASC, created_time ASC
			`, [userId, MODEL_TYPE_FOLDER]);

			return result.rows.map(mapFolderRow);
		},

		async folderByUserIdAndJopId(userId, folderId) {
			const result = await database.query(`
				SELECT id, jop_id, jop_parent_id, jop_updated_time, created_time, content, owner_id, jop_encryption_applied, jop_share_id
				FROM items
				WHERE jop_type = $2 AND jop_id = $3 AND ${itemAccessExpression()}
				LIMIT 1
			`, [userId, MODEL_TYPE_FOLDER, folderId]);

			const row = result.rows[0];
			if (!row) return null;
			return mapFolderRow(row);
		},

		async notesByUserId(userId, options = {}) {
			const folderId = options.folderId || '';
			const deleted = options.deleted || 'exclude';
			const params = [userId, MODEL_TYPE_NOTE];
			let where = `WHERE jop_type = $2${deletedFilterSql(deleted)}${options.includeConflicts ? '' : conflictFilterSql()} AND ${itemAccessExpression()}`;

			if (folderId) {
				params.push(folderId);
				where += ` AND jop_parent_id = $${params.length}`;
			}

			const result = await database.query(`
				SELECT id, jop_id, jop_parent_id, jop_updated_time, created_time, content, owner_id, jop_encryption_applied, jop_share_id
				FROM items
				${where}
				ORDER BY jop_updated_time DESC, created_time DESC
			`, params);

			return result.rows.map(mapNoteRow);
		},

		async noteHeadersByUserId(userId, options = {}) {
			const deleted = options.deleted || 'exclude';
			const result = await database.query(`
				SELECT
					jop_id,
					jop_parent_id,
					jop_updated_time,
					owner_id,
					jop_encryption_applied,
					jop_share_id,
					COALESCE(convert_from(content, 'UTF8')::json->>'title', '') AS title,
					COALESCE((convert_from(content, 'UTF8')::json->>'deleted_time')::bigint, 0) AS deleted_time,
					COALESCE(convert_from(content, 'UTF8')::json->>'share_id', '') AS share_id,
					COALESCE((convert_from(content, 'UTF8')::json->>'is_shared')::int, 0) AS is_shared,
					(COALESCE(convert_from(content, 'UTF8')::json->>'body', '') LIKE '%<!--joplock-encrypted-start-->%') AS is_encrypted
				FROM items
				WHERE jop_type = $2${deletedFilterSql(deleted)}${conflictFilterSql()} AND ${itemAccessExpression()}
				ORDER BY jop_updated_time DESC, created_time DESC
			`, [userId, MODEL_TYPE_NOTE]);

			return result.rows.map(mapNoteHeaderRow);
		},

		// Returns a Map: folderId -> count (non-deleted notes).
		// Special keys: '__all__' = total non-deleted, '__trash__' = total deleted.
		async folderNoteCountsByUserId(userId) {
			const [activeResult, trashResult] = await Promise.all([
				database.query(`
					SELECT jop_parent_id AS folder_id, COUNT(*) AS count
					FROM items
					WHERE jop_type = $2
					  AND COALESCE((convert_from(content, 'UTF8')::json->>'deleted_time')::bigint, 0) = 0${conflictFilterSql()}
					  AND ${itemAccessExpression()}
					GROUP BY jop_parent_id
				`, [userId, MODEL_TYPE_NOTE]),
				database.query(`
					SELECT COUNT(*) AS count
					FROM items
					WHERE jop_type = $2
					  AND COALESCE((convert_from(content, 'UTF8')::json->>'deleted_time')::bigint, 0) > 0${conflictFilterSql()}
					  AND ${itemAccessExpression()}
				`, [userId, MODEL_TYPE_NOTE]),
			]);
			const counts = new Map();
			let allCount = 0;
			for (const row of activeResult.rows) {
				const c = Number(row.count);
				counts.set(row.folder_id, c);
				allCount += c;
			}
			counts.set(VIRTUAL_ALL_NOTES_ID, allCount);
			counts.set(VIRTUAL_TRASH_ID, Number(trashResult.rows[0]?.count || 0));
			return counts;
		},

		// When each notebook last had note activity: Map(folderId -> ms), over live, non-conflict
		// notes the user can access. Uses the note's user_updated_time (what Joplin's own
		// "updated date" notebook sort uses; Joplock only moves it on a real edit), falling back
		// to the row's updated time for notes that have none. Only needed for the "most recent"
		// notebook order.
		async folderActivityByUserId(userId) {
			const result = await database.query(`
				SELECT jop_parent_id AS folder_id,
					MAX(COALESCE(NULLIF((convert_from(content, 'UTF8')::json->>'user_updated_time')::bigint, 0), jop_updated_time, 0)) AS latest
				FROM items
				WHERE jop_type = $2
				  AND COALESCE((convert_from(content, 'UTF8')::json->>'deleted_time')::bigint, 0) = 0${conflictFilterSql()}
				  AND ${itemAccessExpression()}
				GROUP BY jop_parent_id
			`, [userId, MODEL_TYPE_NOTE]);
			const activity = new Map();
			for (const row of result.rows) activity.set(row.folder_id, Number(row.latest || 0));
			return activity;
		},

		// Paginated note headers for one folder (or virtual __all__ / __trash__).
		async noteHeadersByFolder(userId, folderId, limit = NOTE_PAGE_SIZE, offset = 0) {
			let where = `WHERE jop_type = $2${conflictFilterSql()} AND ${itemAccessExpression()}`;
			const params = [userId, MODEL_TYPE_NOTE];

			if (folderId === VIRTUAL_TRASH_ID) {
				where += ` AND COALESCE((convert_from(content, 'UTF8')::json->>'deleted_time')::bigint, 0) > 0`;
			} else {
				where += ` AND COALESCE((convert_from(content, 'UTF8')::json->>'deleted_time')::bigint, 0) = 0`;
				if (folderId && folderId !== VIRTUAL_ALL_NOTES_ID) {
					params.push(folderId);
					where += ` AND jop_parent_id = $${params.length}`;
				}
			}

			params.push(limit, offset);
			const result = await database.query(`
				SELECT
					jop_id,
					jop_parent_id,
					jop_updated_time,
					owner_id,
					jop_encryption_applied,
					jop_share_id,
					COALESCE(convert_from(content, 'UTF8')::json->>'title', '') AS title,
					COALESCE((convert_from(content, 'UTF8')::json->>'deleted_time')::bigint, 0) AS deleted_time,
					COALESCE(convert_from(content, 'UTF8')::json->>'share_id', '') AS share_id,
					COALESCE((convert_from(content, 'UTF8')::json->>'is_shared')::int, 0) AS is_shared,
					(COALESCE(convert_from(content, 'UTF8')::json->>'body', '') LIKE '%<!--joplock-encrypted-start-->%') AS is_encrypted
				FROM items
				${where}
				ORDER BY jop_updated_time DESC, created_time DESC
				LIMIT $${params.length - 1} OFFSET $${params.length}
			`, params);
			return result.rows.map(mapNoteHeaderRow);
		},

		async searchNotes(userId, query, limit = 50, offset = 0) {
			if (!query || !query.trim()) return [];
			const { sql: termSql, params: termParams } = buildNoteSearchConditions(query, 3);
			if (!termSql) return [];
			const limitIdx = 2 + termParams.length + 1;
			const result = await database.query(`
				SELECT id, jop_id, jop_parent_id, jop_updated_time, created_time, content, owner_id, jop_encryption_applied, jop_share_id
				FROM (
					SELECT id, jop_id, jop_parent_id, jop_updated_time, created_time, content, owner_id, jop_encryption_applied, jop_share_id,
						${safeJsonExpression("convert_from(content, 'UTF8')")} AS parsed
					FROM items
					WHERE jop_type = $2 AND ${itemAccessExpression()}
				) sub
				WHERE COALESCE((parsed->>'deleted_time')::bigint, 0) = 0
					AND COALESCE((parsed->>'is_conflict')::int, 0) = 0
					AND (${termSql})
				ORDER BY jop_updated_time DESC, created_time DESC
				LIMIT $${limitIdx} OFFSET $${limitIdx + 1}
			`, [userId, MODEL_TYPE_NOTE, ...termParams, limit, offset]);

			return result.rows.map(mapNoteRow);
		},

		async noteByUserIdAndJopId(userId, noteId, options = {}) {
			const deleted = options.deleted || 'exclude';
			const result = await database.query(`
				SELECT id, jop_id, jop_parent_id, jop_updated_time, created_time, content, owner_id, jop_encryption_applied, jop_share_id
				FROM items
				WHERE jop_type = $2 AND jop_id = $3${deletedFilterSql(deleted)} AND ${itemAccessExpression()}
				LIMIT 1
			`, [userId, MODEL_TYPE_NOTE, noteId]);

			const row = result.rows[0];
			if (!row) return null;
			return mapNoteRow(row);
		},

		// Cheap freshness probe for cross-browser sync polling. Returns
		// { updatedTime, deletedTime } without decoding the note body, or null if
		// no row exists (which usually means hard-deleted).
		async noteFreshnessByUserIdAndJopId(userId, noteId) {
			const result = await database.query(`
				SELECT jop_updated_time,
					COALESCE((convert_from(content, 'UTF8')::json->>'deleted_time')::bigint, 0) AS deleted_time
				FROM items
				WHERE jop_type = $2 AND jop_id = $3 AND ${itemAccessExpression()}
				LIMIT 1
			`, [userId, MODEL_TYPE_NOTE, noteId]);

			const row = result.rows[0];
			if (!row) return null;
			return {
				updatedTime: Number(row.jop_updated_time || 0),
				deletedTime: Number(row.deleted_time || 0),
			};
		},

		// Returns the binary content of a resource blob (.resource/<id>)
		async resourceBlobByUserId(userId, resourceId) {
			const blobName = `.resource/${resourceId}`;
			const result = await database.query(`
				SELECT content
				FROM items
				WHERE name = $2 AND ${itemAccessExpression()}
				LIMIT 1
			`, [userId, blobName]);

			const row = result.rows[0];
			if (!row) return null;
			return row.content; // Buffer
		},

		// Returns resource metadata (mime, filename, etc.) from the .md item
		async resourceMetaByUserId(userId, resourceId) {
			const result = await database.query(`
				SELECT content, owner_id
				FROM items
				WHERE jop_type = $2 AND jop_id = $3 AND ${itemAccessExpression()}
				LIMIT 1
			`, [userId, MODEL_TYPE_RESOURCE, resourceId]);

			const row = result.rows[0];
			if (!row) return null;
			const content = decodeItemContent(row.content);
			return {
				id: resourceId,
				title: content.title || '',
				mime: content.mime || 'application/octet-stream',
				filename: content.filename || '',
				fileExtension: content.file_extension || '',
				size: Number(content.size || 0),
			};
		},

		// Count orphaned resources (not referenced by any non-deleted note body)
		async countOrphanedResources(userId) {
			const result = await database.query(`
				WITH resource_ids AS (
					SELECT jop_id,
						COALESCE((convert_from(content, 'UTF8')::json ->> 'size')::bigint, 0) AS size
					FROM items
					WHERE jop_type = $2
						AND COALESCE((convert_from(content, 'UTF8')::json ->> 'deleted_time')::bigint, 0) = 0
						AND ${itemAccessExpression()}
				),
				referenced_ids AS (
					SELECT DISTINCT m[1] AS ref_id
					FROM items,
					LATERAL regexp_matches(
						convert_from(content, 'UTF8')::json ->> 'body',
						'(?::/|resources/)([0-9a-fA-F]{32})', 'g'
					) AS m
					WHERE jop_type = $3
						AND COALESCE((convert_from(content, 'UTF8')::json ->> 'deleted_time')::bigint, 0) = 0
						AND ${itemAccessExpression()}
				)
				SELECT COUNT(*)::int AS resource_count,
					COALESCE(SUM(r.size), 0)::bigint AS total_bytes
				FROM resource_ids r
				WHERE NOT EXISTS (
					SELECT 1 FROM referenced_ids ref WHERE ref.ref_id = r.jop_id
				)
			`, [userId, MODEL_TYPE_RESOURCE, MODEL_TYPE_NOTE]);
			const row = result.rows[0] || {};
			return {
				count: Number(row.resource_count || 0),
				totalBytes: Number(row.total_bytes || 0),
			};
		},

		// Get IDs of orphaned resources
		async getOrphanedResourceIds(userId) {
			const result = await database.query(`
				WITH resource_ids AS (
					SELECT jop_id
					FROM items
					WHERE jop_type = $2
						AND COALESCE((convert_from(content, 'UTF8')::json ->> 'deleted_time')::bigint, 0) = 0
						AND ${itemAccessExpression()}
				),
				referenced_ids AS (
					SELECT DISTINCT m[1] AS ref_id
					FROM items,
					LATERAL regexp_matches(
						convert_from(content, 'UTF8')::json ->> 'body',
						'(?::/|resources/)([0-9a-fA-F]{32})', 'g'
					) AS m
					WHERE jop_type = $3
						AND COALESCE((convert_from(content, 'UTF8')::json ->> 'deleted_time')::bigint, 0) = 0
						AND ${itemAccessExpression()}
				)
				SELECT r.jop_id
				FROM resource_ids r
				WHERE NOT EXISTS (
					SELECT 1 FROM referenced_ids ref WHERE ref.ref_id = r.jop_id
				)
			`, [userId, MODEL_TYPE_RESOURCE, MODEL_TYPE_NOTE]);
			return result.rows.map(r => r.jop_id);
		},
	};
};

// The indexes are on Joplin's items table, which exists only once Postgres accepts connections and Joplin
// Server has run its migrations. On a fresh install Joplock starts first, and a single attempt left the
// indexes missing until the next restart. So keep trying for a while (about 10 minutes by default).
const ensureIndexesWhenReady = async (database, { attempts = 40, delayMs = 15000, log = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) => {
	for (let attempt = 1; ; attempt++) {
		try {
			await ensureIndexes(database);
			if (attempt > 1) log('[joplock] Indexes created.');
			return true;
		} catch (err) {
			if (attempt >= attempts) {
				log(`[joplock] Index creation error: ${err.message}`);
				return false;
			}
			if (attempt === 1) log(`[joplock] Database not ready for indexes yet (${err.message}); retrying every ${Math.round(delayMs / 1000)}s`);
			await sleep(delayMs);
		}
	}
};

module.exports = {
	MODEL_TYPE_FOLDER,
	MODEL_TYPE_NOTE,
	MODEL_TYPE_RESOURCE,
	TRASH_FOLDER_ID,
	NOTE_PAGE_SIZE,
	VIRTUAL_ALL_NOTES_ID,
	VIRTUAL_TRASH_ID,
	createItemService,
	ensureIndexes,
	ensureIndexesWhenReady,
	decodeItemContent,
	isEncryptedBody,
	buildNoteSearchConditions,
	mapFolderRow,
	mapNoteHeaderRow,
	mapNoteRow,
};
