'use strict';

const { escapeHtml } = require('./shared');

const shareDialog = (notebookId, notebookTitle, isOwner = true, shareId = '', nested = false) => {
	return `<div class="folder-modal-backdrop" id="share-modal-backdrop" hidden onclick="closeShareDialog()"></div>
<div class="folder-modal" id="share-modal" hidden data-share-owner="${isOwner ? '1' : '0'}" data-share-id="${escapeHtml(shareId)}">
	<div class="folder-modal-card" style="min-width:min(420px,92vw)">
		<h3 class="folder-modal-title">Share &ldquo;${escapeHtml(notebookTitle || 'Untitled')}&rdquo;</h3>
		${isOwner ? `<p class="lock-modal-warning" style="margin:0 0 12px;opacity:.85">Invite someone by email. They get access once they accept the invitation, in Joplock or in a Joplin app.</p>
		${nested ? '<p class="share-nested-note" style="margin:0 0 12px;opacity:.85;font-size:13px">This notebook is inside another notebook. Sharing it moves it to the top level, together with its sub-notebooks and notes.</p>' : ''}
		<div class="share-invite-form" style="display:flex;gap:8px;margin-bottom:10px">
			<input type="email" id="share-invite-email" class="login-input" placeholder="user@example.com" style="flex:1" />
			<button type="button" class="btn btn-sm btn-primary" id="share-invite-btn" onclick="inviteToShare('${escapeHtml(notebookId)}')">Share</button>
		</div>
		<div class="share-invite-error" id="share-invite-error" style="display:none;color:var(--danger,#f87171);margin-bottom:10px;font-size:13px"></div>` : ''}
		<div class="share-people-list" id="share-people-list"><div class="empty-hint">Loading&hellip;</div></div>
		<div class="folder-modal-actions" style="margin-top:16px">
			<button type="button" class="btn btn-sm btn-secondary" onclick="closeShareDialog()">Close</button>
			${isOwner
				? `<button type="button" class="btn btn-sm btn-danger" id="share-stop-btn" onclick="stopSharingNotebook('${escapeHtml(notebookId)}')" hidden>Stop sharing</button>`
				: `<button type="button" class="btn btn-sm btn-danger" id="share-leave-btn" onclick="leaveShareNotebook('${escapeHtml(notebookId)}')">Leave notebook</button>`}
		</div>
		<input type="hidden" id="share-notebook-id" value="${escapeHtml(notebookId)}" />
		<input type="hidden" id="share-notebook-title" value="${escapeHtml(notebookTitle || 'Untitled')}" />
	</div>
</div>`;
};

const shareInviteesList = invitees => {
	if (!invitees || !invitees.length) return '<div class="empty-hint">No people with access yet</div>';
	return invitees.map(inv => {
		const status = Number(inv.status);
		const statusLabel = status === 1 ? 'Has access' : (status === 0 ? 'Invited' : 'Declined');
		const role = inv.can_write || inv.canWrite ? 'Editor' : 'Viewer';
		const email = inv.email || inv.user_email || inv.user_id || 'Unknown';
		const id = inv.id || '';
		return `<div class="share-person-row" data-invite-id="${escapeHtml(id)}" style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--border,rgba(255,255,255,.08))">
			<span class="share-person-email" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(email)}</span>
			<span class="share-person-role" style="opacity:.75;font-size:12px">${escapeHtml(role)}</span>
			<span class="share-person-status" style="opacity:.75;font-size:12px">${escapeHtml(statusLabel)}</span>
			${id ? `<button type="button" class="btn btn-sm btn-secondary" onclick="removeShareUser('${escapeHtml(id)}')" title="Remove">Remove</button>` : ''}
		</div>`;
	}).join('');
};

// Placeholder at the top of the notebook list (desktop nav, mobile folders). It asks
// for the banner as soon as it is in the page, so every list render shows fresh
// invitations without the many callers of the list templates having to know them.
const shareInboxSlot = () => '<div class="share-inbox-slot" hx-get="/fragments/shares/inbox-banner" hx-trigger="load" hx-swap="outerHTML"></div>';

const invitationFrom = inv => inv.ownerName && inv.ownerEmail
	? `${inv.ownerName} (${inv.ownerEmail})`
	: (inv.ownerName || inv.ownerEmail || 'someone');

const shareInboxBanner = invitations => {
	if (!invitations || !invitations.length) return '';
	const first = invitations[0];
	// The notebook first: the nav is narrow and an email address would push it out of view.
	// Who shared it is in the tooltip and the inbox.
	const from = first.ownerName || first.ownerEmail || '';
	const text = invitations.length === 1
		? `${first.notebookTitle ? `&ldquo;${escapeHtml(first.notebookTitle)}&rdquo;` : 'A notebook'} shared with you`
		: `${invitations.length} notebooks shared with you`;
	const tip = invitations.length === 1 && from ? `Shared with you by ${escapeHtml(from)}` : 'Share invitations';
	return `<button type="button" class="share-inbox-banner" onclick="openShareInbox()" title="${tip}">
	<span class="share-inbox-banner-text">${text}</span>
	<span class="share-inbox-banner-action">Review</span>
</button>`;
};

const shareInboxModal = invitations => {
	const body = (!invitations || !invitations.length)
		? '<div class="empty-hint">No pending invitations</div>'
		: invitations.map(inv => `<div class="share-inbox-item" data-invite-id="${escapeHtml(inv.id)}">
			<div class="share-inbox-item-text">
				<div class="share-inbox-notebook">${escapeHtml(inv.notebookTitle || 'Shared notebook')}</div>
				<div class="share-inbox-from">from ${escapeHtml(invitationFrom(inv))}</div>
				${inv.encrypted ? '<div class="share-inbox-encrypted">End-to-end encrypted: accept it in a Joplin app.</div>' : ''}
			</div>
			${inv.encrypted ? '' : `<button type="button" class="btn btn-sm btn-primary share-inbox-accept" onclick="acceptShareInvite('${escapeHtml(inv.id)}')">Accept</button>`}
			<button type="button" class="btn btn-sm btn-secondary share-inbox-reject" onclick="rejectShareInvite('${escapeHtml(inv.id)}')">Decline</button>
		</div>`).join('');
	return `<div class="folder-modal-backdrop" id="share-inbox-backdrop" hidden onclick="closeShareInbox()"></div>
<div class="folder-modal" id="share-inbox-modal" hidden>
	<div class="folder-modal-card share-inbox-card">
		<h3 class="folder-modal-title">Shared with you</h3>
		<div class="share-inbox-error" id="share-inbox-error" hidden></div>
		<div class="share-inbox-body" id="share-inbox-body">${body}</div>
		<div class="folder-modal-actions">
			<button type="button" class="btn btn-sm btn-secondary" onclick="closeShareInbox()">Close</button>
		</div>
	</div>
</div>`;
};

module.exports = { shareDialog, shareInviteesList, shareInboxSlot, shareInboxBanner, shareInboxModal };
