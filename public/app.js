'use strict';

const $ = (id) => document.getElementById(id);
let timer;
let toastTimer;
let refreshing = false;
let nextPollAt = 0;
let notificationPollAt = 0;
let notificationsLoading = false;
let notificationRevision = 0;
let qrRevision = null;
let settingsDirty = false;
// Save only controls edited here. Other settings can change via WhatsApp
// commands or another dashboard between polls.
const edits = new Map();
let refreshError = '';
let settingsSaveTimer;
let settingsSaving = false;
let settingsSaveQueued = false;
let settingsRevision = 0;
let connection = {};
let countdownTimer;
let connectionRevision = 0;
let refreshQueued = false;
let currentConnectionMethod = 'qr';
let connectionRequestPending = false;
try {
  const savedMethod = localStorage.getItem('wa_conn_method');
  if (savedMethod === 'pairing') currentConnectionMethod = 'pairing';
} catch {}

function setConnectionMethod(method) {
  currentConnectionMethod = method === 'pairing' ? 'pairing' : 'qr';
  try {
    localStorage.setItem('wa_conn_method', currentConnectionMethod);
  } catch {}
  updateConnectionMethodUI();
}

function updateConnectionMethodUI() {
  const isQr = currentConnectionMethod === 'qr';
  for (const method of ['qr', 'pairing']) {
    const active = method === currentConnectionMethod;
    const tab = $('switch-method-' + method);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  $('connection-step').textContent = isQr
    ? 'Scan the QR code shown here.'
    : 'Tap Link with phone number and enter the pairing code.';
  renderConnection();
}

const api = window.sessionApi.api;

function show(message, isError = false) {
  const toast = $('message');
  toast.textContent = message;
  toast.classList.toggle('error', isError);
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 3600);
}

let saveIndicatorTimer;
function saveStatus(text, failed = false) {
  $('save-status').textContent = text;
  $('save-status').classList.toggle('error', failed);
  const pill = $('save-indicator');
  if (!pill) return;
  clearTimeout(saveIndicatorTimer);
  pill.textContent = text;
  pill.classList.toggle('error', failed);
  pill.classList.toggle('saved', /^Saved\b/.test(text) && !failed);
  pill.hidden = !text;
  if (/^Saved\b/.test(text) && !failed) {
    saveIndicatorTimer = setTimeout(() => {
      if (pill.textContent === text) pill.hidden = true;
    }, 2200);
  }
}

function markDirty() {
  saveStatus('Unsaved changes');
  settingsRevision += 1;
  settingsDirty = true;
  const button = document.getElementById('save-settings');
  if (button) button.disabled = false;
}

function queueAutoSave(key, delay = 400) {
  markDirty();
  edits.set(key, settingsRevision);
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = setTimeout(() => {
    settingsSaveTimer = null;
    saveSettings({ silent: true });
  }, delay);
}

// Server errors are technical; say what the person can do about them.
function friendlyError(error) {
  const status = error?.status;
  if (status === 429) return error.retryDelay ? `Please wait ${Math.ceil(error.retryDelay / 1000)} seconds before trying again.` : 'Too many attempts just now. Wait a few minutes and try again.';
  if (status === 413) return 'That request was too large.';
  if (status === 403) return error?.message && error.message !== 'Request failed (403)' ? error.message : 'You do not have access to that.';
  if (error?.code === 'COOKIE_TLS_REQUIRED') return error.message;
  if (status >= 500) return 'The server had a problem. Try again in a moment.';
  if (error?.name === 'TypeError') return 'Cannot reach the server. Check your connection and try again.';
  return error?.message || 'Something went wrong. Try again.';
}

let deviceRevision = 0;
async function loadDevices() {
  const revision = ++deviceRevision;
  const list = $('device-list');
  $('revoke-others').hidden = true;
  list.textContent = 'Loading browsers…';
  try {
    const { sessions } = await api('/api/sessions');
    if (revision !== deviceRevision) return;
    list.replaceChildren();
    for (const device of sessions) {
      const row = document.createElement('div');
      row.className = 'row device-row';
      const text = document.createElement('span');
      text.className = 'row-text';
      const title = document.createElement('strong');
      const ua = device.ua || '';
      const browser = /Edg/.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' :
        /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'Browser';
      const system = ua.match(/iPhone|iPad|Android|Windows|Macintosh|Linux/i)?.[0];
      title.textContent = [browser, system, device.current && 'This browser'].filter(Boolean).join(' · ');
      const detail = document.createElement('span');
      detail.className = 'row-hint';
      detail.textContent = [device.loginAt && new Date(device.loginAt).toLocaleString(), device.ip].filter(Boolean).join(' · ');
      text.append(title, detail);
      row.append(text);
      if (!device.current) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'button button-outline';
        button.textContent = 'Sign out';
        button.onclick = () => revokeDevice(button, device.id);
        row.append(button);
        $('revoke-others').hidden = false;
      }
      list.append(row);
    }
  } catch (error) {
    if (revision === deviceRevision) list.textContent = friendlyError(error);
  }
}
async function revokeDevice(button, id) {
  if (!id && !confirm('Sign out all other dashboard browsers?')) return;
  button.disabled = true;
  try {
    if (id) await api('/api/sessions/' + encodeURIComponent(id), {method:'DELETE'});
    else await api('/api/sessions/revoke-all', {method:'POST'});
    show(id ? 'Browser signed out.' : 'Other browsers signed out.');
    await loadDevices();
  } catch (error) { show(friendlyError(error), true); }
  finally { button.disabled = false; }
}
$('device-panel').addEventListener('toggle', () => { if ($('device-panel').open) loadDevices(); });
$('refresh-devices').onclick = loadDevices;
$('revoke-others').onclick = () => revokeDevice($('revoke-others'));

let sseSource = null;
let sseConnected = false;
let sseRetryTimer = null;
let sseFailures = 0;
let realtimeRefreshTimer = null;

function disconnectEvents() {
  clearTimeout(sseRetryTimer);
  sseRetryTimer = null;
  clearTimeout(realtimeRefreshTimer);
  realtimeRefreshTimer = null;
  sseConnected = false;
  if ($('status')) {
    $('status').dataset.live = 'false';
    $('status').title = '';
  }
  if (sseSource) {
    sseSource.close();
    sseSource = null;
  }
}

function scheduleRealtimeRefresh() {
  if ($('dashboard').hidden || connectionRequestPending || realtimeRefreshTimer) return;
  realtimeRefreshTimer = setTimeout(() => {
    realtimeRefreshTimer = null;
    if (!$('dashboard').hidden && !connectionRequestPending) refresh();
  }, 150);
}

function connectEvents() {
  if (typeof EventSource !== 'function' || $('dashboard').hidden || sseSource) return;
  const ctx = window.sessionApi.getContext?.();
  const url = ctx ? '/api/events?context=' + encodeURIComponent(ctx) : '/api/events';
  const es = new EventSource(url);
  sseSource = es;
  const markOpen = () => {
    if (sseSource !== es) return;
    sseConnected = true;
    sseFailures = 0;
    if ($('status')) {
      $('status').dataset.live = 'true';
      $('status').title = 'Live updates active';
    }
  };
  es.addEventListener('open', markOpen);
  es.addEventListener('connected', markOpen);
  es.addEventListener('session', () => {
    if (sseSource !== es) return;
    scheduleRealtimeRefresh();
  });
  es.addEventListener('notifications', () => {
    if (sseSource !== es || $('dashboard').hidden) return;
    notificationPollAt = 0;
    loadNotifications();
  });
  es.onerror = () => {
    if (sseSource !== es) return;
    sseConnected = false;
    if ($('status')) {
      $('status').dataset.live = 'false';
      $('status').title = '';
    }
    es.close();
    sseSource = null;
    sseFailures += 1;
    // Never call refresh() on SSE error so stale-tab isolation stays intact.
    if (sseFailures <= 4 && !$('dashboard').hidden && !document.hidden) {
      const delay = Math.min(30000, 5000 * Math.pow(2, sseFailures - 1));
      clearTimeout(sseRetryTimer);
      sseRetryTimer = setTimeout(() => {
        sseRetryTimer = null;
        connectEvents();
      }, delay);
    }
  };
}

function setAuthenticated(authenticated) {
  disconnectEvents();
  sseFailures = 0;
  notificationRevision++;
  notificationsLoading = false;
  $('notifications-wrap').replaceChildren();
  $('notifications-wrap').hidden = true;
  deviceRevision++;
  $('device-panel').open = false;
  $('device-list').replaceChildren();
  $('login').hidden = authenticated;
  $('dashboard').hidden = !authenticated;
  $('loading').hidden = true;
  $('workspace').hidden = true;
  $('workspace-loading').hidden = false;
  clearInterval(countdownTimer);
  clearInterval(timer);
  nextPollAt = 0;
  notificationPollAt = 0;
  connectionRevision++;
  connection = {};
  clearQr();
  $('sync-warning').hidden = true;
  window.dispatchEvent(new CustomEvent('workspace-auth', { detail: { authenticated } }));
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = null;
  settingsSaveQueued = false;
  edits.clear();
  settingsDirty = false;
  saveStatus('');
  if (!authenticated) {
    // A failure from the previous session must not silence the next one.
    refreshError = '';
    return;
  }
  refresh();
  timer = setInterval(() => {
    // Keep pairing responsive; stable sessions need fewer network requests.
    if (!document.hidden && Date.now() >= nextPollAt) refresh();
  }, 3000);
}

function renderConnection() {
  const { status, retryAt, pairingExpiresAt, pairingCode, error } = connection;
  const stale = Boolean(refreshError);
  const connected = !stale && status === 'connected';
  const resuming = status === 'reconnecting' || status === 'disconnecting' ||
    (status === 'connecting' && connection.enabled === true && !connection.connectionMethod);
  const expired = connection.rentalExpired && !connection.isAdmin;
  const cooling = retryAt > Date.now();
  const pairingExpired = status === 'pairing' && Boolean(pairingCode) && pairingExpiresAt <= Date.now();
  const waiting = !pairingExpired && ['connecting', 'pairing', 'reconnecting', 'disconnecting'].includes(status);
  const busy = stale || connectionRequestPending || waiting || cooling;
  const state = stale ? 'stale' : pairingExpired ? 'pairing-expired' : status || 'unknown';
  $('status').dataset.state = state;
  const label = state === 'stale' ? 'Update needed' : state === 'qr' ? 'QR ready' : state.replaceAll('-', ' ');
  if ($('status-label').textContent !== label) $('status-label').textContent = label;
  const canStop = waiting || pairingExpired || cooling || status === 'qr' || status === 'pairing-expired' || status === 'error';
  const isQr = currentConnectionMethod === 'qr';
  const seconds = Math.max(0, Math.ceil((pairingExpiresAt - Date.now()) / 1000));
  const code = !stale && status === 'pairing' && !expired && !connectionRequestPending && seconds > 0 ? pairingCode : '';

  const saved = status === 'disconnected' && connection.linkState === 'saved' && !expired && !stale;
  $('start-saved').hidden = !saved;
  $('start-saved').disabled = busy;
  $('connection-title').textContent = stale ? 'Connection status unavailable'
    : expired ? 'Access expired' : connected ? 'WhatsApp linked'
    : saved ? 'Bot stopped' : status === 'disconnecting' ? 'Stopping bot' : resuming ? 'Reconnecting to WhatsApp' : 'Link WhatsApp';
  const showMethods = !stale && !connected && !expired && !resuming && !saved;
  $('connection-method-switcher').hidden = $('connect-steps').hidden = !showMethods;
  $('qr-panel').hidden = !showMethods || !isQr;
  $('pairing-panel').hidden = !showMethods || isQr;
  $('link-actions').hidden = stale || connected || expired;
  $('linked-account').hidden = !connected || expired;
  $('connect').disabled = $('generate-qr').disabled = $('refresh-qr').disabled = busy || connected || expired;
  $('cancel-qr').hidden = !canStop;
  $('cancel-qr').disabled = connectionRequestPending || status === 'disconnecting';
  $('disconnect').disabled = stale || $('cancel-qr').disabled || (!canStop && !connected);
  const hasLink = connected || connection.hasLink === true;
  $('restart-worker').disabled = busy || expired || (!hasLink && status !== 'error');
  $('restart-worker').textContent = hasLink && status === 'disconnected' ? 'Start bot' : 'Restart';
  const incomplete = connection.linkState === 'incomplete' && ['disconnected','error'].includes(status);
  $('unlink-whatsapp').disabled = stale || connectionRequestPending || (!hasLink && !incomplete) || status === 'disconnecting';
  $('disconnect-hint').textContent = stale ? 'Refresh the connection status first.' : connected
    ? 'Stop the bot and keep your WhatsApp link for later.'
    : canStop ? 'Cancel the current connection attempt.' : 'No active WhatsApp session.';

  $('connection-controls').hidden = Boolean(code);
  $('pairing').hidden = !code;
  $('copy-pairing').dataset.code = code || '';
  const formatted = code?.length === 8 ? code.slice(0, 4) + '-' + code.slice(4) : code || '';
  if ($('pairing-code').textContent !== formatted) $('pairing-code').textContent = formatted;
  $('pairing-countdown').textContent = code ? 'Expires in ' + seconds + 's' : '';

  let note = error || '';
  if (connectionRequestPending) note = 'Updating connection…';
  else if (cooling) note = (error || 'Connection paused.') + ' Retry in ' + Math.ceil((retryAt - Date.now()) / 1000) + 's.';
  else if (status === 'pairing-expired' || pairingExpired) note = 'Pairing code expired. Request a new code.';
  else if (status === 'pairing') note = isQr ? 'A pairing request is active. Open Pairing code or cancel the request.' : code ? '' : 'Requesting pairing code…';
  else if (resuming && status !== 'disconnecting') note = 'The bot will retry automatically. You can leave this page open.';
  else if (status === 'connecting') note = 'Waiting for WhatsApp…';
  else if (status === 'disconnecting') note = 'Stopping the connection…';
  else if (status === 'disconnected' && connection.linkState === 'incomplete') note = 'No complete WhatsApp link was found. Pair your phone again.';
  else if (status === 'disconnected' && connection.linkState === 'saved') note = 'Saved link found. Start the bot to reconnect.';
  else if (status === 'logged-out') note = 'WhatsApp signed this device out. Link it again to continue.';
  if ($('connection-note').textContent !== note) $('connection-note').textContent = note;
  $('connection-note').hidden = !note;
  if (!cooling && !code && !connectionRequestPending) clearInterval(countdownTimer);
}

function renderActivity({ activity, status }) {
  $('worker-activity').hidden = !activity;
  if (!activity) return;
  const stale = activity.reportedAt && Date.now() - activity.reportedAt > 90000;
  $('worker-health').textContent = stale ? 'Worker report overdue'
    : activity.reportedAt ? 'Worker reporting · ' + activity.memoryMb + ' MB' : 'Waiting for first report';
  for (const key of ['received', 'processed', 'ignored', 'failed']) {
    $('cmd-' + key).textContent = String(activity[key] ?? 0);
  }
  $('cmd-acks').textContent = (activity.acknowledged ?? 0) + ' / ' + (activity.submitted ?? 0);
  const localTime = ts => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const details = [activity.lastCommandAt ? 'Last command at ' + localTime(activity.lastCommandAt) : 'No commands yet'];
  if (activity.rejected) details.push(activity.rejected + ' rejected replies');
  if (activity.reconnects) details.push('Reconnect attempts ' + activity.reconnects);
  if (activity.lastDisconnectAt) {
    details.push('Last disconnect at ' + localTime(activity.lastDisconnectAt) +
      (activity.disconnectCode ? ' (code ' + activity.disconnectCode + ')' : ''));
  }
  if (status !== 'connected' && activity.nextRetryAt > Date.now()) details.push('Retry at ' + localTime(activity.nextRetryAt));
  $('activity-detail').textContent = details.join(' · ');
}

function updateConnection(data) {
  const initial = !connection.status;
  if (connection.rentalExpiresAt !== data.rentalExpiresAt || connection.rentalExpired !== data.rentalExpired) {
    notificationRevision++;
    notificationsLoading = false;
    notificationPollAt = 0;
    $('notifications-wrap').querySelectorAll('[data-renewal]').forEach(card => card.remove());
    $('notifications-wrap').hidden = !$('notifications-wrap').children.length;
  }
  connection = data;
  renderActivity(data);
  renderProfile(data);
  $('sync-warning').hidden = true;
  // Restore an existing attempt once, then respect the selected tab on polls.
  if (initial && ['pairing', 'qr', 'connecting'].includes(data.status) && data.connectionMethod) {
    currentConnectionMethod = data.connectionMethod === 'pairing' ? 'pairing' : 'qr';
  }
  clearInterval(countdownTimer);
  if (data.pairingCode || data.retryAt) countdownTimer = setInterval(renderConnection, 1000);
  updateConnectionMethodUI();
  renderLinkedAccount(data.linkedAccount);
  updateRentalStatus(data);
}

function renderLinkedAccount(account) {
  const image = $('linked-avatar');
  const fallback = $('linked-avatar-fallback');
  let profilePictureUrl = '';
  $('linked-account-name').textContent = account?.name || 'WhatsApp account';
  $('linked-account-phone').textContent = account?.phoneNumber
    ? `+${account.phoneNumber}`
    : 'Connected to WhatsApp';
  if (typeof account?.profilePictureUrl === 'string' && account.profilePictureUrl.trim()) {
    try {
      const url = new URL(account.profilePictureUrl, window.location.origin);
      if (url.protocol === 'https:' || url.protocol === 'http:') profilePictureUrl = url.href;
    } catch {}
  }

  if (image.dataset.profileUrl === profilePictureUrl) return;
  image.dataset.profileUrl = profilePictureUrl;
  image.hidden = true;
  fallback.hidden = false;
  if (!profilePictureUrl) {
    image.onload = null;
    image.onerror = null;
    image.removeAttribute('src');
    return;
  }
  image.onload = () => {
    image.hidden = false;
    fallback.hidden = true;
  };
  image.onerror = () => {
    const proxyUrl = new URL('/api/session/avatar', window.location.origin).href;
    if (image.src !== proxyUrl) {
      image.onerror = () => {
        image.hidden = true;
        fallback.hidden = false;
      };
      image.src = proxyUrl;
      return;
    }
    image.hidden = true;
    fallback.hidden = false;
  };
  image.src = profilePictureUrl;
}

const permissionControls = {
  autoreply:'autoReply', voiceNotes:'voiceNotes', voiceReplies:'voiceReplies', imageAI:'imageAI',
  groupChatAI:'groupAI', antideleteMsg:'recoveryMessages', antideleteStatus:'recoveryStatuses',
  antiedit:'antiEdit', autostatus:'autoStatusView', statusReact:'statusReact', anticall:'anticall', antilink:'antiLink',
  groupAdmin:'groupAdminTools', antiTagStatus:'antiTagStatus', antivv:'antiViewOnce'
};
function updateAntiVVControls() {
  const on = $('antiViewOnce').checked && !connection.blockedFeatures?.includes('antivv');
  $('antivv-scopes')?.classList.toggle('scope-bar-disabled', !on);
  for (const id of ['antiViewOnceDm', 'antiViewOnceGroups']) {
    const el = $(id);
    if (!el) continue;
    el.disabled = !on;
    el.closest('.scope-pill')?.classList.toggle('is-disabled', !on);
  }
}
function applyPermissions() {
  const blocked = new Set(connection.blockedFeatures || []);
  for (const [key,id] of Object.entries(permissionControls)) {
    const input = $(id);
    const row = input.closest('.row');
    const denied = blocked.has(key);
    if (denied) input.checked = false;
    input.disabled = denied;
    row.classList.toggle('restricted', denied);
    const label = row.querySelector('.row-label');
    if (denied && !label.querySelector('.policy-note')) {
      const hint = document.createElement('small');
      hint.className = 'policy-note';
      hint.textContent = 'Managed by admin';
      label.append(hint);
    } else if (!denied) label.querySelector('.policy-note')?.remove();
  }
  if (blocked.has('antivv')) {
    if ($('antiViewOnceDm')) $('antiViewOnceDm').checked = false;
    if ($('antiViewOnceGroups')) $('antiViewOnceGroups').checked = false;
  }
  updateAntiVVControls();
  const publicMode = $('command-mode').querySelector('[value=public]');
  publicMode.disabled = blocked.has('publicCommands');
  publicMode.textContent = publicMode.disabled ? 'Public · Managed by admin' : 'Public · Everyone';
}
function applySettings(settings = {}) {
  $('recoveryMessages').checked = settings.recoverDeleted === true;
  $('recoveryStatuses').checked = settings.recoverDeletedStatus === true;
  if ($('antiEdit')) $('antiEdit').checked = settings.antiEdit !== false;
  $('antiViewOnce').checked = settings.antiViewOnce !== false;
  if ($('antiViewOnceDm')) $('antiViewOnceDm').checked = settings.antiViewOnceDm !== false;
  if ($('antiViewOnceGroups')) $('antiViewOnceGroups').checked = settings.antiViewOnceGroups !== false;
  updateAntiVVControls();
  $('anticall').checked = settings.anticall === true;
  const autoReplyActive = (settings.autoReply ?? settings.chatAI) === true;
  $('autoReply').checked = autoReplyActive;
  $('voiceNotes').checked = settings.voiceNotes === true;
  $('voiceReplies').checked = settings.voiceReplies === true;
  $('imageAI').checked = settings.imageAI === true;
  const rawPresence = settings.presence ?? (settings.ghostMode ? 'off' : 'auto');
  const normalizedPresence = rawPresence === true ? 'auto' : (rawPresence === false ? 'off' : (rawPresence === 'available' ? 'online' : (rawPresence === 'composing' ? 'typing' : String(rawPresence))));
  $('presence').value = ['auto', 'online', 'typing', 'recording', 'off'].includes(normalizedPresence) ? normalizedPresence : 'auto';
  $('autoStatusView').checked = settings.autoStatusView === true;
  const statusReactOn = settings.statusReact !== false && (Array.isArray(settings.statusReaction) ? settings.statusReaction.length > 0 : Boolean(settings.statusReaction));
  $('statusReact').checked = statusReactOn;
  const reactions = Array.isArray(settings.statusReaction)
    ? settings.statusReaction.join(', ')
    : (typeof settings.statusReaction === 'string' && settings.statusReaction ? settings.statusReaction.split(/[\s,]+/).filter(Boolean).join(', ') : '💚');
  // A response for another field must not replace a draft or reset its
  // selection between the user selecting text and typing a correction.
  if (!edits.has('statusReaction')) $('statusReactionEmojis').value = reactions;
  $('antiTagStatus').checked = settings.antiTagStatus === true;
  $('groupAI').checked = settings.groupChatAI === true;
  const adminToolsActive = settings.groupAdminTools === true;
  $('groupAdminTools').checked = adminToolsActive;
  $('antiLink').checked = adminToolsActive && settings.antiLink === true;
  applyPermissions();
  updateReactionControls();
  updateAIControls();
  $('antiLink').disabled = !adminToolsActive || connection.blockedFeatures?.includes('antilink') === true;
  $('antiLink').closest('.row')?.classList.toggle('row-disabled', !adminToolsActive);
  $('command-mode').value = ['private','public'].includes(settings.mode) ? settings.mode : 'self';
  if ($('browserMode')) $('browserMode').value = settings.browserMode === 'web' ? 'web' : 'android';
  updateModeHint();
  $('commandPrefix').value = settings.commandPrefix || '.';
  $('aiPersona').value = settings.aiSystemPrompt || '';
  if (typeof syncLists === 'function') syncLists(settings);
  updateSectionCounts();
  const saveButton = document.getElementById('save-settings');
  if (saveButton) saveButton.disabled = true;
}

const SECTION_TOGGLES = {
  'protection-count': ['recoveryMessages', 'recoveryStatuses', 'antiEdit', 'antiViewOnce', 'anticall'],
  'automation-count': ['autoReply', 'voiceNotes', 'voiceReplies', 'imageAI', 'autoStatusView', 'statusReact', 'groupAI'],
  'groups-count': ['groupAdminTools', 'antiLink', 'antiTagStatus'],
};
function updateSectionCounts() {
  for (const [id, controls] of Object.entries(SECTION_TOGGLES)) {
    const el = $(id);
    if (!el) continue;
    const on = controls.filter(cid => $(cid)?.checked).length;
    el.textContent = on + ' / ' + controls.length + ' on';
    el.classList.toggle('has-active', on > 0);
  }
}

function clearQr() {
  qrRevision = null;
  $('qr').onerror = null;
  $('qr').removeAttribute('src');
  $('qr').hidden = true;
  $('qr-wrap').hidden = true;
  $('qr-placeholder').hidden = false;
}

function updateRentalStatus(data = {}) {
  const banner = $('rental-banner');
  const message = $('rental-message');
  if (!banner || !message) return;

  if (data.isAdmin) {
    banner.hidden = true;
    return;
  }

  if (data.rentalExpired) {
    banner.hidden = false;
    banner.classList.add('expired');
    message.textContent = 'Rental expired. Your bot has stopped. Contact the administrator to renew access.';
    clearQr();
  } else if (data.rentalExpiresAt) {
    banner.hidden = false;
    banner.classList.remove('expired');
    const end = new Date(data.rentalExpiresAt);
    const days = data.rentalDaysLeft;
    message.textContent = days <= 7
      ? 'Access ends ' + end.toLocaleString(undefined, {month:'short', day:'numeric', hour:'numeric', minute:'2-digit'}) + '. Contact the administrator to renew.'
      : 'Rental access · ' + days + ' days remaining';
  } else {
    banner.hidden = true;
  }
}

async function loadNotifications() {
  const wrap = $('notifications-wrap');
  if (!wrap || $('dashboard').hidden || notificationsLoading || Date.now() < notificationPollAt) return;
  const revision = ++notificationRevision;
  notificationsLoading = true;
  notificationPollAt = Date.now() + 60000;
  try {
    const data = await api('/api/notifications');
    if (revision !== notificationRevision) return;
    const items = Array.isArray(data.notifications) ? data.notifications : [];
    if (!items.length) {
      wrap.replaceChildren();
      wrap.hidden = true;
      return;
    }
    wrap.replaceChildren();
    wrap.hidden = false;
    for (const notif of items) {
      const card = document.createElement('div');
      if (String(notif.id).startsWith('renew-')) card.dataset.renewal = 'true';
      card.className = `notification-banner ${notif.type || 'announcement'}`;
      card.setAttribute('role', 'alert');

      const iconWrap = document.createElement('span');
      iconWrap.className = 'notification-icon';
      iconWrap.setAttribute('aria-hidden', 'true');
      iconWrap.innerHTML = notif.type === 'alert'
        ? '<svg class="icon-svg" viewBox="0 0 24 24"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>'
        : notif.type === 'warning'
          ? '<svg class="icon-svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>'
          : '<svg class="icon-svg" viewBox="0 0 24 24"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';

      const content = document.createElement('div');
      content.className = 'notification-content';
      const heading = document.createElement('strong');
      heading.className = 'notification-heading';
      heading.textContent = notif.title;
      const text = document.createElement('p');
      text.className = 'notification-text';
      text.textContent = notif.message;
      const time = document.createElement('span');
      time.className = 'notification-time';
      time.textContent = notif.created_at ? new Date(notif.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
      content.append(heading, text, time);

      const dismissBtn = document.createElement('button');
      dismissBtn.type = 'button';
      dismissBtn.className = 'button button-quiet notification-dismiss';
      dismissBtn.textContent = 'Dismiss';
      dismissBtn.addEventListener('click', async () => {
        try {
          await api(`/api/notifications/${encodeURIComponent(notif.id)}/dismiss`, { method: 'POST', body: '{}' });
          card.remove();
          if (!wrap.children.length) wrap.hidden = true;
        } catch (err) {
          show(friendlyError(err), true);
        }
      });

      card.append(iconWrap, content, dismissBtn);
      wrap.appendChild(card);
    }
  } catch {
    if (revision === notificationRevision) notificationPollAt = Date.now() + 15000;
  } finally {
    if (revision === notificationRevision) notificationsLoading = false;
  }
}

async function refresh() {
  if ($('dashboard').hidden || connectionRequestPending) return;
  if (refreshing) {
    refreshQueued = true;
    return;
  }
  const revision = connectionRevision;
  const settingsAtStart = settingsRevision;
  const saveInProgress = settingsSaving || settingsDirty;
  refreshing = true;
  try {
    const data = await api('/api/session');
    if ($('dashboard').hidden || revision !== connectionRevision) return;
    if (typeof data.status !== 'string' || !data.settings || typeof data.settings !== 'object') {
      throw new Error('Could not load your workspace. Try again.');
    }
    const pending = ['connecting', 'pairing', 'qr', 'reconnecting', 'disconnecting'].includes(data.status);
    refreshError = '';
    if (!sseSource && !sseRetryTimer && sseFailures === 0) connectEvents();
    nextPollAt = Date.now() + (sseConnected
      ? (pending || data.retryAt ? 10000 : 30000)
      : (pending || data.retryAt ? 3000 : data.status === 'connected' ? 15000 : 18000));
    updateConnection(data);
    const firstRender = $('workspace').hidden;
    $('workspace').hidden = false;
    $('workspace-loading').hidden = true;
    if (firstRender && navLinks.some(link => link.hash === location.hash)) {
      document.getElementById(location.hash.slice(1))?.scrollIntoView({behavior:'instant'});
    }
    if (firstRender) highlightNav();
    loadNotifications();
    $('admin-nav').hidden = data.isAdmin !== true;
    if (!saveInProgress && settingsAtStart === settingsRevision && !settingsDirty && !settingsSaving) {
      applySettings(data.settings);
    }

    if (data.qr && !data.rentalExpired) {
      if (data.qrRevision && qrRevision === data.qrRevision && !$('qr').hidden) return;
      try {
        clearQr();
        const qr = await api('/api/session/qr');
        if ($('dashboard').hidden || revision !== connectionRevision) return;
        $('qr').onerror = () => {
          clearQr();
          show('Could not display the QR code. Request a new one.', true);
        };
        if (typeof qr.dataUrl !== 'string' || !qr.dataUrl.startsWith('data:image/png;base64,')) throw new Error('Invalid QR image received.');
        qrRevision = qr.revision || data.qrRevision || null;
        $('qr').src = qr.dataUrl;
        $('qr').hidden = false;
        $('qr-wrap').hidden = false;
        $('qr-placeholder').hidden = true;
      } catch (error) {
        if ($('dashboard').hidden || revision !== connectionRevision) return;
        if (error.status !== 404) throw error;
        clearQr();
        $('connection-note').textContent = 'Waiting for the next QR code…';
        $('connection-note').hidden = false;
      }
    } else {
      clearQr();
    }
  } catch (error) {
    if (revision !== connectionRevision) return;
    if (error.status === 401) {
      window.sessionApi.reset();
      setAuthenticated(false);
      window.location.replace('/');
      return;
    }
    nextPollAt = Date.now() + Math.max(15000, error.retryDelay || 0);
    // A previous connection snapshot cannot confirm the current worker state.
    const message = friendlyError(error);
    if ($('workspace').hidden) {
      $('workspace-load-message').textContent = message;
      $('retry-workspace').hidden = false;
    } else {
      refreshError = message;
      clearQr();
      $('sync-message').textContent = message + ' Retrying automatically.';
      $('sync-warning').hidden = false;
      $('worker-activity').hidden = true;
      renderConnection();
    }
  } finally {
    refreshing = false;
    if (refreshQueued) {
      refreshQueued = false;
      refresh();
    }
  }
}

async function signOut() {
  if ($('signout').disabled) return;
  $('signout').disabled = true;
  try { await api('/api/logout', { method: 'POST', body: '{}' }); }
  catch (err) {
    if (err.status !== 401) {
      $('signout').disabled = false;
      show(friendlyError(err), true);
      return;
    }
  }
  window.sessionApi.reset();
  setAuthenticated(false);
  // Discard the old account's rendered messages, QR, and pending saves.
  window.location.replace('/');
}

async function submitLogin(event) {
  event.preventDefault();
  if ($('login-button').disabled) return;
  $('login-error').hidden = true;
  const username = $('username').value.trim();
  const password = $('password').value;
  if (!username || !password) {
    show('Enter your username and password.', true);
    return;
  }
  $('login-button').disabled = true;
  try {
    if (new TextEncoder().encode(password).length > 72) {
      throw new Error('Password is too long. Use at most 72 UTF-8 bytes.');
    }
    await api('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    $('password').value = '';
    setAuthenticated(true);
  } catch (error) {
    $('login-error').textContent = friendlyError(error);
    $('login-error').hidden = false;
  } finally {
    $('login-button').disabled = false;
  }
}

async function changeConnection(action, body = {}) {
  if (connectionRequestPending) return;
  connectionRequestPending = true;
  connectionRevision++;
  clearQr();
  renderConnection();
  try {
    $('session-result').textContent = '';
    const data = await api('/api/session/' + action, action === 'link' ? {method:'DELETE'} : {method:'POST', body:JSON.stringify(body)});
    if (action === 'restart') show('Worker starting. Your saved link was preserved.');
    if (action === 'link') {
      $('session-result').textContent = data.logoutSent ? 'Logout requested and local data removed. Check Linked devices in WhatsApp.' :
        'Local link removed. Check Linked devices in WhatsApp and log out this device if it is still listed.';
      show('Local WhatsApp link removed.');
    }
    if (action === 'disconnect') show(connection.status === 'connected' ? 'Bot stopped. Your WhatsApp link was preserved.' : 'Connection cancelled.');
  } catch (error) {
    show(friendlyError(error), true);
  } finally {
    connectionRequestPending = false;
    nextPollAt = 0;
    await refresh();
    renderConnection();
  }
}

function extractEmojis(value) {
  const emoji = /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)/u;
  const tokens = value.trim().split(/[\s,]+/).filter(Boolean);
  if (!tokens.length) return value.trim() ? null : ['💚'];
  const segmenter = typeof Intl?.Segmenter === 'function' ? new Intl.Segmenter('en', { granularity: 'grapheme' }) : null;
  const result = [];
  for (const token of tokens) {
    const parts = segmenter ? [...segmenter.segment(token)].map(part => part.segment) : [token];
    for (const part of parts) {
      if (!emoji.test(part) || part.length > 32 || result.length >= 10) return null;
      result.push(part);
    }
  }
  return result;
}

const VALID_PREFIX = /^[!#$%&*+,./:;=?@^_~|-]{1,3}$/;

async function saveSettings({ silent = false } = {}) {
  if (settingsSaving) {
    settingsSaveQueued = true;
    return;
  }
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = null;
  if (!edits.size) return;
  const saveRevision = settingsRevision;
  settingsSaving = true;
  saveStatus('Saving…');
  const saveButton = document.getElementById('save-settings');
  if (saveButton) saveButton.disabled = true;
  try {
    const autoReply = $('autoReply').checked;
    const emojiList = edits.has('statusReaction') ? extractEmojis($('statusReactionEmojis').value) : [];
    const invalidReactions = !emojiList;
    const reactionError = $('reaction-error');
    reactionError.hidden = !invalidReactions;
    reactionError.textContent = invalidReactions ? 'Use up to 10 emojis without other text.' : '';
    $('statusReactionEmojis').setAttribute('aria-invalid', String(invalidReactions));
    const rawPrefix = $('commandPrefix').value.trim();
    const cleanedPrefix = rawPrefix || '.';
    const invalidPrefix = edits.has('commandPrefix') && !VALID_PREFIX.test(cleanedPrefix);
    const prefixError = $('prefix-error');
    if (prefixError) {
      prefixError.hidden = !invalidPrefix;
      prefixError.textContent = invalidPrefix ? 'Use 1–3 punctuation marks (e.g. . or !).' : '';
    }
    $('commandPrefix').setAttribute('aria-invalid', String(invalidPrefix));
    const values = {
      recoverDeleted: $('recoveryMessages').checked,
      recoverDeletedStatus: $('recoveryStatuses').checked,
      antiEdit: $('antiEdit')?.checked !== false,
      antiViewOnce: $('antiViewOnce').checked,
      antiViewOnceDm: $('antiViewOnceDm')?.checked !== false,
      antiViewOnceGroups: $('antiViewOnceGroups')?.checked !== false,
      anticall: $('anticall').checked,
      voiceNotes: $('voiceNotes').checked,
      voiceReplies: $('voiceReplies').checked,
      imageAI: $('imageAI').checked,
      autoReply,
      presence: $('presence').value,
      autoStatusView: $('autoStatusView').checked,
      statusReact: $('statusReact').checked,
      statusReaction: emojiList,
      antiTagStatus: $('antiTagStatus').checked,
      groupChatAI: $('groupAI').checked,
      groupAdminTools: $('groupAdminTools').checked,
      antiLink: $('antiLink').checked,
      mode: $('command-mode').value,
      browserMode: $('browserMode')?.value === 'web' ? 'web' : 'android',
      commandPrefix: cleanedPrefix,
      aiSystemPrompt: $('aiPersona').value.trim(),
    };
    const payload = Object.fromEntries([...edits.keys()].map(key => [key, values[key]]));
    // Keep invalid draft fields local. Other toggles must still save.
    if (invalidReactions) delete payload.statusReaction;
    if (invalidPrefix) delete payload.commandPrefix;
    const hasInvalidDraft = invalidReactions || invalidPrefix;
    if (hasInvalidDraft && !Object.keys(payload).length) {
      saveStatus(invalidPrefix && !invalidReactions ? 'Command prefix needs attention.' : 'Status reactions need attention.', true);
      return;
    }
    let chatAIDeclined = false;
    let result;
    try {
      result = await api('/api/settings', { method: 'PATCH', body: JSON.stringify(payload) });
    } catch (error) {
      // ChatAI cannot be switched on without the server's Groq key. Retrying
      // without that one field keeps every other setting in the save — status
      // viewing among them — instead of losing all of them to it.
      if (!/ChatAI requires/i.test(error?.message || '')) throw error;
      chatAIDeclined = true;
      payload.autoReply = false;
      result = await api('/api/settings', { method: 'PATCH', body: JSON.stringify(payload) });
    }
    if ($('dashboard').hidden) return;
    if (!result.settings || typeof result.settings !== 'object' || Array.isArray(result.settings)) {
      throw new Error('The server did not confirm the settings. Refresh to check them.');
    }
    for (const [key, revision] of edits) {
      if (revision <= saveRevision && Object.hasOwn(payload, key)) edits.delete(key);
    }
    if (settingsRevision === saveRevision && hasInvalidDraft) {
      applySettings(result.settings);
      saveStatus(invalidPrefix && !invalidReactions
        ? 'Other settings saved. Check command prefix.'
        : 'Other settings saved. Check status reactions.', true);
      if (chatAIDeclined) show('Auto-reply stayed off because the server needs a Groq key.', true);
    } else if (settingsRevision === saveRevision) {
      settingsDirty = false;
      applySettings(result.settings);
      saveStatus(chatAIDeclined ? 'Saved with auto-reply off' : 'Saved');
      if (!silent || chatAIDeclined) {
        show(chatAIDeclined
          ? 'Saved. ChatAI needs the administrator’s Groq key, so auto-reply stayed off.'
          : 'Settings saved.');
      }
    } else {
      // Keep edits made while the request was in flight and persist them next.
      settingsDirty = true;
      settingsSaveQueued = true;
    }
  } catch (error) {
    if (error.status === 403 && saveRevision === settingsRevision) {
      // A member's permissions may have changed since the last poll.
      const latest = await api('/api/session').catch(() => null);
      if (latest && saveRevision === settingsRevision && !$('dashboard').hidden) {
        connection.blockedFeatures = latest.blockedFeatures || [];
        for (const key of connection.blockedFeatures) {
          const control = permissionControls[key];
          if (control) edits.delete(settingKeys[control] || control);
          if (key === 'antivv') {
            edits.delete('antiViewOnceDm');
            edits.delete('antiViewOnceGroups');
          }
          if (key === 'publicCommands') edits.delete('mode');
        }
        settingsDirty = edits.size > 0;
        if (!settingsDirty) applySettings(latest.settings);
        else {
          applyPermissions();
          updateAIControls();
          updateReactionControls();
          updateAntiVVControls();
          if (connection.blockedFeatures.includes('publicCommands')) $('command-mode').value = latest.settings.mode;
          if (connection.blockedFeatures.includes('antilink') || !$('groupAdminTools').checked) $('antiLink').disabled = true;
        }
      }
    }
    saveStatus('Save failed. ' + friendlyError(error), true);
    show(friendlyError(error), true);
  } finally {
    settingsSaving = false;
    if (saveButton) saveButton.disabled = !settingsDirty;
    if (settingsSaveQueued) {
      settingsSaveQueued = false;
      saveSettings({ silent: true });
    }
  }
}

async function restoreAuthentication() {
  // Sessions live in an HttpOnly cookie, so only the server can confirm one.
  $('retry-auth').hidden = true;
  $('auth-status').textContent = 'Loading your workspace…';
  try {
    setAuthenticated(await window.sessionApi.isAuthenticated());
  } catch (error) {
    $('auth-status').textContent = 'Could not check your sign-in. ' + friendlyError(error);
    $('retry-auth').hidden = false;
  }
}
$('retry-auth').addEventListener('click', restoreAuthentication);

$('retry-session').addEventListener('click', async () => {
  $('retry-session').disabled = true;
  try { await refresh(); }
  finally { $('retry-session').disabled = false; }
});
window.addEventListener('online', () => {
  if (!$('loading').hidden && !$('retry-auth').hidden) restoreAuthentication();
  else if (!$('dashboard').hidden) {
    sseFailures = 0;
    if (!sseSource) connectEvents();
    if (!$('sync-warning').hidden || !$('retry-workspace').hidden) refresh();
  }
});
$('retry-workspace').addEventListener('click', () => {
  $('retry-workspace').hidden = true;
  $('workspace-load-message').textContent = 'Loading your settings…';
  refresh();
});
$('login-form').addEventListener('submit', submitLogin);
$('connection-controls').addEventListener('submit', (event) => {
  event.preventDefault();
  if ($('connect').disabled) return;
  const phone = $('phone').value.trim();
  const phoneNumber = phone.replace(/\D/g, '');
  if (!/^\+?[\d\s()-]+$/.test(phone) || !/^[1-9]\d{6,14}$/.test(phoneNumber)) {
    show('Enter a valid phone number with country code.', true);
    $('phone').focus();
    return;
  }
  changeConnection('connect', { phoneNumber });
});
$('generate-qr').addEventListener('click', () => changeConnection('connect'));
$('refresh-qr').addEventListener('click', () => changeConnection('connect', { refreshQr: true }));
for (const id of ['disconnect', 'cancel-qr']) {
  $(id).addEventListener('click', () => changeConnection('disconnect'));
}

const saveSettingsButton = document.getElementById('save-settings');
if (saveSettingsButton) saveSettingsButton.addEventListener('click', saveSettings);
$('signout').addEventListener('click', signOut);
$('copy-pairing').addEventListener('click', async () => {
  const code = $('copy-pairing').dataset.code || $('pairing-code')?.textContent || '';
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code.trim());
    show('Pairing code copied.');
  } catch {
    show('Select the code and copy it by hand.', true);
  }
});
$('connection-method-switcher').addEventListener('keydown', (event) => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const qr = event.key === 'Home' || (event.key !== 'End' && currentConnectionMethod !== 'qr');
  setConnectionMethod(qr ? 'qr' : 'pairing');
  $('switch-method-' + currentConnectionMethod).focus();
});

$('switch-method-qr').addEventListener('click', () => setConnectionMethod('qr'));
$('switch-method-pairing').addEventListener('click', () => setConnectionMethod('pairing'));

function updateModeHint() {
  const hints = {
    self: 'Only you can run commands in direct chats and groups.',
    private: 'Listed admins can also run permitted commands.',
    public: 'Anyone can use public commands. Admin and owner restrictions still apply.'
  };
  $('mode-hint').textContent = hints[$('command-mode').value];
}
$('command-mode').addEventListener('change', updateModeHint);
const settingKeys = {
  recoveryMessages: 'recoverDeleted', recoveryStatuses: 'recoverDeletedStatus',
  groupAI: 'groupChatAI', 'command-mode': 'mode',
};
for (const id of [
  'recoveryMessages', 'recoveryStatuses', 'antiEdit', 'antiViewOnce', 'antiViewOnceDm', 'antiViewOnceGroups',
  'anticall', 'voiceNotes', 'voiceReplies', 'imageAI',
  'autoReply', 'autoStatusView', 'statusReact', 'antiTagStatus', 'groupAI',
  'groupAdminTools', 'antiLink', 'command-mode', 'presence', 'browserMode',
]) {
  $(id)?.addEventListener('change', () => {
    updateSectionCounts();
    queueAutoSave(settingKeys[id] || id, 250);
  });
}
$('antiViewOnce').addEventListener('change', updateAntiVVControls);
function updateReactionControls() {
  const enabled = $('autoStatusView').checked && !connection.blockedFeatures?.includes('statusReact');
  $('statusReact').disabled = !enabled;
  $('statusReact').closest('.row').classList.toggle('row-disabled', !enabled);
  const allowEmojis = enabled && $('statusReact').checked;
  $('statusReactionEmojis').disabled = !allowEmojis;
  $('statusReactionRow').classList.toggle('row-disabled', !allowEmojis);
}
$('autoStatusView').addEventListener('change', updateReactionControls);
$('statusReact').addEventListener('change', updateReactionControls);
$('statusReactionEmojis').addEventListener('input', () => queueAutoSave('statusReaction', 600));
function updateAIControls() {
  for (const id of ['voiceNotes', 'voiceReplies', 'imageAI']) {
    const disabled = !!connection.blockedFeatures?.includes(id) || !$('autoReply').checked || (id === 'voiceReplies' && !$('voiceNotes').checked);
    $(id).disabled = disabled;
    $(id).closest('.row').classList.toggle('row-disabled', disabled);
  }
}
$('autoReply').addEventListener('change', updateAIControls);
$('voiceNotes').addEventListener('change', updateAIControls);
$('groupAdminTools').addEventListener('change', () => {
  const on = $('groupAdminTools').checked && !connection.blockedFeatures?.includes('antilink');
  $('antiLink').disabled = !on;
  $('antiLink').closest('.row')?.classList.toggle('row-disabled', !on);
  if (!on) {
    $('antiLink').checked = false;
    edits.set('antiLink', settingsRevision);
  }
});
$('commandPrefix').addEventListener('input', () => queueAutoSave('commandPrefix', 700));
$('aiPersona').addEventListener('input', () => queueAutoSave('aiSystemPrompt', 900));
document.querySelectorAll('.persona-pill').forEach((pill) => {
  pill.addEventListener('click', () => {
    const prompt = pill.dataset.prompt ?? pill.textContent.trim();
    const field = $('aiPersona');
    const name = field.value.match(/^\s*Name\s*[:=]\s*([^.!?;\n]{1,64})(?:[.!?;\n]|$)/i)?.[1]?.trim();
    field.value = name && prompt ? 'Name: ' + name + '. ' + prompt : prompt;
    queueAutoSave('aiSystemPrompt', 300);
  });
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !$('dashboard').hidden) {
    notificationPollAt = 0;
    sseFailures = 0;
    if (!sseSource) connectEvents();
    if ($('device-panel').open) loadDevices();
    refresh();
  }
});
window.addEventListener('beforeunload', disconnectEvents);

async function initContactAdmin() {
  const link = $('login-contact-admin');
  if (!link) return;
  try {
    const res = await fetch('/api/public-settings', { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (data.adminWhatsApp) {
      const phone = data.adminWhatsApp.replace(/[^0-9]/g, '');
      const text = encodeURIComponent('Hello Admin, I need help with my Autoviewer account.');
      link.href = `https://wa.me/${phone}?text=${text}`;
      link.hidden = false;
    } else {
      link.hidden = true;
    }
  } catch {
    // Fail silently
  }
}

let profileEdited = false;
function renderProfile(data) {
  const name = data.displayName || data.userId || 'Member';
  const date = value => value ? new Date(value).toLocaleDateString(undefined, {day:'numeric', month:'short', year:'numeric'}) : '—';
  $('profile-name').textContent = name;
  $('profile-initial').textContent = Array.from(name)[0].toUpperCase();
  $('profile-user').textContent = '@' + (data.userId || 'member');
  $('password-user').value = data.userId || '';
  $('profile-role').textContent = data.isAdmin ? 'Administrator' : 'Member';
  $('profile-created').textContent = date(data.createdAt);
  $('profile-login').textContent = data.loginAt ? new Date(data.loginAt).toLocaleString() : '—';
  $('profile-rental').textContent = data.isAdmin || !data.rentalExpiresAt ? 'No expiry' : date(data.rentalExpiresAt);
  if (!profileEdited) $('profile-display').value = data.displayName || '';
}

$('profile-display').addEventListener('input', () => { profileEdited = true; $('profile-result').textContent = ''; });
$('profile-form').addEventListener('submit', async event => {
  event.preventDefault();
  const input = $('profile-display');
  const button = $('save-profile');
  if (button.disabled) return;
  button.disabled = input.disabled = true;
  try {
    const data = await api('/api/account/profile', { method:'PATCH', body:JSON.stringify({displayName:input.value}) });
    profileEdited = false;
    connection.displayName = data.displayName;
    renderProfile(connection);
    $('profile-result').textContent = 'Profile saved.';
    refresh();
  } catch (error) { $('profile-result').textContent = friendlyError(error); }
  finally { button.disabled = input.disabled = false; }
});
$('password-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('change-password');
  if (button.disabled) return;
  const currentPassword = $('current-password').value;
  const newPassword = $('new-password').value;
  const result = $('password-result');
  result.classList.add('field-error');
  if (newPassword !== $('confirm-new-password').value) return void (result.textContent = 'Passwords do not match.');
  if (new TextEncoder().encode(newPassword).length > 72) return void (result.textContent = 'Use at most 72 UTF-8 bytes.');
  if (currentPassword === newPassword) return void (result.textContent = 'Choose a different password.');
  button.disabled = true;
  result.textContent = '';
  try {
    const data = await api('/api/account/password', {method:'POST', body:JSON.stringify({currentPassword,newPassword})});
    $('password-form').reset();
    result.classList.remove('field-error');
    result.textContent = data.signInRequired ? 'Password changed. Sign in again.' : 'Password changed. Other browsers were signed out.';
    if (data.signInRequired) window.location.replace('/');
    else {
      disconnectEvents();
      sseFailures = 0;
      refresh();
      if ($('device-panel').open) loadDevices();
    }
  } catch (error) { result.textContent = friendlyError(error); }
  finally { button.disabled = false; }
});
$('start-saved').addEventListener('click', () => changeConnection('restart'));
$('restart-worker').addEventListener('click', () => changeConnection('restart'));
$('unlink-whatsapp').addEventListener('click', () => $('unlink-dialog').showModal());
$('keep-link').addEventListener('click', () => $('unlink-dialog').close());
$('confirm-unlink').addEventListener('click', () => {
  $('unlink-dialog').close();
  if (!$('unlink-whatsapp').disabled) changeConnection('link');
});

const navLinks = [...document.querySelectorAll('.workspace-nav a')];
function highlightNav() {
  const marker = window.innerWidth <= 860 ? 120 : 180;
  const sections = navLinks.map(link => document.getElementById(link.hash.slice(1)).getBoundingClientRect());
  let index = 0;
  sections.forEach((rect, i) => {
    if (rect.top <= marker && (rect.top > sections[index].top || navLinks[i].hash === location.hash)) index = i;
  });
  if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) index = navLinks.length - 1;
  const active = navLinks[index];
  if (active.hasAttribute('aria-current')) return;
  for (const link of navLinks) {
    if (link === active) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
}
window.addEventListener('hashchange', highlightNav);
window.addEventListener('scroll', highlightNav, {passive:true});
window.addEventListener('resize', highlightNav);
highlightNav();

const LIST_KEYS = ['allow', 'block', 'admins'];
const listDirty = new Set();
function syncLists(settings = {}) {
  for (const key of LIST_KEYS) {
    const field = $('list-' + key);
    const badge = $('list-' + key + '-count');
    if (!field || listDirty.has(key)) continue;
    const values = Array.isArray(settings[key]) ? settings[key].filter(Boolean) : [];
    field.value = values.join('\n');
    if (badge) badge.textContent = String(values.length);
  }
}
for (const key of LIST_KEYS) {
  $('list-' + key)?.addEventListener('input', () => {
    listDirty.add(key);
    const result = $('lists-result');
    if (result) result.textContent = 'Unsaved list changes.';
  });
}
document.querySelectorAll('[data-list-save]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const key = btn.dataset.listSave;
    const field = $('list-' + key);
    const badge = $('list-' + key + '-count');
    const result = $('lists-result');
    if (!field || !LIST_KEYS.includes(key)) return;
    btn.disabled = true;
    try {
      const data = await api('/settings/update-lists', {
        method: 'POST',
        body: JSON.stringify({ key, value: field.value })
      });
      listDirty.delete(key);
      const saved = Array.isArray(data.values) ? data.values : [];
      field.value = saved.join('\n');
      if (badge) badge.textContent = String(saved.length);
      if (result) result.textContent = `Saved ${key} (${saved.length} number${saved.length === 1 ? '' : 's'}).`;
      show(`Saved ${key} list.`);
    } catch (err) {
      const msg = friendlyError(err);
      if (result) result.textContent = msg;
      show(msg, true);
    } finally {
      btn.disabled = false;
    }
  });
});

$('export-backup')?.addEventListener('click', async () => {
  const btn = $('export-backup');
  const result = $('backup-result');
  btn.disabled = true;
  try {
    const data = await api('/api/backup/export');
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'autoviewer-settings.json';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    if (result) result.textContent = 'Settings backup exported.';
    show('Settings backup downloaded.');
  } catch (err) {
    const msg = friendlyError(err);
    if (result) result.textContent = msg;
    show(msg, true);
  } finally {
    btn.disabled = false;
  }
});

$('import-backup-btn')?.addEventListener('click', async () => {
  const btn = $('import-backup-btn');
  const fileInput = $('import-backup-file');
  const result = $('backup-result');
  const file = fileInput?.files?.[0];
  if (!file) {
    if (result) result.textContent = 'Choose a backup JSON file first.';
    show('Choose a backup JSON file first.', true);
    return;
  }
  btn.disabled = true;
  try {
    const text = await file.text();
    const payload = JSON.parse(text);
    const data = await api('/api/backup/import', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    fileInput.value = '';
    const msg = `Imported ${data.applied ?? 0} setting${data.applied === 1 ? '' : 's'}.`;
    if (result) result.textContent = msg;
    show(msg);
    await refresh();
  } catch (err) {
    const msg = err instanceof SyntaxError ? 'Invalid JSON backup file.' : friendlyError(err);
    if (result) result.textContent = msg;
    show(msg, true);
  } finally {
    btn.disabled = false;
  }
});

initContactAdmin();
restoreAuthentication();
