// Sharing goes through Joplin Server's own accept flow (GitHub issues #4 and #5).
//
// Joplock used to mark every invitation accepted with a database write and keep its
// own `user_items` rows keyed by jop_id. Joplin Server keys those rows by items.id and
// only writes them when an invitation is accepted through its API, so a notebook
// shared from Joplock never reached the recipient's Joplin apps, and one shared from
// a Joplin app never showed in Joplock. These tests pin the replacement: invitations
// stay pending, the recipient answers through the API with their own session, every
// removal goes through the API, and Joplock reads the server's rows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createServer } = require('../app/createServer');
const { createItemService } = require('../app/items/itemService');
const { migrateLegacyShareAccess } = require('../app/items/shareMigration');

const USERS = {
	'owner-session': { id: 'owner', email: 'owner@example.com' },
	'bob-session': { id: 'bob', email: 'bob@example.com' },
};

const request = (port, { path: requestPath, method = 'GET', session = 'owner-session', body = null }) => new Promise((resolve, reject) => {
	const headers = { Cookie: `sessionId=${session}` };
	if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
	const req = http.request({ hostname: '127.0.0.1', port, path: requestPath, method, headers }, res => {
		const chunks = [];
		res.on('data', c => chunks.push(c));
		res.on('end', () => {
			const text = Buffer.concat(chunks).toString('utf8');
			let data = null;
			try { data = JSON.parse(text); } catch { /* html */ }
			resolve({ statusCode: res.statusCode, text, data });
		});
	});
	req.on('error', reject);
	if (body) req.write(body);
	req.end();
});

// A stand-in for the self-hosted Joplin Server: records every call, answers from `replies`.
const startUpstream = replies => new Promise(resolve => {
	const calls = [];
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on('data', c => chunks.push(c));
		req.on('end', () => {
			const raw = Buffer.concat(chunks).toString('utf8');
			const call = { method: req.method, url: req.url, auth: req.headers['x-api-auth'], body: raw ? JSON.parse(raw) : null };
			calls.push(call);
			const reply = (replies[`${req.method} ${req.url}`] || (() => ({ status: 200, body: {} })))(call);
			res.writeHead(reply.status, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify(reply.body || {}));
		});
	});
	server.listen(0, '127.0.0.1', () => resolve({ server, calls, origin: `http://127.0.0.1:${server.address().port}` }));
});

// `answer(text, params)` scripts the database; every statement is recorded.
const withServer = async ({ answer = () => null, replies = {}, folders = {} } = {}, fn) => {
	const upstream = await startUpstream(replies);
	const sql = [];
	const database = {
		query: async (text, params = []) => {
			sql.push({ text, params });
			const rows = answer(text, params);
			return { rows: rows || [], rowCount: (rows || []).length };
		},
	};
	const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'joplock-public-'));
	fs.writeFileSync(path.join(publicDir, 'htmx.min.js'), '// stub');
	const server = createServer({
		publicDir,
		joplinPublicBasePath: '/joplin',
		joplinPublicBaseUrl: upstream.origin,
		joplinServerPublicUrl: upstream.origin,
		joplinServerOrigin: upstream.origin,
		itemService: {
			foldersByUserId: async () => [],
			folderByUserIdAndJopId: async (userId, id) => (folders[id] && folders[id].ownerId === userId ? { ...folders[id] } : null),
			folderNoteCountsByUserId: async () => new Map([['__all__', 0], ['__trash__', 0]]),
			noteByUserIdAndJopId: async () => null,
		},
		itemWriteService: {},
		sessionService: {
			userBySessionId: async sid => (USERS[sid] ? { ...USERS[sid], sessionId: sid } : null),
			touchSession: async () => {}, getLastSeen: async () => null, deleteSession: async () => {},
		},
		settingsService: { settingsByUserId: async () => ({}), appSettings: async () => ({ authRateLimitAttempts: 20 }), getTotpSeed: async () => null },
		historyService: { saveSnapshot: async () => {}, listSnapshots: async () => [], getSnapshot: async () => null },
		database,
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	try {
		await fn({ port: server.address().port, calls: upstream.calls, sql });
	} finally {
		server.closeAllConnections();
		await new Promise(resolve => server.close(resolve));
		await new Promise(resolve => upstream.server.close(resolve));
	}
};

const wroteTo = (sql, pattern) => sql.some(q => pattern.test(q.text));

// --- reading: Joplin Server's rows decide what a recipient sees ---

test('a recipient sees what Joplin Server gave them: user_items rows are matched on items.id, not jop_id', async () => {
	const seen = [];
	const itemService = createItemService({ query: async text => { seen.push(text); return { rows: [] }; } });
	await itemService.foldersByUserId('bob');
	const access = seen.find(t => /user_items/.test(t));
	assert.match(access, /items\.id IN \(\s*SELECT ui\.item_id FROM user_items ui\s*WHERE ui\.user_id = \$1/);
	assert.doesNotMatch(access, /jop_id IN/);
});

test('the item service hands its database to the share checks (recipient "Can edit", the dialog\'s share to leave)', () => {
	const database = { query: async () => ({ rows: [] }) };
	assert.equal(createItemService(database).database, database);
});

// --- inviting ---

test('inviting someone leaves the invitation pending and writes no access of its own', async () => {
	await withServer({
		answer: text => (/SELECT 1 FROM shares WHERE id = \$1 AND owner_id/.test(text) ? [{ '?column?': 1 }]
			: /SELECT folder_id FROM shares/.test(text) ? [{ folder_id: 'nb1' }] : null),
		// like Joplin Server: the saved row, without the status column's default
		replies: { 'POST /api/shares/S1/users': () => ({ status: 200, body: { id: 'SU1', share_id: 'S1', user_id: 'bob' } }) },
	}, async ({ port, calls, sql }) => {
		const res = await request(port, { path: '/api/web/shares/S1/invites', method: 'POST', body: 'email=bob%40example.com&can_write=0' });
		assert.equal(res.statusCode, 200);
		assert.equal(res.data.status, 0, 'pending');
		const invite = calls.find(c => c.method === 'POST');
		assert.deepEqual(invite.body, { email: 'bob@example.com' });
		assert.equal(invite.auth, 'owner-session');
		assert.ok(!wroteTo(sql, /UPDATE share_users SET status/), 'never accepted on the recipient\'s behalf');
		assert.ok(!wroteTo(sql, /INSERT INTO user_items/), 'no access rows of its own');
		const canWrite = sql.find(q => /UPDATE share_users SET can_write/.test(q.text));
		assert.deepEqual(canWrite.params, [0, 'SU1'], '"Can edit" is still recorded');
	});
});

// --- the recipient answers ---

const bobsInvitation = (extra = {}) => (text, params) => {
	if (/FROM share_users WHERE id = \$1 AND user_id = \$2/.test(text)) {
		return params[0] === 'SU1' && params[1] === 'bob' ? [{ id: 'SU1', status: 0, master_key: '', ...extra }] : [];
	}
	return null;
};

test('accepting goes through Joplin Server with the recipient\'s own session', async () => {
	await withServer({ answer: bobsInvitation() }, async ({ port, calls, sql }) => {
		const res = await request(port, { path: '/api/web/shares/invites/SU1/accept', method: 'POST', session: 'bob-session' });
		assert.equal(res.statusCode, 200);
		assert.deepEqual(calls.map(c => [c.method, c.url, c.auth, c.body]), [['PATCH', '/api/share_users/SU1', 'bob-session', { status: 1 }]]);
		assert.ok(!wroteTo(sql, /UPDATE share_users|INSERT INTO user_items/));
	});
});

test('declining goes through Joplin Server too', async () => {
	await withServer({ answer: bobsInvitation() }, async ({ port, calls }) => {
		const res = await request(port, { path: '/api/web/shares/invites/SU1/reject', method: 'POST', session: 'bob-session' });
		assert.equal(res.statusCode, 200);
		assert.deepEqual(calls.map(c => [c.method, c.url, c.body]), [['PATCH', '/api/share_users/SU1', { status: 2 }]]);
	});
});

test('nobody can answer an invitation addressed to someone else', async () => {
	await withServer({ answer: bobsInvitation() }, async ({ port, calls, sql }) => {
		for (const answer of ['accept', 'reject']) {
			const res = await request(port, { path: `/api/web/shares/invites/SU1/${answer}`, method: 'POST', session: 'owner-session' });
			assert.equal(res.statusCode, 404, answer);
		}
		assert.equal(calls.length, 0);
		assert.ok(!wroteTo(sql, /DELETE|UPDATE/));
	});
});

test('an end-to-end encrypted invitation is not accepted in Joplock (only a Joplin app can re-encrypt its key)', async () => {
	await withServer({ answer: bobsInvitation({ master_key: '{"id":"mk"}' }) }, async ({ port, calls }) => {
		const res = await request(port, { path: '/api/web/shares/invites/SU1/accept', method: 'POST', session: 'bob-session' });
		assert.equal(res.statusCode, 409);
		assert.match(res.data.error, /Joplin app/);
		assert.equal(calls.length, 0);
	});
});

test('an invitation from a Joplin app without encryption carries the key "null": it can be accepted in Joplock', async () => {
	for (const masterKey of ['null', '']) {
		await withServer({ answer: bobsInvitation({ master_key: masterKey }) }, async ({ port, calls }) => {
			const res = await request(port, { path: '/api/web/shares/invites/SU1/accept', method: 'POST', session: 'bob-session' });
			assert.equal(res.statusCode, 200, JSON.stringify(masterKey));
			assert.equal(calls.length, 1);
		});
	}
});

test('a Joplin Server refusal is passed on', async () => {
	await withServer({
		answer: bobsInvitation(),
		replies: { 'PATCH /api/share_users/SU1': () => ({ status: 403, body: { error: 'the recipient account is disabled' } }) },
	}, async ({ port }) => {
		const res = await request(port, { path: '/api/web/shares/invites/SU1/accept', method: 'POST', session: 'bob-session' });
		assert.equal(res.statusCode, 403);
		assert.match(res.data.error, /disabled/);
	});
});

// --- the invitation list, banner and inbox ---

const pending = text => (/FROM share_users su\s+JOIN shares s ON s.id = su.share_id\s+LEFT JOIN users u/.test(text)
	? [
		{ id: 'SU1', share_id: 'S1', master_key: '', folder_id: 'nb1', owner_id: 'owner', owner_email: 'owner@example.com', owner_name: 'Olive' },
		{ id: 'SU2', share_id: 'S2', master_key: '{"id":"mk"}', folder_id: 'nb2', owner_id: 'owner', owner_email: 'owner@example.com', owner_name: '' },
		{ id: 'SU3', share_id: 'S3', master_key: 'null', folder_id: 'nb3', owner_id: 'owner', owner_email: 'owner@example.com', owner_name: '' },
	] : null);
const OWNER_FOLDERS = {
	nb1: { id: 'nb1', title: 'Recipes', ownerId: 'owner' },
	nb2: { id: 'nb2', title: '', ownerId: 'owner', e2ee: true },
	nb3: { id: 'nb3', title: 'From the Joplin app', ownerId: 'owner' },
};

test('a recipient can list the invitations waiting for them', async () => {
	await withServer({ answer: pending, folders: OWNER_FOLDERS }, async ({ port, sql }) => {
		const res = await request(port, { path: '/api/web/shares/invitations', session: 'bob-session' });
		assert.equal(res.statusCode, 200);
		assert.deepEqual(res.data.items.map(i => [i.id, i.notebookTitle, i.ownerName, i.encrypted]), [
			['SU1', 'Recipes', 'Olive', false], ['SU2', '', '', true], ['SU3', 'From the Joplin app', '', false],
		]);
		const list = sql.find(q => /LEFT JOIN users u/.test(q.text));
		assert.deepEqual(list.params, ['bob', 0], 'only my pending ones');
	});
});

test('with one invitation the banner names the notebook first; who shared it is in the tooltip', () => {
	const { shareInboxBanner } = require('../app/templates');
	const html = shareInboxBanner([{ id: 'SU1', notebookTitle: 'Recipes <&>', ownerName: '', ownerEmail: 'olive@example.com' }]);
	assert.match(html, /&ldquo;Recipes &lt;&amp;&gt;&rdquo; shared with you/);
	assert.match(html, /title="Shared with you by olive@example.com"/);
	assert.match(shareInboxBanner([{ id: 'SU1', notebookTitle: '', ownerEmail: '' }]), /A notebook shared with you/);
});

test('the notebook list shows a banner while invitations wait, and nothing otherwise', async () => {
	await withServer({ answer: pending, folders: OWNER_FOLDERS }, async ({ port }) => {
		const res = await request(port, { path: '/fragments/shares/inbox-banner', session: 'bob-session' });
		assert.match(res.text, /class="share-inbox-banner"/);
		assert.match(res.text, /3 notebooks shared with you/);
		assert.match(res.text, /onclick="openShareInbox\(\)"/);
	});
	await withServer({}, async ({ port }) => {
		const res = await request(port, { path: '/fragments/shares/inbox-banner', session: 'bob-session' });
		assert.equal(res.statusCode, 200);
		assert.equal(res.text, '');
	});
});

test('the inbox offers Accept and Decline, but only Decline for an encrypted notebook', async () => {
	await withServer({ answer: pending, folders: OWNER_FOLDERS }, async ({ port }) => {
		const res = await request(port, { path: '/fragments/shares/inbox', session: 'bob-session' });
		const rows = res.text.split('class="share-inbox-item"').slice(1);
		assert.equal(rows.length, 3);
		assert.match(rows[2], /acceptShareInvite\('SU3'\)/, 'the key "null" means not encrypted');
		assert.match(rows[0], /Recipes/);
		assert.match(rows[0], /from Olive \(owner@example\.com\)/);
		assert.match(rows[0], /acceptShareInvite\('SU1'\)/);
		assert.match(rows[0], /rejectShareInvite\('SU1'\)/);
		assert.doesNotMatch(rows[1], /acceptShareInvite/);
		assert.match(rows[1], /accept it in a Joplin app/);
		assert.match(rows[1], /rejectShareInvite\('SU2'\)/);
	});
});

// --- removing access goes through Joplin Server ---

test('the owner removing someone goes through Joplin Server (which also tells their Joplin apps)', async () => {
	await withServer({ answer: text => (/s.owner_id = \$2/.test(text) ? [{ '?column?': 1 }] : null) }, async ({ port, calls, sql }) => {
		const res = await request(port, { path: '/api/web/shares/invites/SU1', method: 'DELETE' });
		assert.equal(res.statusCode, 200);
		assert.deepEqual(calls.map(c => [c.method, c.url, c.auth]), [['DELETE', '/api/share_users/SU1', 'owner-session']]);
		assert.ok(!wroteTo(sql, /DELETE FROM/), 'no database deletes behind the server\'s back');
	});
});

test('"Can edit" is the only thing the owner changes on an invitation directly', async () => {
	await withServer({ answer: text => (/s.owner_id = \$2/.test(text) ? [{ '?column?': 1 }] : null) }, async ({ port, sql }) => {
		const bad = await request(port, { path: '/api/web/shares/invites/SU1', method: 'PATCH', body: 'status=1' });
		assert.equal(bad.statusCode, 400);
		assert.ok(!wroteTo(sql, /UPDATE share_users SET status/), 'an owner cannot accept for the recipient');
		const ok = await request(port, { path: '/api/web/shares/invites/SU1', method: 'PATCH', body: 'can_write=0' });
		assert.equal(ok.statusCode, 200);
		assert.deepEqual(sql.find(q => /UPDATE share_users SET can_write/.test(q.text)).params, [0, 'SU1']);
	});
});

test('stopping a share goes through Joplin Server; the owner\'s share ids are cleared only once it agreed', async () => {
	const ownerOfShare = text => (/SELECT 1 FROM shares WHERE id = \$1 AND owner_id/.test(text) ? [{ '?column?': 1 }] : null);
	await withServer({ answer: ownerOfShare }, async ({ port, calls, sql }) => {
		const res = await request(port, { path: '/api/web/shares/S1', method: 'DELETE' });
		assert.equal(res.statusCode, 200);
		assert.deepEqual(calls.map(c => [c.method, c.url]), [['DELETE', '/api/shares/S1']]);
		assert.ok(wroteTo(sql, /SELECT i.jop_id FROM items i WHERE i.owner_id/), 'share ids cleared');
		assert.ok(!wroteTo(sql, /DELETE FROM (user_items|share_users)/));
	});
	await withServer({ answer: ownerOfShare, replies: { 'DELETE /api/shares/S1': () => ({ status: 500, body: { error: 'boom' } }) } }, async ({ port, sql }) => {
		const res = await request(port, { path: '/api/web/shares/S1', method: 'DELETE' });
		assert.equal(res.statusCode, 500);
		assert.ok(!wroteTo(sql, /SELECT i.jop_id FROM items i WHERE i.owner_id/), 'nothing cleared when the share still exists');
	});
});

// --- leaving ---

const membership = root => text => (/FROM share_users su\s+JOIN shares s ON s.id = su.share_id\s+LEFT JOIN items root/.test(text)
	? [{ folder_id: 'nb1', owner_id: 'owner', ...root }] : null);

test('leaving is Joplin\'s own "Leave notebook": the recipient deletes the shared top notebook with their session', async () => {
	await withServer({ answer: membership({ jop_share_id: 'S1', jop_parent_id: '' }) }, async ({ port, calls, sql }) => {
		const res = await request(port, { path: '/api/web/shares/S1/leave', method: 'POST', session: 'bob-session' });
		assert.equal(res.statusCode, 200);
		assert.deepEqual(calls.map(c => [c.method, c.url, c.auth]), [['DELETE', '/api/items/root:/nb1.md:', 'bob-session']]);
		assert.ok(!wroteTo(sql, /DELETE FROM/));
	});
});

test('leaving never sends that delete when Joplin Server would not see a shared top notebook (it would delete it for everyone)', async () => {
	for (const root of [{ jop_share_id: null, jop_parent_id: '' }, { jop_share_id: 'S1', jop_parent_id: 'parent' }, { jop_share_id: 'OTHER', jop_parent_id: '' }]) {
		await withServer({ answer: membership(root) }, async ({ port, calls }) => {
			const res = await request(port, { path: '/api/web/shares/S1/leave', method: 'POST', session: 'bob-session' });
			assert.equal(res.statusCode, 409, JSON.stringify(root));
			assert.equal(calls.length, 0, JSON.stringify(root));
		});
	}
});

// --- repairing shares made by older Joplock versions ---

test('the startup repair turns invitations Joplock accepted by itself back into pending ones, then drops its own rows', async () => {
	const sql = [];
	const database = { query: async (text, params) => { sql.push({ text, params }); return { rowCount: 0, rows: [] }; } };
	await migrateLegacyShareAccess(database);
	assert.equal(sql.length, 2);
	const [reset, removed] = sql;
	assert.match(reset.text, /UPDATE share_users su SET status = 0/);
	assert.match(reset.text, /su\.status = 1/);
	// fingerprint: Joplock's own row for the shared notebook (jop_id = shares.folder_id) ...
	assert.match(reset.text, /EXISTS \(SELECT 1 FROM user_items ui WHERE ui\.user_id = su\.user_id AND ui\.item_id = s\.folder_id\)/);
	// ... and none of the server's (items.id = shares.item_id): anyone the server served is left alone
	assert.match(reset.text, /NOT EXISTS \(SELECT 1 FROM user_items ui WHERE ui\.user_id = su\.user_id AND ui\.item_id = s\.item_id\)/);
	// only rows that name a jop_id and no items.id are removed
	assert.match(removed.text, /DELETE FROM user_items ui\s+WHERE NOT EXISTS \(SELECT 1 FROM items i WHERE i\.id = ui\.item_id\)\s+AND EXISTS \(SELECT 1 FROM items i WHERE i\.jop_id = ui\.item_id\)/);
});
