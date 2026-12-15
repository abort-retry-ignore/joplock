// HTML fragment generators for htmx partial responses
'use strict';

const {
	escapeHtml,
	folderOutlineIcon,
	allNotesIcon,
	trashFolderId,
	stripMarkdownForTitle,
	renderMarkdown,
	svgLockClosed,
	svgLockOpen,
	svgPin,
} = require('./shared');
const { shareInboxSlot } = require('./shares');
const { renderHtmlNote } = require('../htmlNoteRenderer');
const { buildFolderTree, flattenFolderTree, rollupCounts, folderOptionLabel, folderPathString, inAlphabeticalOrder } = require('../items/folderTree');


const noteDomId = (noteId, contextFolderId = '') => {
	const safeContext = `${contextFolderId || 'root'}`.replace(/[^a-zA-Z0-9_-]/g, '-');
	return `note-item-${safeContext}-${noteId}`;
};

const realNotebookOptions = folders => (folders || [])
	.filter(f => f.id !== trashFolderId && !f.isVirtualAllNotes);

// <option> markup for the notebook pickers: real notebooks only, in tree order (always
// alphabetical siblings, whatever order the sidebar uses),
// with nesting shown as indentation (an <option> cannot nest) and the full path
// in the tooltip so same-named notebooks stay distinguishable.
const notebookOptionsHtml = (folders, selectedId = null) => flattenFolderTree(inAlphabeticalOrder(realNotebookOptions(folders))).map(f =>
	`<option value="${escapeHtml(f.id)}"${selectedId !== null && f.id === selectedId ? ' selected' : ''}${f.isVault ? ' data-is-vault="1"' : ''} data-depth="${f.depth}" title="${escapeHtml(folderPathString(f.path))}">${escapeHtml(folderOptionLabel(f))}</option>`,
).join('');

// Column 1: folder list item
const folderListItem = (folder, selectedFolderId) => {
	const active = folder.id === selectedFolderId ? ' active' : '';
	return `<button id="folder-item-${escapeHtml(folder.id)}" class="sidebar-item${active}" data-folder-id="${escapeHtml(folder.id)}"
		hx-get="/fragments/notes?folderId=${encodeURIComponent(folder.id)}"
		hx-target="#notelist-panel"
		hx-swap="innerHTML"
		hx-on::after-request="document.querySelectorAll('.sidebar-item').forEach(b=>b.classList.remove('active'));this.classList.add('active')">
		<span class="sidebar-item-icon">${folderOutlineIcon}</span>
		<span class="sidebar-item-name">${escapeHtml(folder.title || 'Untitled')}</span>
		<span class="sidebar-item-count">${folder.noteCount !== undefined ? folder.noteCount : ''}</span>
	</button>`;
};

// Column 1: full folder list
const folderListFragment = (folders, selectedFolderId) => {
	if (!folders.length) {
		return '<div class="empty-hint">No notebooks yet</div>';
	}
	return folders.map(f => folderListItem(f, selectedFolderId)).join('');
};

// Column 2: single note in the note list
const noteListItem = (note, selectedNoteId, contextFolderId = '', selectedContextFolderId = null) => {
	const active = note.id === selectedNoteId && (selectedContextFolderId === null || contextFolderId === selectedContextFolderId) ? ' active' : '';
	const editorPath = `/fragments/editor/${encodeURIComponent(note.id)}${contextFolderId ? `?currentFolderId=${encodeURIComponent(contextFolderId)}` : ''}`;
	const protectedByVault = !!(note.isEncrypted || note.inVault);
	const lockIcon = (protectedByVault || note.e2ee) ? '<span class="note-lock-icon" data-note-id="' + escapeHtml(note.id) + '">' + svgLockClosed + '</span>' : '';
	return `<button id="${escapeHtml(noteDomId(note.id, contextFolderId))}" class="notelist-item${active}${note.e2ee ? ' notelist-item-e2ee' : ''}" data-note-id="${escapeHtml(note.id)}"${note.isEncrypted ? ' data-encrypted="1"' : ''}${note.e2ee ? ' data-e2ee="1"' : ''}${protectedByVault && note.parentId ? ` data-vault-id="${escapeHtml(note.parentId)}"` : ''}
		hx-get="${editorPath}"
		hx-target="#editor-panel"
		hx-swap="innerHTML"
		hx-on::before-request="window._pendingNoteSearchTerm=this.closest('[data-folder-id=__search_results__]')?((document.getElementById('nav-search')||{}).value||''):''"
		hx-on::after-request="document.querySelectorAll('.notelist-item').forEach(b=>b.classList.remove('active'));this.classList.add('active');if(isMobileShellMode())closeNav()">
		${lockIcon}<span class="notelist-item-title">${escapeHtml(stripMarkdownForTitle(note.title || 'Untitled') || 'Untitled')}</span>
	</button>`;
};

// Column 2: note list with header (new note button + search)
const noteListFragment = (notes, selectedNoteId, folderId) => {
	const header = `<div class="notelist-header">
		${folderId ? `<button class="btn btn-sm"
			hx-post="/fragments/notes"
			hx-vals='${escapeHtml(JSON.stringify({ parentId: folderId }))}'
			hx-target="#notelist-panel"
			hx-swap="innerHTML"
			hx-on::after-request="if(isMobileShellMode())closeNav()">+ New note</button>` : ''}
		<input type="text" class="notelist-search" placeholder="Search..."
			hx-get="/fragments/search"
			hx-trigger="keyup[key==='Enter'], input changed delay:300ms[(event.target.value.length>=3||event.target.value.length===0)&&window.joplockLiveSearch]"
			hx-target="#notelist-items"
			hx-swap="innerHTML"
			hx-include="this"
			name="q"
			${folderId ? `data-folder-id="${escapeHtml(folderId)}"` : ''} />
	</div>`;

	const items = notes.length
		? notes.map(n => noteListItem(n, selectedNoteId, folderId)).join('')
		: '<div class="empty-hint">No notes</div>';

	return `${header}<div class="notelist-items" id="notelist-items">${items}</div>`;
};

const noteSyncStateFragment = note => `<span id="editor-sync-state"><input type="hidden" name="baseUpdatedTime" value="${escapeHtml(note.updatedTime || 0)}" /><input type="hidden" name="forceSave" value="" /><input type="hidden" name="createCopy" value="" /></span>`;

const noteMetaText = note => {
	const createdTime = Number(note && note.createdTime || 0);
	const updatedTime = Number(note && note.updatedTime || 0);
	if (!createdTime && !updatedTime) return '';
	const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
	const fmt = ts => {
		if (!ts) return '';
		const date = new Date(ts);
		return `${String(date.getDate()).padStart(2, '0')}-${months[date.getMonth()]}-${String(date.getFullYear()).slice(-2)}`;
	};
	return `Created ${fmt(createdTime)} | Edited ${fmt(updatedTime)}`;
};

const noteMetaFragment = (note, id = 'note-meta') => `<span id="${escapeHtml(id)}" class="note-meta" data-created-time="${escapeHtml(note.createdTime || 0)}" data-updated-time="${escapeHtml(note.updatedTime || 0)}">${escapeHtml(noteMetaText(note))}</span>`;

const autosaveConflictFragment = (noteId, canCreateCopy = true) => `<span class="autosave-conflict"><span class="autosave-error">Conflict</span><button type="button" class="btn btn-sm" hx-put="/fragments/editor/${encodeURIComponent(noteId)}" hx-include="#note-editor-form" hx-target="#autosave-status" hx-swap="innerHTML" hx-vals='{"forceSave":"1"}' hx-on:click="if(getPV())syncPV()">Overwrite</button>${canCreateCopy ? `<button type="button" class="btn btn-sm" hx-put="/fragments/editor/${encodeURIComponent(noteId)}" hx-include="#note-editor-form" hx-target="#autosave-status" hx-swap="innerHTML" hx-vals='{"createCopy":"1"}' hx-on:click="if(getPV())syncPV()">Create copy</button>` : ''}</span>`;

const fmtHistoryTime = ts => {
	const d = new Date(Number(ts));
	const yyyy = d.getFullYear();
	const mm = String(d.getMonth() + 1).padStart(2, '0');
	const dd = String(d.getDate()).padStart(2, '0');
	const hh = String(d.getHours()).padStart(2, '0');
	const mi = String(d.getMinutes()).padStart(2, '0');
	return `${yyyy}/${mm}/${dd} ${hh}:${mi}`;
};

const historyModalFragment = (noteId, snapshots) => {
	const list = snapshots.length === 0
		? '<div class="history-empty">No saved snapshots yet.</div>'
		: snapshots.map((s, i) => `<button type="button" class="history-item${i === 0 ? ' history-item-active' : ''}" data-snapshot-id="${escapeHtml(s.id)}" onclick="selectHistorySnapshot('${escapeHtml(s.id)}')">${escapeHtml(fmtHistoryTime(s.savedTime))}<span class="history-item-title">${escapeHtml((s.title || 'Untitled').slice(0, 40))}</span></button>`).join('');
	return `<div class="history-body">
		<div class="history-list" id="history-list">${list}</div>
		<div class="history-preview" id="history-preview">${snapshots.length > 0 ? `<div hx-get="/fragments/history-snapshot/${encodeURIComponent(snapshots[0].id)}" hx-trigger="load" hx-swap="outerHTML"></div>` : '<div class="history-empty">Select a snapshot to preview.</div>'}</div>
	</div>
	<div class="history-actions" id="history-actions">
		<span class="history-selected-label" id="history-selected-label">${snapshots.length > 0 ? escapeHtml(fmtHistoryTime(snapshots[0].savedTime)) : 'No snapshots'}</span>
		${snapshots.length > 0 ? `<button type="button" class="btn btn-sm" onclick="restoreHistorySnapshot('${escapeHtml(noteId)}')">Restore this version</button>` : ''}
		<button type="button" class="btn btn-sm btn-secondary" onclick="closeHistoryModal()">Close</button>
	</div>`;
};

const historySnapshotPreviewFragment = snapshot => {
	const body = (snapshot.body || '').replace(/&nbsp;/g, ' ');
	const preview = body.slice(0, 3000) + (body.length > 3000 ? '\n…' : '');
	return `<div class="history-snapshot-content"><pre class="history-snapshot-body">${escapeHtml(preview)}</pre></div>`;
};

// folderNotesPageFragment: renders a page of note items + optional "load more" button.
// Used by /fragments/folder-notes for lazy loading.
const folderNotesPageFragment = (notes, contextFolderId, selectedNoteId, hasMore, nextOffset, totalCount) => {
	const items = (notes || []).map(n => noteListItem(n, selectedNoteId, contextFolderId, null)).join('');
	if (!hasMore) return items || '<div class="empty-hint nav-empty">No notes</div>';
	const remaining = totalCount - nextOffset;
	const loadMoreBtn = `<button class="notelist-load-more"
		hx-get="/fragments/folder-notes?folderId=${encodeURIComponent(contextFolderId)}&offset=${nextOffset}&selectedNoteId=${encodeURIComponent(selectedNoteId || '')}"
		hx-target="closest .nav-folder-notes"
		hx-swap="beforeend"
		hx-on::after-request="this.remove()">Load ${Math.min(remaining, 100)} more&hellip;</button>`;
	return (items || '<div class="empty-hint nav-empty">No notes</div>') + loadMoreBtn;
};

const navigationFragment = (folders, countsOrNotes, selectedFolderId, selectedNoteId, query = '', selectedNoteContextFolderId = null) => {
	// countsOrNotes is either a Map (lazy mode: counts per folder) or an array (search results mode).
	const isSearchMode = Array.isArray(countsOrNotes);
	const searchNotesList = isSearchMode ? countsOrNotes : [];
	const counts = isSearchMode ? new Map() : (countsOrNotes || new Map());

	const hasQuery = !!`${query || ''}`.trim();

	const folderSections = (hasQuery && isSearchMode) ? (() => {
		const results = searchNotesList.filter(n => !n.deletedTime);
		const count = results.length;
		if (!count) return '<div class="empty-hint">No results</div>';
		return `<div class="nav-folder collapsed" data-folder-id="__search_results__" data-folder-title="Search Results" data-selected="1" data-all-notes="1">
			<div class="nav-folder-row" onclick="toggleNavFolder('__search_results__')">
				<button type="button" class="nav-folder-toggle" tabindex="-1">&#9656;</button>
				<span class="sidebar-item-icon">${allNotesIcon}</span>
				<span class="nav-folder-title">Search Results</span>
				<span class="sidebar-item-count">${count}</span>
			</div>
			<div class="nav-folder-notes">
				${results.map(n => noteListItem(n, selectedNoteId, '__search_results__', selectedNoteContextFolderId)).join('')}
			</div>
		</div>`;
	})() : (() => {
		// Rolled-up counts: a collapsed parent shows everything beneath it, like
		// Joplin. `counts` stays the DIRECT count per folder (it also drives
		// note pagination), so it is only read here, never replaced.
		const directCounts = new Map();
		for (const folder of (folders || [])) {
			if (folder.isVirtualAllNotes || folder.id === trashFolderId) continue;
			directCounts.set(folder.id, counts.get(folder.id) || folder.noteCount || 0);
		}
		const totals = rollupCounts(folders, directCounts);

		const renderFolder = node => {
			const folder = node.folder;
			const folderId = folder.id;
			const countKey = folder.isVirtualAllNotes ? '__all__' : (folderId === trashFolderId ? '__trash__' : folderId);
			const directCount = counts.get(countKey) || folder.noteCount || 0;
			const isTrash = folderId === trashFolderId;
			const isAllNotes = !!folder.isVirtualAllNotes;
			const count = (isTrash || isAllNotes) ? directCount : (totals.get(folderId) || 0);
			const isOpen = folderId === selectedFolderId;
			const isExpandable = directCount > 0 || node.hasChildren;
			const isVault = !!folder.isVault;
			const folderTitle = folder.title || 'Untitled';
			// Show vault lock icon if this folder is a vault (unlocked state is client-determined via JS)
			const vaultIcon = isVault ? `<button type="button" class="vault-folder-lock btn-icon-sm" data-folder-id="${escapeHtml(folderId)}" title="Lock vault" onclick="event.stopPropagation();toggleVaultLock('${escapeHtml(folderId)}')">${svgLockClosed}</button>` : '';
			const trashIcon = isTrash ? `<button type="button" class="trash-folder-empty btn-icon-sm" title="Empty trash" onclick="event.stopPropagation();openEmptyTrashModal()">&#10005;</button>` : '';
			const shareIndicator = folder.isShared ? `<span class="nav-share-icon" title="Shared${folder.ownerId ? ' by someone' : ''}">👥</span>` : '';
			const pinIndicator = folder.isPinned ? `<span class="nav-pin-icon" title="Pinned to the top">${svgPin}</span>` : '';
			// Desktop drag-and-drop: a notebook can be dragged onto another to nest it. Only real,
			// ordinary notebooks take part: not All Notes / Trash, not vaults (they stay top-level
			// leaves) and not Joplin-encrypted notebooks (Joplock cannot rewrite those). The server
			// re-checks every move, these attributes only decide what the UI offers.
			const dndAttrs = (isTrash || isAllNotes || isVault || folder.e2ee) ? '' : ' draggable="true" data-dnd="1"';
			const childrenHtml = node.children.length
				? `<div class="nav-folder-children">${node.children.map(renderFolder).join('')}</div>`
				: '';
			return `<div class="nav-folder collapsed${isExpandable ? '' : ' nav-folder-empty'}${isVault ? ' nav-folder-vault' : ''}${node.hasChildren ? ' nav-folder-has-children' : ''}" data-folder-id="${escapeHtml(folderId)}" data-folder-title="${escapeHtml(folderTitle)}" data-parent-id="${escapeHtml(node.treeParentId)}" data-depth="${node.depth}"${folder.e2ee ? ' data-e2ee="1"' : ''}${folder.isPinned ? ' data-pinned="1"' : ''} style="--nav-depth:${Math.min(node.depth, 8)}" data-selected="${isOpen ? '1' : ''}" data-note-count="${directCount}"${isAllNotes ? ' data-all-notes="1"' : ''}${isVault ? ' data-is-vault="1"' : ''}>
			<div class="nav-folder-row"${dndAttrs}${isAllNotes ? '' : ` oncontextmenu="openFolderContextMenu(event,'${escapeHtml(folderId)}','${escapeHtml(folderTitle)}')"`}>
				${isExpandable ? `<button type="button" class="nav-folder-toggle" tabindex="-1" onclick="toggleNavFolder('${escapeHtml(folderId)}')">&#9656;</button>` : '<span class="nav-folder-toggle nav-folder-toggle-placeholder"></span>'}
				<span class="sidebar-item-icon">${isTrash ? '&#128465;' : (isAllNotes ? allNotesIcon : folderOutlineIcon)}</span>
				${shareIndicator}
				${pinIndicator}
				<span class="nav-folder-title"${isExpandable ? ` onclick="${isAllNotes ? `toggleNavFolder('${escapeHtml(folderId)}')` : `openNavFolderAndFirstNote('${escapeHtml(folderId)}')`}" style="cursor:pointer"` : ''} title="${escapeHtml(folderPathString(node.path))}">${escapeHtml(folderTitle)}</span>
				${vaultIcon}
				${trashIcon}
				<span class="sidebar-item-count">${count || ''}</span>
				${isTrash ? '' : (isAllNotes ? `<button type="button" class="btn-icon-sm nav-folder-add" title="New note in General"
					hx-post="/fragments/notes/in-general"
					hx-target="#nav-panel"
					hx-swap="innerHTML"
					hx-on:click="event.stopPropagation()">+</button>` : `<button type="button" class="btn-icon-sm nav-folder-add" title="New note"
					hx-post="/fragments/notes"
					hx-vals='${escapeHtml(JSON.stringify({ parentId: folderId }))}'
					hx-target="#nav-panel"
					hx-swap="innerHTML"
					hx-on:click="event.stopPropagation()">+</button>`)}
			</div>
			${childrenHtml}
			<div class="nav-folder-notes" data-folder-id="${escapeHtml(folderId)}">
			</div>
		</div>`;
		};

		return buildFolderTree(folders).map(renderFolder).join('');
	})();

	const html = `<div class="nav-panel-header">
		<button type="button" class="nav-toggle-btn" title="Hide panel" onclick="toggleNav()">&#9776;</button>
		<form class="nav-search-form" onsubmit="event.preventDefault();var inp=document.getElementById('nav-search');htmx.trigger(inp,'search-submit')">
			<input type="text" class="notelist-search" id="nav-search" placeholder="Search..." value="${escapeHtml(query)}" name="q"
				hx-get="/fragments/nav"
				hx-trigger="search-submit"
				hx-target="#nav-panel"
				hx-swap="innerHTML"
				onkeydown="if(event.key==='Escape'){event.preventDefault();this.value='';htmx.trigger(this,'search-submit')}" />
			<button type="submit" class="btn-icon-sm nav-search-btn" title="Search">&#128269;</button>${hasQuery ? `<button type="button" class="btn-icon-sm nav-search-clear" title="Clear search" onclick="var inp=document.getElementById('nav-search');inp.value='';htmx.trigger(inp,'search-submit')">&#10005;</button>` : ''}
		</form>
		<button type="button" class="btn btn-sm nav-sort-btn" id="nav-sort-btn" title="Notebook order: click to switch between A&ndash;Z and most recently updated" aria-label="Switch notebook order"
			onclick="toggleFolderSort()"><span class="sort-on-alpha">A&ndash;Z</span><span class="sort-on-recent">Recent</span></button>
		<button class="btn btn-sm" title="New notebook"
			onclick="event.preventDefault();openNewFolderModal()">+</button>
	</div><div class="nav-items">${isSearchMode ? '' : `${shareInboxSlot()}<div class="nav-drop-root" id="nav-drop-root">Drop here to move to the top level</div>`}${folderSections || '<div class="empty-hint">No notebooks yet</div>'}</div>
	<div class="folder-context-menu" id="folder-context-menu" hidden>
		<button type="button" class="folder-context-item" id="folder-ctx-pin" onclick="togglePinFromMenu()">Pin to top</button>
		<button type="button" class="folder-context-item" onclick="editFolderFromMenu()">Edit notebook</button>
		<button type="button" class="folder-context-item" data-not-for-vault="1" onclick="newSubfolderFromMenu()">New sub-notebook</button>
		<button type="button" class="folder-context-item" data-not-for-vault="1" onclick="moveFolderFromMenu()">Move notebook&hellip;</button>
		<button type="button" class="folder-context-item" onclick="openShareForFolderFromMenu()">Share</button>
		<button type="button" class="folder-context-item danger" onclick="deleteFolderFromMenu()">Delete notebook</button>
	</div>
	<div class="folder-modal-backdrop" id="folder-modal-backdrop" hidden onclick="closeFolderModal()"></div>
	<div class="folder-modal" id="folder-modal" hidden>
		<form class="folder-modal-card" id="folder-edit-form" onsubmit="submitFolderEdit(event)">
			<h3 class="folder-modal-title">Edit notebook</h3>
			<input type="text" id="folder-edit-title" class="login-input" placeholder="Notebook name" required />
			<div class="folder-modal-actions">
				<button type="button" class="btn btn-sm btn-secondary" onclick="closeFolderModal()">Cancel</button>
				<button type="submit" class="btn btn-sm btn-primary">Save</button>
			</div>
		</form>
	</div>
	<div class="folder-modal-backdrop" id="link-modal-backdrop" hidden onclick="closeLinkModal()"></div>
	<div class="folder-modal" id="link-modal" hidden>
		<form class="folder-modal-card" id="link-edit-form" onsubmit="submitLink(event)">
			<h3 class="folder-modal-title">Insert link</h3>
			<input type="text" id="link-edit-label" class="login-input" placeholder="Label (e.g. Example Site)" />
			<input type="url" id="link-edit-url" class="login-input" placeholder="https://example.com" required />
			<div class="folder-modal-actions">
				<button type="button" class="btn btn-sm btn-secondary" onclick="closeLinkModal()">Cancel</button>
				<button type="submit" class="btn btn-sm btn-primary">Insert</button>
			</div>
		</form>
	</div>
	<div class="folder-modal-backdrop" id="history-modal-backdrop" hidden onclick="closeHistoryModal()"></div>
	<div class="history-modal" id="history-modal" hidden>
		<div class="history-modal-card">
			<div class="history-modal-header">
				<h3 class="folder-modal-title">Note history</h3>
				<button type="button" class="btn btn-icon history-close-btn" onclick="closeHistoryModal()" title="Close">&#10005;</button>
			</div>
			<div id="history-modal-inner"></div>
		</div>
	</div>`;
	return `${html}
	<div class="folder-modal-backdrop" id="empty-trash-modal-backdrop" hidden onclick="closeEmptyTrashModal()"></div>
	<div class="folder-modal" id="empty-trash-modal" hidden>
		<form class="folder-modal-card" id="empty-trash-form" onsubmit="submitEmptyTrash(event)">
			<h3 class="folder-modal-title">Empty Trash</h3>
			<p class="lock-modal-warning empty-trash-warning">This will permanently delete every note in Trash. This action cannot be undone.</p>
			<div class="folder-modal-actions">
				<button type="button" class="btn btn-sm btn-secondary" onclick="closeEmptyTrashModal()">Cancel</button>
				<button type="submit" class="btn btn-sm btn-danger">Empty Trash</button>
			</div>
		</form>
	</div>`;
};

// Column 3: editor
const editorFragment = (note, folders, currentFolderId = '', viewerUserId = '', canWrite = true) => {
	if (!note) {
		return '<div class="editor-empty">Select a note</div>';
	}
	if (note.e2ee) {
		// Joplin end-to-end encrypted: the server only has ciphertext, and writing
		// from here would replace it with plaintext. Placeholder only: no form, so
		// nothing can be saved.
		return `<div class="editor-empty editor-e2ee" id="editor-e2ee" data-note-id="${escapeHtml(note.id)}">
			<div class="editor-locked-icon">${svgLockClosed}</div>
			<div class="editor-locked-text">This note is end-to-end encrypted by Joplin</div>
			<div class="editor-e2ee-hint">Joplock cannot read or change it. Open it in a Joplin app.</div>
		</div>`;
	}
	const htmlNote = note.markupLanguage === 2;
	const isOwner = !note.ownerId || note.ownerId === viewerUserId;
	const readOnly = !!(note.ownerId && viewerUserId && note.ownerId !== viewerUserId && !canWrite);
	const folderOptions = notebookOptionsHtml(folders, note.parentId);
	const encrypted = !!note.isEncrypted;
	const vaultId = note.vaultId || '';
	const vaultProtected = !!(encrypted || note.inVault || vaultId);
	const vaultName = note.vaultTitle || '';
	const lockedView = vaultProtected ? `
		<div class="editor-locked" id="editor-locked">
			<div class="editor-locked-icon">${svgLockClosed}</div>
			<div class="editor-locked-text">${vaultName ? `Vault: ${escapeHtml(vaultName)}` : 'This note is encrypted'}</div>
			<input type="password" class="editor-locked-password" id="editor-locked-password" placeholder="Vault password" autocomplete="off" />
			<div class="editor-locked-error" id="editor-locked-error"></div>
			<div class="editor-locked-actions">
				<button type="button" class="btn btn-primary editor-locked-btn" id="editor-locked-btn" onclick="unlockNote('${escapeHtml(note.id)}')">Unlock</button>
			</div>
		</div>` : '';
	const bodyDisplay = (vaultProtected || htmlNote) ? ' style="display:none"' : '';
	const shareReadonlyBanner = readOnly ? '<div class="share-readonly-banner">Shared &middot; read-only</div>' : '';
	// HTML notes are shown rendered and read-only; the original HTML is never rewritten.
	const htmlBanner = htmlNote ? '<div class="share-readonly-banner html-note-banner">HTML note &middot; read-only in Joplock (edit it in a Joplin app)</div>' : '';
	return `<form class="editor-form" id="note-editor-form"
		hx-put="/fragments/editor/${encodeURIComponent(note.id)}"
		hx-trigger="joplock:save"
		hx-target="#autosave-status"
		hx-swap="innerHTML"
		hx-indicator="#autosave-indicator"
		${vaultProtected ? 'data-encrypted="1"' : ''}
		${vaultId ? `data-vault-id="${escapeHtml(vaultId)}"` : ''}
		${readOnly ? 'data-share-readonly="1"' : ''}
		${htmlNote ? 'data-html-note="1"' : ''}
		data-is-owner="${isOwner ? '1' : '0'}"
		data-note-id="${escapeHtml(note.id)}">${shareReadonlyBanner}${htmlBanner}
		<div class="editor-titlebar">
			<select name="parentId" class="editor-folder-select" id="editor-folder-select" title="${vaultProtected ? 'Unlock the note to move it' : (readOnly ? 'Shared items are read-only' : 'Move to folder')}"${(vaultProtected || readOnly) ? ' disabled' : ''}>${folderOptions}</select>
			<span class="editor-folder-arrow">&#9656;</span>
			${noteSyncStateFragment(note)}
			<input type="hidden" name="currentFolderId" value="${escapeHtml(currentFolderId || '')}" />
			<input type="hidden" name="title" class="editor-title-hidden"
				value="${escapeHtml(stripMarkdownForTitle(note.title || ''))}" />
			<div class="editor-title" contenteditable="${(readOnly || htmlNote) ? 'false' : 'true'}"
				data-placeholder="Note title">${escapeHtml(stripMarkdownForTitle(note.title || ''))}</div>
			<span id="autosave-status"></span>
			<button type="button" id="undo-save-btn" class="btn btn-sm btn-secondary undo-save-btn" title="Undo last save (Ctrl+Shift+Z)" onclick="undoSnapshot()" hidden>Undo</button>
			<span id="autosave-indicator" class="htmx-indicator">Saving...</span>
			<button type="button" class="btn btn-sm active" id="markdown-toggle" title="Markdown source" onclick="setEditorMode('markdown')">MD</button>
			<button type="button" class="btn btn-icon" id="preview-toggle" title="Rendered view" onclick="setEditorMode('rich')">&#128065;</button>
			${note.deletedTime && isOwner ? `<button type="button" class="btn btn-sm" title="Restore from trash"
				hx-post="/fragments/notes/${encodeURIComponent(note.id)}/restore"
				hx-target="#nav-panel"
				hx-swap="innerHTML">Restore</button>` : ''}
			${vaultProtected ? `<button type="button" class="btn btn-icon" title="Unlock note" id="lock-toggle-btn" onclick="toggleNoteLock('${escapeHtml(note.id)}')">${svgLockClosed}</button>` : ''}
			${isOwner ? `<button type="button" class="btn btn-icon btn-danger" title="Delete"
				hx-delete="/fragments/notes/${encodeURIComponent(note.id)}"
				hx-target="#nav-panel"
				hx-swap="innerHTML"
				hx-params="none"
				${note.deletedTime ? 'hx-confirm="Permanently delete this note?"' : 'data-confirm-trash="Move this note to trash?"'}>&#128465;</button>` : ''}
		</div>
		<div class="editor-toolbar" id="editor-toolbar"${vaultProtected ? ' style="display:none"' : ''}>
			<button type="button" class="tb" data-format="bold" title="Bold (Ctrl+B)" onclick="tinyMCEFormat('bold')"><b>B</b></button>
			<button type="button" class="tb" data-format="italic" title="Italic (Ctrl+I)" onclick="tinyMCEFormat('italic')"><i>I</i></button>
			<button type="button" class="tb" data-format="underline" title="Underline" onclick="tinyMCEFormat('underline')"><u>U</u></button>
			<button type="button" class="tb" data-format="strikethrough" title="Strikethrough" onclick="tinyMCEFormat('strikethrough')"><s>S</s></button>
			<span class="tb-div"></span>
			<button type="button" class="tb" data-format="h1" title="Heading 1" onclick="tinyMCEFormatBlock('h1')">H1</button>
			<button type="button" class="tb" data-format="h2" title="Heading 2" onclick="tinyMCEFormatBlock('h2')">H2</button>
			<button type="button" class="tb" data-format="h3" title="Heading 3" onclick="tinyMCEFormatBlock('h3')">H3</button>
			<span class="tb-div"></span>
			<button type="button" class="tb" title="Bullet list" onclick="tinyMCEFormat('InsertUnorderedList')">&#8226;</button>
			<button type="button" class="tb" title="Numbered list" onclick="tinyMCEFormat('InsertOrderedList')">1.</button>
			<button type="button" class="tb" title="Checkbox" onclick="tinyMCEInsertCheckbox()">&#9744;</button>
			<span class="tb-div"></span>
			<button type="button" class="tb" data-format="inline-code" title="Inline code" onclick="tinyMCEFormat('code')">&lt;/&gt;</button>
			<button type="button" class="tb" title="Code block" onclick="tinyMCEFormat('mceCodeSample')">{ }</button>
			<button type="button" class="tb" title="Quote" onclick="tinyMCEFormatBlock('blockquote')">&#8220;</button>
			<button type="button" class="tb" title="Horizontal rule" onclick="tinyMCEFormat('InsertHorizontalRule')">&#8212;</button>
			<span class="tb-div"></span>
			<button type="button" class="tb" title="Insert date" onclick="tinyMCEInsertDate()">Date</button>
			<button type="button" class="tb" title="Insert date and time" onclick="tinyMCEInsertDateTime()">DateTime</button>
			<span class="tb-div"></span>
			<button type="button" class="tb" title="Clear formatting" onclick="tinyMCEFormat('removeformat')">&#119899;<sub>x</sub></button>
			<span class="tb-div"></span>
			<button type="button" class="tb" title="Link" onclick="tinyMCEFormat('mceLink')">&#128279;</button>
			<button type="button" class="tb" title="Image" onclick="tinyMCEFormat('mceImage')">&#128247;</button>
			<button type="button" class="tb" title="Upload file" onclick="openUploadModal()">&#128206;</button>
			<input type="file" id="file-upload" style="display:none" accept="image/*,application/pdf,.doc,.docx,.xls,.xlsx,.txt" multiple onchange="handleFilePicker(this)" />
			<span class="tb-div"></span>
			<button type="button" class="tb" title="Note history" onclick="openHistoryModal('${escapeHtml(note.id)}')">&#128336;</button>
			<span class="tb-div"></span>
			<button type="button" class="tb" id="export-note-btn" title="Export note" onclick="toggleExportMenu()">&#128190;</button>
		</div>
		<div class="search-nav-bar" id="search-nav-bar" hidden>
			<span class="search-nav-counter" id="search-nav-counter"></span>
			<button type="button" class="search-nav-btn" title="Previous match" onclick="searchNavStep(-1)">&#8593;</button>
			<button type="button" class="search-nav-btn" title="Next match" onclick="searchNavStep(1)">&#8595;</button>
			<button type="button" class="search-nav-btn search-nav-close" title="Dismiss" onclick="searchNavDismiss()">&#10005;</button>
		</div>
		<div class="search-nav-bar remote-update-bar" id="remote-update-bar" hidden>
			<span class="remote-update-text" id="remote-update-text">A newer version of this note exists on the server.</span>
			<button type="button" class="search-nav-btn" id="remote-update-use-server-btn" onclick="reloadCurrentNoteFromServer()" title="Discard your edits and load the server version">Use server version</button>
			<button type="button" class="search-nav-btn" id="remote-update-overwrite-btn" onclick="overwriteWithLocalEdits()" title="Save your version, replacing the server version">Overwrite with mine</button>
			<button type="button" class="search-nav-btn search-nav-close" title="Dismiss" onclick="dismissRemoteUpdateBanner()">&#10005;</button>
		</div>
		${lockedView}
		<textarea name="body" class="editor-body" id="note-body"${bodyDisplay}>${escapeHtml(note.body || '')}</textarea>
		<div id="cm-host" class="cm-host" style="display:none"></div>
		<div id="tinymce-slot" class="tinymce-slot" data-rendered-body="${vaultProtected ? '' : escapeHtml(htmlNote ? renderHtmlNote(note.body || '') : renderMarkdown(note.body || ''))}"${vaultProtected ? ' data-locked="1"' : ''}></div>
	</form>${noteMetaFragment(note)}`;
};

const mobileEditorFragment = (note, folders, currentFolderId = '', viewerUserId = '') => editorFragment(note, folders, currentFolderId, viewerUserId)
	.replace(/<div class="editor-titlebar">([\s\S]*?)<\/div>\s*<div class="editor-toolbar"/, (_m, titlebarInner) => {
		const folderSelectMatch = titlebarInner.match(/<select name="parentId"[\s\S]*?<\/select>/);
		const hiddenSelect = folderSelectMatch ? folderSelectMatch[0].replace('class="editor-folder-select"', 'class="editor-folder-select mobile-hidden-folder-select"') : '';
		// Keep title fields hidden so autoTitle + save work; hide visual titlebar.
		// Also keep #autosave-status and #autosave-indicator (hidden) because form hx-target and hx-indicator point to them — removing them causes htmx:targetError and hx-indicator selector warnings on save.
		// Keep #editor-sync-state (baseUpdatedTime) so mobile autosaves participate
		// in the optimistic-concurrency conflict guard and the freshness check has
		// a baseline. Without it, mobile saves silently last-write-wins and the
		// desktop<->mobile switch never detects concurrent changes.
		return `${hiddenSelect}${noteSyncStateFragment(note)}<input type="hidden" name="currentFolderId" value="${escapeHtml(currentFolderId || '')}" /><input type="hidden" name="title" class="editor-title-hidden" value="${escapeHtml(stripMarkdownForTitle(note.title || ''))}" /><div class="editor-title" style="display:none" data-placeholder="Note title">${escapeHtml(stripMarkdownForTitle(note.title || ''))}</div><span id="autosave-status" style="display:none"></span><span id="autosave-indicator" class="htmx-indicator" style="display:none">Saving...</span><div class="editor-toolbar"`;
	})
	.replace(/\s*<div class="search-nav-bar" id="search-nav-bar" hidden>[\s\S]*?<\/div>\s*/,'')
	.replace(' hx-swap-oob="outerHTML"', '');

const autosaveStatusFragment = () => '<span class="autosave-ok">Saved</span>';

const searchResultsFragment = (notes, hasMore = false, nextOffset = 0, query = '') => {
	if (!notes.length) return '<div class="empty-hint">No results</div>';
	const items = notes.map(n => noteListItem(n, '', 'search')).join('');
	if (!hasMore) return items;
	const loadMore = `<button class="notelist-load-more"
		hx-get="/fragments/search?q=${encodeURIComponent(query)}&offset=${nextOffset}"
		hx-target="#notelist-items"
		hx-swap="beforeend"
		hx-on::after-request="this.remove()">Load more results&hellip;</button>`;
	return items + loadMore;
};

// <option>s for the notebook picker endpoint. `entries` come from
// folderOps.pickerEntries (tree order, with a `disabled` flag).
const folderPickerOptions = (entries, { selectedId = '', topLabel = 'Top level' } = {}) => {
	const top = `<option value=""${selectedId ? '' : ' selected'}>${escapeHtml(topLabel)}</option>`;
	return top + (entries || []).map(e =>
		`<option value="${escapeHtml(e.id)}"${e.id === selectedId ? ' selected' : ''}${e.disabled ? ' disabled' : ''} data-depth="${e.depth}" title="${escapeHtml(folderPathString(e.path))}">${escapeHtml(folderOptionLabel(e))}</option>`,
	).join('');
};

const folderSelectOob = (folders) => {
	const options = notebookOptionsHtml(folders);
	return `<select name="parentId" class="editor-folder-select" id="editor-folder-select" title="Move to folder" hx-swap-oob="true">${options}</select>`;
};

module.exports = {
	noteDomId,
	folderListItem,
	folderListFragment,
	noteListItem,
	noteListFragment,
	noteSyncStateFragment,
	noteMetaText,
	noteMetaFragment,
	autosaveConflictFragment,
	fmtHistoryTime,
	historyModalFragment,
	historySnapshotPreviewFragment,
	folderNotesPageFragment,
	navigationFragment,
	realNotebookOptions,
	notebookOptionsHtml,
	editorFragment,
	mobileEditorFragment,
	autosaveStatusFragment,
	searchResultsFragment,
	folderSelectOob,
	folderPickerOptions,
};
