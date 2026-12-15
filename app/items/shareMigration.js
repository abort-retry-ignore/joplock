'use strict';

// Repairs shares made by Joplock before invitations had to be accepted.
//
// Joplock used to mark every invitation accepted with a database write and then
// write its own `user_items` rows, keyed by the Joplin `jop_id`. Joplin Server keys
// those rows by `items.id` and only writes them when an invitation is accepted
// through its API, so none of it reached the recipient's Joplin apps, and now that
// Joplock reads the server's rows (itemService.itemAccessExpression) it no longer
// reaches Joplock either. (GitHub issues #4 and #5.)
//
// So, once per start (both steps are idempotent):
//  1. An invitation Joplock accepted on its own, which the server never acted on,
//     goes back to pending. The recipient then sees it in Joplock and in their
//     Joplin apps and accepts it properly. Fingerprint: the recipient has
//     Joplock's own row for the share's notebook (its jop_id) but not the server's
//     (its items.id, `shares.item_id`). Anyone the server did give the notebook to
//     is left alone.
//  2. Joplock's own rows are deleted: they name no `items.id`, so nothing reads them,
//     and Joplin Server's share checks count rows per user.
const migrateLegacyShareAccess = async (database, { log = () => {} } = {}) => {
	const reset = await database.query(
		`UPDATE share_users su SET status = 0, updated_time = $1
		 FROM shares s
		 WHERE s.id = su.share_id AND su.status = 1
		   AND EXISTS (SELECT 1 FROM user_items ui WHERE ui.user_id = su.user_id AND ui.item_id = s.folder_id)
		   AND NOT EXISTS (SELECT 1 FROM user_items ui WHERE ui.user_id = su.user_id AND ui.item_id = s.item_id)`,
		[Date.now()],
	);
	const removed = await database.query(
		`DELETE FROM user_items ui
		 WHERE NOT EXISTS (SELECT 1 FROM items i WHERE i.id = ui.item_id)
		   AND EXISTS (SELECT 1 FROM items i WHERE i.jop_id = ui.item_id)`,
	);
	if (reset.rowCount) log(`[joplock] Sharing: ${reset.rowCount} invitation(s) accepted by an older Joplock are pending again, so the recipients can accept them`);
	if (removed.rowCount) log(`[joplock] Sharing: removed ${removed.rowCount} access row(s) written by an older Joplock`);
	return { reset: reset.rowCount || 0, removed: removed.rowCount || 0 };
};

module.exports = { migrateLegacyShareAccess };
