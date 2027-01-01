'use strict';

const $ = (id) => document.getElementById(id);
let users = [];
let toastTimer;
let usersRevision = 0;
let invitesRevision = 0;
let notificationsRevision = 0;
const pendingAccounts = new Set();
const permissionDrafts = new Map();
const expandedAccounts = new Set();
const accountKey = user => JSON.stringify([user.user_id, user.created_at]);

const api = window.sessionApi.api;

function show(message, isError = false) {
  const toast = $('admin-message');
  toast.textContent = message;
  toast.classList.toggle('error', isError);
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 3600);
}

function setError(message) {
  $('admin-error').textContent = message;
  $('admin-error').hidden = !message;
}

let pendingRentalUserId = null;

function openRentalModal(userId, username) {
  pendingRentalUserId = userId;
  $('rental-modal-title').textContent = `Extend Rental · ${username || 'Member'}`;
  $('rental-modal-desc').textContent = `Grant or extend rental days for ${username || 'this user'}. Active rental deadlines will have these days appended.`;
  $('rental-modal-days').value = '30';
  $('rental-modal').showModal();
}

function closeRentalModal() {
  pendingRentalUserId = null;
  $('rental-modal').close();
}

function renderUsers() {
  const list = $('admin-users');
  const query = $('user-search').value.trim().toLowerCase();
  const filter = $('account-filter').value;
  const filtered = users.filter((user) => (filter === 'all' || user[filter]) &&
    `${user.username || ''} ${user.displayName || ''} ${user.email || ''}`.toLowerCase().includes(query));
  list.replaceChildren();

  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state admin-empty';
    const title = document.createElement('strong');
    title.textContent = users.length ? 'No matching accounts' : 'No accounts found';
    empty.append(title);
    list.append(empty);
    return;
  }

  for (const user of filtered) {
    const card = document.createElement('article');
    card.className = 'admin-user-card';
    const details = document.createElement('div');
    details.className = 'admin-user-details';

    const name = document.createElement('strong');
    name.className = 'admin-user-name';
    name.textContent = user.username || user.email || 'Account';
    const role = document.createElement('span');
    role.className = `admin-role-badge${user.is_admin ? ' admin' : ''}`;
    if (user.suspended) role.classList.add('suspended');
    role.textContent = user.suspended ? 'Suspended' : user.is_admin ? 'Administrator' : 'Member';
    const meta = document.createElement('span');
    meta.className = 'admin-user-meta';
    const joined = user.created_at ? new Date(user.created_at).toLocaleDateString() : 'unknown';
    meta.textContent = `Worker ${user.enabled ? 'enabled' : 'disabled'} · ${user.status || 'unknown'} · Joined ${joined}`;

    const rentalMeta = document.createElement('span');
    rentalMeta.className = 'admin-user-meta';
    if (user.is_admin) {
      rentalMeta.textContent = 'Rental: Permanent administrator access';
    } else if (user.rental_expires_at) {
      const expiresAt = new Date(user.rental_expires_at);
      const diffDays = Math.ceil((expiresAt.getTime() - Date.now()) / (24 * 3600 * 1000));
      if (diffDays <= 0) {
        rentalMeta.textContent = `Rental expired on ${expiresAt.toLocaleDateString()}`;
        rentalMeta.classList.add('expired');
      } else {
        rentalMeta.textContent = `Rental: ${diffDays} day${diffDays === 1 ? '' : 's'} remaining (deadline: ${expiresAt.toLocaleDateString()})`;
      }
    } else {
      rentalMeta.textContent = 'Rental: No deadline set';
    }
    if (user.renewalDue) rentalMeta.classList.add('due');
    details.append(name, role, meta, rentalMeta);
    if (user.displayName) {
      const display = document.createElement('span');
      display.textContent = user.displayName;
      details.insertBefore(display, role);
    }
    const features = document.createElement('details');
    features.className = 'account-features';
    const identity = accountKey(user);
    features.open = expandedAccounts.has(identity);
    features.ontoggle = () => {
      if (!features.isConnected) return;
      if (features.open) expandedAccounts.add(identity);
      else expandedAccounts.delete(identity);
    };
    const labels = {
      autoreply:'ChatAI', voiceNotes:'Voice notes', voiceReplies:'Voice replies', imageAI:'Photo analysis',
      groupChatAI:'Group AI', antideleteMsg:'Message recovery', antideleteStatus:'Status recovery',
      antiedit:'Edit recovery', autostatus:'Status viewing', statusReact:'Status reactions', anticall:'Reject calls',
      antilink:'Anti-link', groupAdmin:'Group tools', antiTagStatus:'Tag alerts',
      antivv:'View-once recovery', publicCommands:'Public commands'
    };
    const summary = document.createElement('summary');
    const flags = Object.entries(labels).filter(([key]) => typeof user.features?.[key] === 'boolean');
    summary.textContent = 'Account features · ' + flags.filter(([key]) => user.features[key]).length + ' on';
    features.append(summary);
    const blocked = new Set(user.blockedFeatures || []);
    const draft = permissionDrafts.get(identity) || new Map();
    const save = document.createElement('button');
    function updateDraft() {
      if (draft.size) permissionDrafts.set(identity, draft);
      else permissionDrafts.delete(identity);
      save.disabled = !draft.size || pendingAccounts.has(user.user_id);
      save.textContent = draft.size ? 'Save permissions (' + draft.size + ')' : 'Save permissions';
    }
    if (!user.is_admin) {
      const hint = document.createElement('p');
      hint.textContent = 'Check features members may use. Removing access switches the feature off.';
      features.append(hint);
      if (blocked.size) summary.textContent += ' · ' + blocked.size + ' blocked';
    }
    for (const [key,label] of flags) {
      const row = document.createElement(user.is_admin ? 'div' : 'label');
      row.textContent = label;
      const state = document.createElement('strong');
      state.textContent = user.features[key] ? 'On' : 'Off';
      state.className = user.features[key] ? 'active' : '';
      row.append(state);
      if (!user.is_admin) {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = draft.get(key) ?? !blocked.has(key);
        input.disabled = pendingAccounts.has(user.user_id);
        input.setAttribute('aria-label', 'Allow ' + label);
        input.addEventListener('change', () => {
          if (input.checked === !blocked.has(key)) draft.delete(key);
          else draft.set(key, input.checked);
          updateDraft();
        });
        row.prepend(input);
      }
      features.append(row);
    }
    if (!user.is_admin) {
      save.className = 'button button-primary';
      updateDraft();
      save.onclick = () => updateUser(user.user_id, {permissions:Object.fromEntries(draft)});
      features.append(save);
    }
    if (flags.length) details.append(features);

    const actions = document.createElement('div');
    actions.className = 'admin-user-actions';
    const workerButton = document.createElement('button');
    workerButton.type = 'button';
    workerButton.className = 'button button-outline';
    workerButton.textContent = user.enabled ? 'Disable bot' : 'Enable bot';
    workerButton.addEventListener('click', () => updateUser(user.user_id, { enabled: !user.enabled }));
    workerButton.disabled = !!user.suspended || (!user.enabled && !!user.rentalExpired);
    actions.append(workerButton);
    if (!user.is_admin) {
      const suspend = document.createElement('button');
      suspend.className = 'button ' + (user.suspended ? 'button-outline' : 'button-danger');
      suspend.textContent = user.suspended ? 'Restore access' : 'Suspend account';
      suspend.onclick = () => {
        if (user.suspended || window.confirm('Suspend ' + user.username + '? This signs them out and stops their bot. The WhatsApp link is kept.')) {
          updateUser(user.user_id, {suspended:!user.suspended});
        }
      };
      actions.append(suspend);
    }
    if (user.enabled) {
      const restart = document.createElement('button');
      restart.type = 'button';
      restart.className = 'button button-outline';
      restart.textContent = 'Restart worker';
      restart.addEventListener('click', async () => {
        if (pendingAccounts.has(user.user_id)) return;
        pendingAccounts.add(user.user_id);
        renderUsers();
        try {
          await api('/api/admin/bot/restart', {method:'POST', body:JSON.stringify({username:user.user_id})});
          show('Worker restarting for ' + user.user_id + '.');
          await loadUsers();
        } catch (error) { show(error.message, true); }
        finally { pendingAccounts.delete(user.user_id); renderUsers(); }
      });
      actions.append(restart);
    }

    if (!user.is_admin) {
      const extendButton = document.createElement('button');
      extendButton.type = 'button';
      extendButton.className = 'button button-outline';
      extendButton.textContent = 'Extend rental';
      extendButton.addEventListener('click', () => {
        openRentalModal(user.user_id, user.username || user.email || '');
      });
      actions.append(extendButton);
    }

    const deleteBotButton = document.createElement('button');
    deleteBotButton.type = 'button';
    deleteBotButton.className = 'button button-danger';
    deleteBotButton.textContent = 'Delete bot';
    deleteBotButton.addEventListener('click', () => deleteBot(user.user_id, user.username || user.email || 'this user'));
    actions.append(deleteBotButton);

    if (!user.is_admin) {
      const deleteUserButton = document.createElement('button');
      deleteUserButton.type = 'button';
      deleteUserButton.className = 'button button-danger';
      deleteUserButton.textContent = 'Delete user';
      deleteUserButton.addEventListener('click', () => deleteAccount(user.user_id, user.username || user.email || 'this user'));
      actions.append(deleteUserButton);
    }
    if (pendingAccounts.has(user.user_id)) {
      for (const button of actions.children) button.disabled = true;
    }
    card.append(details, actions);
    list.append(card);
  }
}

let adminSse = null;
let adminSseRetry = null;
let adminSseFailures = 0;
let adminRefreshTimer = null;

function disconnectAdminEvents() {
  clearTimeout(adminSseRetry);
  adminSseRetry = null;
  clearTimeout(adminRefreshTimer);
  adminRefreshTimer = null;
  if (adminSse) {
    adminSse.close();
    adminSse = null;
  }
}

function connectAdminEvents() {
  if (typeof EventSource !== 'function' || adminSse) return;
  const ctx = window.sessionApi?.getContext?.();
  const url = ctx ? '/api/events?context=' + encodeURIComponent(ctx) : '/api/events';
  const es = new EventSource(url);
  adminSse = es;
  const markOpen = () => {
    if (adminSse !== es) return;
    adminSseFailures = 0;
  };
  es.addEventListener('open', markOpen);
  es.addEventListener('connected', markOpen);
  es.addEventListener('admin', () => {
    if (adminSse !== es || adminRefreshTimer) return;
    adminRefreshTimer = setTimeout(() => {
      adminRefreshTimer = null;
      if (!document.hidden && permissionDrafts.size === 0 && pendingAccounts.size === 0) {
        loadUsers();
        loadPerformance();
      }
    }, 250);
  });
  es.onerror = () => {
    if (adminSse !== es) return;
    es.close();
    adminSse = null;
    adminSseFailures += 1;
    if (adminSseFailures <= 4 && !document.hidden) {
      const delay = Math.min(30000, 5000 * Math.pow(2, adminSseFailures - 1));
      clearTimeout(adminSseRetry);
      adminSseRetry = setTimeout(() => {
        adminSseRetry = null;
        connectAdminEvents();
      }, delay);
    }
  };
}

async function loadUsers() {
  const revision = ++usersRevision;
  const refresh = $('refresh-users');
  refresh.disabled = true;
  setError('');
  try {
    const data = await api('/api/admin/users');
    if (revision !== usersRevision) return;
    if (!adminSse && !adminSseRetry && adminSseFailures === 0) connectAdminEvents();
    users = Array.isArray(data.users) ? data.users : [];
    const known = new Set(users.map(accountKey));
    for (const key of permissionDrafts.keys()) if (!known.has(key)) permissionDrafts.delete(key);
    for (const key of expandedAccounts) if (!known.has(key)) expandedAccounts.delete(key);
    $('member-count').textContent = String(users.length);
    $('worker-count').textContent = String(users.filter((user) => user.enabled).length);
    $('admin-count').textContent = String(users.filter((user) => user.is_admin).length);
    renderUsers();
    updateNotifyTargets();
  } catch (error) {
    if (revision !== usersRevision) return;
    // 403 is a valid session without administrator rights, not a dead table.
    if (error.status === 401 || error.status === 403) {
      disconnectAdminEvents();
      window.sessionApi?.reset?.();
      window.location.replace('/');
      return;
    }
    setError(error.message);
    if (!users.length) {
      const list = $('admin-users');
      if (list) {
        list.replaceChildren();
        const empty = document.createElement('div');
        empty.className = 'empty-state admin-empty';
        empty.textContent = 'Could not load accounts.';
        list.append(empty);
      }
    }
  } finally {
    if (revision === usersRevision) refresh.disabled = false;
  }
}

// Keep a double click from adding the same rental twice while the server is busy.
async function updateUser(userId, changes) {
  if (pendingAccounts.has(userId)) return;
  const account = users.find(user => user.user_id === userId);
  if (!account) return;
  pendingAccounts.add(userId);
  renderUsers();
  try {
    await api(`/api/admin/users/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      headers: { 'X-Account-Created': String(Date.parse(account.created_at) || 0) },
      body: JSON.stringify(changes),
    });
    if (changes.permissions) permissionDrafts.delete(accountKey(account));
    show(changes.permissions ? 'Permissions saved for ' + userId + '.' : 'Account updated.');
    await loadUsers();
  } catch (error) {
    show(error.message, true);
  } finally {
    pendingAccounts.delete(userId);
    renderUsers();
  }
}

async function deleteBot(userId, label) {
  if (pendingAccounts.has(userId)) return;
  if (!window.confirm(`Delete the bot data for ${label}? This will unlink WhatsApp and remove cached/recovered bot data for this account.`)) {
    return;
  }
  pendingAccounts.add(userId);
  renderUsers();
  try {
    const result = await api(`/api/admin/users/${encodeURIComponent(userId)}/bot`, { method: 'DELETE' });
    show(result.logoutSent ? 'Logout requested and local data removed.' : 'Local data removed. Check Linked devices in WhatsApp.');
    await loadUsers();
  } catch (error) {
    show(error.message, true);
  } finally {
    pendingAccounts.delete(userId);
    renderUsers();
  }
}

async function deleteAccount(userId, label) {
  if (pendingAccounts.has(userId)) return;
  if (!window.confirm(`Permanently delete account "${label}"? This will delete the user account and wipe all bot data.`)) {
    return;
  }
  pendingAccounts.add(userId);
  renderUsers();
  try {
    await api(`/api/admin/users/${encodeURIComponent(userId)}`, { method: 'DELETE' });
    show('Account deleted.');
    await loadUsers();
  } catch (error) {
    show(error.message, true);
  } finally {
    pendingAccounts.delete(userId);
    renderUsers();
  }
}

function formatInviteState(invite) {
  if (invite.revoked) return 'Revoked';
  if (invite.claimed_at || invite.status === 'exhausted') return 'Used';
  if (invite.expires_at && new Date(invite.expires_at).getTime() <= Date.now()) return 'Expired';
  return 'Active';
}

function clearInviteResult() {
  $('invite-result').hidden = true;
  $('invite-code').textContent = '';
  delete $('invite-code').dataset.copyValue;
  delete $('invite-code').dataset.inviteId;
}

async function loadInvites() {
  const revision = ++invitesRevision;
  const list = $('invite-list');
  if (!list) return;
  try {
    const data = await api('/api/admin/invites');
    if (revision !== invitesRevision) return;
    const invites = Array.isArray(data.invites) ? data.invites : [];
    const current = $('invite-code').dataset.copyValue;
    if (current && !invites.some(item => item.active && item.inviteLink === current)) clearInviteResult();
    list.replaceChildren();
    if (!invites.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state admin-empty';
      empty.textContent = 'No invites yet.';
      list.append(empty);
      return;
    }
    for (const invite of invites) {
      const card = document.createElement('article');
      card.className = 'admin-user-card';
      const details = document.createElement('div');
      details.className = 'admin-user-details';
      const name = document.createElement('strong');
      name.className = 'admin-user-name';
      name.textContent = `Invite ${String(invite.id || '').slice(0, 12)}`;
      const role = document.createElement('span');
      role.className = `admin-role-badge${invite.active ? ' admin' : ''}`;
      role.textContent = formatInviteState(invite);
      const meta = document.createElement('span');
      meta.className = 'admin-user-meta';
      const expires = invite.expires_at ? new Date(invite.expires_at).toLocaleString() : 'never';
      const rental = invite.rental_days ? `${invite.rental_days}d rental` : '30d rental';
      meta.textContent = `${rental} · Link expires ${expires}`;
      details.append(name, role, meta);
      const actions = document.createElement('div');
      actions.className = 'admin-user-actions';
      if (invite.active && invite.inviteLink) {
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'button button-outline';
        copy.textContent = 'Copy link';
        copy.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(invite.inviteLink);
            show('Invite link copied.');
          } catch {
            show('Clipboard access is unavailable in this browser.', true);
          }
        });
        actions.append(copy);
      }
      if (invite.active) {
        const revoke = document.createElement('button');
        revoke.type = 'button';
        revoke.className = 'button button-outline';
        revoke.textContent = 'Revoke';
        revoke.addEventListener('click', () => revokeInvite(invite.id, revoke));
        actions.append(revoke);
      } else {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'button button-danger';
        delBtn.textContent = 'Delete';
        delBtn.addEventListener('click', () => deleteInvite(invite.id, delBtn));
        actions.append(delBtn);
      }
      card.append(details, actions);
      list.append(card);
    }
  } catch (error) {
    if (revision !== invitesRevision) return;
    if (error.status === 401 || error.status === 403) {
      window.sessionApi?.reset?.();
      window.location.replace('/');
      return;
    }
    list.replaceChildren();
    const empty = document.createElement('div');
    empty.className = 'empty-state admin-empty';
    empty.textContent = 'Could not load invites.';
    list.append(empty);
  }
}

async function createInvite() {
  const hours = Number($('invite-hours').value);
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) {
    show('Invite expiry must be between 1 and 168 hours.', true);
    return;
  }
  const rentalDays = Number($('invite-rental-days').value);
  if (!Number.isInteger(rentalDays) || rentalDays < 1 || rentalDays > 365) {
    show('Rental duration must be between 1 and 365 days.', true);
    return;
  }

  const button = $('create-invite');
  button.disabled = true;
  try {
    const data = await api('/api/admin/invites', {
      method: 'POST',
      body: JSON.stringify({ expiresInHours: hours, rentalDays, maxUses: 1 }),
    });
    const value = data.inviteLink || data.url;
    if (typeof value !== 'string' || !value) throw new Error('Refresh the invite list to check the new link.');
    $('invite-code').textContent = value;
    $('invite-code').dataset.copyValue = value;
    $('invite-code').dataset.inviteId = data.code || '';
    $('invite-result').hidden = false;
    show('Invite link created. Copy it now or from the active invites list.');
    loadInvites();
  } catch (error) {
    show(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function copyInvite() {
  try {
    const value = $('invite-code').dataset.copyValue || $('invite-code').textContent || '';
    await navigator.clipboard.writeText(value);
    show('Invite link copied.');
  } catch {
    show('Clipboard access is unavailable in this browser.', true);
  }
}

async function revokeInvite(id, button) {
  if (button) button.disabled = true;
  try {
    await api('/api/admin/invites/revoke', {
      method: 'POST',
      body: JSON.stringify({ id }),
    });
    if ($('invite-code').dataset.inviteId === id) clearInviteResult();
    show('Invite revoked.');
    loadInvites();
  } catch (error) {
    if (button) button.disabled = false;
    show(error.message, true);
  }
}

async function deleteInvite(id, button) {
  if (button) button.disabled = true;
  try {
    await api('/api/admin/invites/delete', {
      method: 'POST',
      body: JSON.stringify({ id, code: id }),
    });
    show('Invite deleted.');
    loadInvites();
  } catch (error) {
    if (button) button.disabled = false;
    show(error.message, true);
  }
}

async function signOut() {
  disconnectAdminEvents();
  try {
    await api('/api/logout', { method: 'POST', body: '{}' });
  } catch (error) {
    if (error.status !== 401) {
      show('Sign out failed. ' + error.message, true);
      return;
    }
  }
  window.location.replace('/');
}
window.addEventListener('beforeunload', disconnectAdminEvents);

function updateNotifyTargets() {
  const select = $('notify-target');
  if (!select) return;
  const currentVal = select.value;
  select.replaceChildren();

  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = 'All members (Broadcast)';
  select.append(allOpt);

  for (const user of users) {
    const opt = document.createElement('option');
    opt.value = user.user_id;
    const name = user.username || user.email || 'Account';
    const status = user.status ? ` — ${user.status}` : '';
    opt.textContent = `${name}${status}${user.is_admin ? ' (Admin)' : ''}`;
    select.append(opt);
  }
  if (currentVal) {
    // Removing a recipient must never silently change a draft into a broadcast.
    if (![...select.options].some(o => o.value === currentVal)) {
      select.add(new Option('Recipient unavailable', currentVal));
    }
    select.value = currentVal;
  }
}

async function loadNotifications() {
  const revision = ++notificationsRevision;
  const list = $('notifications-list');
  const refresh = $('refresh-notifications');
  if (refresh) refresh.disabled = true;
  try {
    const data = await api('/api/admin/notifications');
    if (revision !== notificationsRevision) return;
    const items = Array.isArray(data.notifications) ? data.notifications : [];
    list.replaceChildren();
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state admin-empty';
      empty.textContent = 'No sent notifications yet.';
      list.append(empty);
      return;
    }
    for (const notif of items) {
      const card = document.createElement('article');
      card.className = 'admin-user-card';

      const details = document.createElement('div');
      details.className = 'admin-user-details';

      const titleRow = document.createElement('div');
      titleRow.className = 'admin-notification-title';

      const title = document.createElement('strong');
      title.className = 'admin-user-name';
      title.textContent = notif.title;

      const typeBadge = document.createElement('span');
      typeBadge.className = `admin-role-badge ${notif.type === 'alert' ? 'admin' : ''}`;
      typeBadge.textContent = String(notif.type || 'announcement').toUpperCase();

      titleRow.append(title, typeBadge);

      const msg = document.createElement('p');
      msg.className = 'admin-notification-text';
      msg.textContent = notif.message;

      const meta = document.createElement('span');
      meta.className = 'admin-user-meta';
      const targetLabel = notif.target_username ? `Recipient: @${notif.target_username}` : 'Recipient: All members';
      const created = notif.created_at ? new Date(notif.created_at).toLocaleString() : 'unknown';
      const reads = `${notif.read_count ?? 0} read`;
      const delivered = notif.send_whatsapp ? ` · ${notif.delivered_count ?? 0} confirmed via WA` : ' · Web only';
      meta.textContent = `${targetLabel} · Sent ${created} · ${reads}${delivered}`;

      details.append(titleRow, msg, meta);

      const actions = document.createElement('div');
      actions.className = 'admin-user-actions';

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'button button-danger';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        if (delBtn.disabled) return;
        if (!window.confirm(`Delete notification "${notif.title}"?`)) return;
        delBtn.disabled = true;
        try {
          await api(`/api/admin/notifications/${encodeURIComponent(notif.id)}`, { method: 'DELETE' });
          show('Notification deleted.');
          loadNotifications();
        } catch (err) {
          delBtn.disabled = false;
          show(err.message, true);
        }
      });
      actions.append(delBtn);

      card.append(details, actions);
      list.append(card);
    }
  } catch (error) {
    if (revision !== notificationsRevision) return;
    if (error.status === 401 || error.status === 403) {
      window.sessionApi?.reset?.();
      window.location.replace('/');
      return;
    }
    list.replaceChildren();
    const empty = document.createElement('div');
    empty.className = 'empty-state admin-empty';
    empty.textContent = 'Could not load notifications.';
    list.append(empty);
  } finally {
    if (refresh && revision === notificationsRevision) refresh.disabled = false;
  }
}

async function sendNotification() {
  const title = $('notify-title').value.trim();
  const message = $('notify-message').value.trim();
  const targetUserId = $('notify-target').value || null;
  if (targetUserId && !users.some(user => String(user.user_id) === targetUserId)) {
    show('Select an available recipient before sending.', true);
    return;
  }
  const type = $('notify-type').value;
  const sendWhatsapp = $('notify-whatsapp').checked;

  if (!title) {
    show('Notification title is required.', true);
    return;
  }
  if (!message) {
    show('Notification message is required.', true);
    return;
  }

  const btn = $('send-notification');
  btn.disabled = true;
  try {
    await api('/api/admin/notifications', {
      method: 'POST',
      body: JSON.stringify({
        title,
        message,
        targetUserId,
        direct: targetUserId !== null,
        type,
        sendWhatsapp,
      }),
    });
    // Keep a new draft typed while the previous request was in flight.
    if ($('notify-title').value.trim() === title && $('notify-message').value.trim() === message) {
      $('notify-title').value = '';
      $('notify-message').value = '';
    }
    show('Notification sent successfully.');
    loadNotifications();
  } catch (err) {
    show(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function loadSettings() {
  const fields = ['admin-whatsapp', 'save-admin-whatsapp', 'admin-groq', 'save-admin-groq'];
  for (const id of fields) $(id).disabled = true;
  try {
    const data = await api('/api/admin/settings');
    for (const id of fields) $(id).disabled = false;
    if (data.adminWhatsApp) {
      $('admin-whatsapp').value = data.adminWhatsApp;
    }
    if (data.groqFromEnvironment) {
      $('admin-groq').disabled = true;
      $('save-admin-groq').disabled = true;
      $('admin-groq').placeholder = 'Managed by the server environment';
    } else if (data.groqConfigured) {
      $('admin-groq').placeholder = 'Configured (enter new key to replace)';
    }
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      window.sessionApi?.reset?.();
      window.location.replace('/');
      return;
    }
    for (const id of fields) $(id).disabled = false;
    show('Could not load server settings. Reload to try again. ' + error.message, true);
  }
}

async function saveAdminWhatsApp() {
  const number = $('admin-whatsapp').value.trim();
  const btn = $('save-admin-whatsapp');
  btn.disabled = true;
  try {
    const data = await api('/api/admin/settings', {
      method: 'POST',
      body: JSON.stringify({ adminWhatsApp: number }),
    });
    if ($('admin-whatsapp').value.trim() === number) $('admin-whatsapp').value = data.adminWhatsApp || '';
    show(data.adminWhatsApp ? `Admin WhatsApp number saved: +${data.adminWhatsApp}` : 'Admin WhatsApp number cleared.');
  } catch (err) {
    show(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

$('test-admin-groq').addEventListener('click', async () => {
  const button = $('test-admin-groq');
  const result = $('groq-test-result');
  if ($('admin-groq').value.trim()) {
    result.textContent = 'Save your new key before testing it.';
    return;
  }
  button.disabled = true;
  result.textContent = 'Checking Groq…';
  try {
    const data = await api('/api/admin/groq-test');
    result.textContent = data.ok ? 'ChatAI responded using ' + data.model + '.'
      : data.error || 'Groq did not return a reply.';
  } catch {
    result.textContent = 'Could not run the test. Check your connection and try again.';
  } finally { button.disabled = false; }
});

async function saveAdminGroq() {
  const key = $('admin-groq').value.trim();
  if (!key && !window.confirm('Clear the saved Groq key for all accounts?')) return;
  const btn = $('save-admin-groq');
  btn.disabled = true;
  try {
    const data = await api('/api/admin/settings', {
      method: 'POST',
      body: JSON.stringify({ groqApiKey: key }),
    });
    if ($('admin-groq').value.trim() === key) $('admin-groq').value = '';
    $('admin-groq').placeholder = data.groqConfigured ? 'Configured (enter new key to replace)' : 'gsk_...';
    $('groq-test-result').textContent = data.groqConfigured ? 'Saved. Test the new key.' : 'No key configured.';
    show(data.groqConfigured ? 'Server Groq API key saved.' : 'Server Groq API key cleared.');
  } catch (err) {
    show(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

let performanceLoading = false;
async function loadPerformance() {
  if (performanceLoading || document.hidden) return;
  performanceLoading = true;
  try {
    const data = await api('/api/admin/performance');
    $('resource-memory').textContent = Number.isFinite(data.totalRssMb) ? `${data.totalRssMb} MB` : '—';
    $('resource-cpu').textContent = Number.isFinite(data.workers?.cpuPercent) ? `${data.workers.cpuPercent}%` : '—';
    const commands = data.commands;
    $('resource-commands').textContent = commands ? commands.processed + ' / ' + commands.received : '—';
    $('resource-failed').textContent = commands ? String(commands.failed) : '—';
    $('resource-acks').textContent = commands ? commands.acknowledged + ' / ' + commands.submitted : '—';
    $('resource-workers').textContent = `${data.workers?.reported ?? 0}/${data.workers?.total ?? 0}`;
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      window.sessionApi?.reset?.();
      window.location.replace('/');
      return;
    }
    for (const id of ['resource-memory', 'resource-cpu', 'resource-workers', 'resource-commands', 'resource-failed', 'resource-acks']) $(id).textContent = 'Unavailable';
  } finally { performanceLoading = false; }
}
let auditRevision = 0;
async function loadAudit() {
  const revision = ++auditRevision;
  const list = $('audit-list');
  const button = $('refresh-audit');
  if (!list) return;
  if (button) button.disabled = true;
  try {
    const limit = Number($('audit-limit')?.value) || 50;
    const data = await api(`/api/admin/audit?limit=${encodeURIComponent(limit)}`);
    if (revision !== auditRevision) return;
    const entries = Array.isArray(data.entries) ? data.entries : [];
    list.replaceChildren();
    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state admin-empty';
      empty.textContent = 'No audit events recorded yet.';
      list.append(empty);
      return;
    }
    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'audit-row';
      const action = document.createElement('span');
      action.className = 'audit-action';
      action.textContent = String(entry.action || 'event');
      const detail = document.createElement('span');
      detail.className = 'audit-detail';
      const meta = [];
      if (entry.actor) meta.push(`@${entry.actor}`);
      if (entry.target) meta.push(`→ @${entry.target}`);
      if (entry.ip) meta.push(String(entry.ip));
      if (entry.list) meta.push(`list: ${entry.list} (${entry.count ?? 0})`);
      if (entry.feature) meta.push(`feature: ${entry.feature}`);
      if (entry.maxInstances) meta.push(`max bots: ${entry.maxInstances}`);
      if (entry.code) meta.push(`code: ${entry.code}`);
      if (entry.applied !== undefined) meta.push(`applied: ${entry.applied}`);
      detail.textContent = meta.join(' · ') || '—';
      const time = document.createElement('span');
      time.className = 'audit-time';
      time.textContent = entry.ts ? new Date(entry.ts).toLocaleString() : '—';
      row.append(action, detail, time);
      list.append(row);
    }
  } catch (error) {
    if (revision !== auditRevision) return;
    if (error.status === 401 || error.status === 403) {
      window.sessionApi?.reset?.();
      window.location.replace('/');
      return;
    }
    list.replaceChildren();
    const empty = document.createElement('div');
    empty.className = 'empty-state admin-empty';
    empty.textContent = 'Could not load audit log.';
    list.append(empty);
  } finally {
    if (button && revision === auditRevision) button.disabled = false;
  }
}

async function loadConfig() {
  const input = $('admin-max-instances');
  const button = $('save-admin-max-instances');
  if (!input || !button) return;
  try {
    const data = await api('/api/admin/config');
    if (Number.isFinite(data.maxInstances)) input.value = String(data.maxInstances);
  } catch { /* keep default value */ }
}

async function saveMaxInstances() {
  const input = $('admin-max-instances');
  const button = $('save-admin-max-instances');
  if (!input || !button) return;
  const maxInstances = Number(input.value);
  if (!Number.isInteger(maxInstances) || maxInstances < 1 || maxInstances > 50) {
    show('Max bots must be a whole number between 1 and 50.', true);
    return;
  }
  button.disabled = true;
  try {
    const data = await api('/api/admin/config', {
      method: 'POST',
      body: JSON.stringify({ maxInstances }),
    });
    input.value = String(data.maxInstances ?? maxInstances);
    show(`Max concurrent bots saved: ${input.value}`);
    loadAudit();
  } catch (err) {
    show(err.message, true);
  } finally {
    button.disabled = false;
  }
}

$('account-filter').addEventListener('change', renderUsers);
$('refresh-users').addEventListener('click', () => { loadUsers(); loadPerformance(); });
setInterval(loadPerformance, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadPerformance(); });
loadPerformance();
$('user-search').addEventListener('input', renderUsers);
$('create-invite').addEventListener('click', createInvite);
$('copy-invite').addEventListener('click', copyInvite);
$('refresh-invites').addEventListener('click', loadInvites);
$('admin-notify-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!$('send-notification').disabled) sendNotification();
});
$('admin-contact-form').addEventListener('submit', event => event.preventDefault());
for (const field of ['admin-whatsapp', 'admin-groq', 'admin-max-instances']) {
  const el = $(field);
  if (!el) continue;
  el.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    $('save-' + field).click();
  });
}
$('refresh-notifications').addEventListener('click', loadNotifications);
$('save-admin-whatsapp').addEventListener('click', saveAdminWhatsApp);
$('save-admin-groq').addEventListener('click', saveAdminGroq);
$('save-admin-max-instances')?.addEventListener('click', saveMaxInstances);
$('refresh-audit')?.addEventListener('click', loadAudit);
$('audit-limit')?.addEventListener('change', loadAudit);
$('admin-signout').addEventListener('click', signOut);

$('rental-modal-close').addEventListener('click', closeRentalModal);
$('rental-modal-cancel').addEventListener('click', closeRentalModal);
$('rental-modal').addEventListener('cancel', () => { pendingRentalUserId = null; });
$('rental-modal').addEventListener('click', (event) => {
  if (event.target !== $('rental-modal')) return;
  const box = event.target.getBoundingClientRect();
  if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) closeRentalModal();
});
$('rental-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const days = $('rental-modal-days').valueAsNumber;
  const targetUserId = pendingRentalUserId;
  closeRentalModal();
  if (targetUserId) {
    await updateUser(targetUserId, { rentalDays: days });
  }
});
loadUsers();
loadInvites();
loadNotifications();
loadSettings();
loadConfig();
loadAudit();
