import { MeshStoreNode } from './mesh.js';
import { formatBytes } from './config.js';
import { renderQrSvg } from './qr.js';

const $ = (id) => document.getElementById(id);

const els = {
  roomInput: $('room-input'),
  roomJoinBtn: $('room-join-btn'),
  qrBtn: $('qr-btn'),
  copyLinkBtn: $('copy-link-btn'),
  meshBadge: $('mesh-badge'),
  meshBadgeText: $('mesh-badge-text'),
  metricDevices: $('metric-devices'),
  metricWs: $('metric-ws'),
  metricCapacity: $('metric-capacity'),
  metricFree: $('metric-free'),
  metricUsed: $('metric-used'),
  metricChunks: $('metric-chunks'),
  metricMode: $('metric-mode'),
  metricModeSub: $('metric-mode-sub'),
  dropzone: $('dropzone'),
  browseBtn: $('browse-btn'),
  folderBtn: $('folder-btn'),
  newFolderBtn: $('new-folder-btn'),
  activeFolderLabel: $('active-folder-label'),
  folderBar: $('folder-bar'),
  fileInput: $('file-input'),
  folderInput: $('folder-input'),
  protectToggle: $('protect-toggle'),
  protectFields: $('protect-fields'),
  uploadPasswordInput: $('upload-password-input'),
  toggleUploadPw: $('toggle-upload-pw'),
  folderModal: $('folder-modal'),
  folderModalClose: $('folder-modal-close'),
  folderModalCreate: $('folder-modal-create'),
  newFolderName: $('new-folder-name'),
  passwordModal: $('password-modal'),
  passwordModalSubtitle: $('password-modal-subtitle'),
  passwordModalClose: $('password-modal-close'),
  passwordModalSubmit: $('password-modal-submit'),
  passwordModalError: $('password-modal-error'),
  unlockPasswordInput: $('unlock-password-input'),
  toggleUnlockPw: $('toggle-unlock-pw'),
  progressWrap: $('upload-progress-wrap'),
  progressLabel: $('upload-progress-label'),
  progressPct: $('upload-progress-pct'),
  progressBar: $('upload-progress-bar'),
  filesCount: $('files-count'),
  filesEmpty: $('files-empty'),
  filesList: $('files-list'),
  healBtn: $('heal-btn'),
  onlinePill: $('online-pill'),
  peersList: $('peers-list'),
  deviceNameInput: $('device-name-input'),
  saveNameBtn: $('save-name-btn'),
  quotaSlider: $('quota-slider'),
  quotaValue: $('quota-value'),
  modeSelect: $('mode-select'),
  wipeBtn: $('wipe-btn'),
  activityLog: $('activity-log'),
  clearLogBtn: $('clear-log-btn'),
  previewModal: $('preview-modal'),
  previewTitle: $('preview-title'),
  previewMeta: $('preview-meta'),
  previewBody: $('preview-body'),
  previewDownloadBtn: $('preview-download-btn'),
  previewCloseBtn: $('preview-close-btn'),
  qrModal: $('qr-modal'),
  qrCloseBtn: $('qr-close-btn'),
  qrSvgWrap: $('qr-svg-wrap'),
  qrUrlInput: $('qr-url-input'),
  qrCopyBtn: $('qr-copy-btn'),
};

let currentPreview = { url: null, name: '' };
let activeFolder = '';
const customFolders = new Set();
let lastSnapshot = null;

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return ch;
    }
  });
}

function getInitialRoom() {
  const hash = location.hash || '';
  const match = hash.match(/room=([^&]+)/);
  if (match && match[1]) {
    return decodeURIComponent(match[1]).slice(0, 64);
  }
  return 'default';
}

function showToast(message, level = 'info') {
  let container = document.getElementById('toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    container.className = 'toast-container';
    document.body.appendChild(container);
  }
  const el = document.createElement('div');
  el.className = `toast toast-${level}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.classList.add('toast-out');
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

function appendLog({ time, message, level }) {
  const div = document.createElement('div');
  div.className = `log-entry ${level || 'info'}`;
  const hhmmss = time.toTimeString().slice(0, 8);
  div.innerHTML = `<span class="log-time">${hhmmss}</span><span>${escapeHtml(message)}</span>`;
  els.activityLog.prepend(div);

  // Keep log bounded
  while (els.activityLog.children.length > 80) {
    els.activityLog.removeChild(els.activityLog.lastChild);
  }

  if (level === 'error') {
    showToast(message, 'error');
  }
}

function setProgress(label, ratio) {
  const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
  els.progressWrap.classList.remove('hidden');
  els.progressLabel.textContent = label;
  els.progressPct.textContent = `${pct}%`;
  els.progressBar.style.width = `${pct}%`;
}

function hideProgress() {
  setTimeout(() => {
    els.progressWrap.classList.add('hidden');
  }, 600);
}

function render(snapshot) {
  // Status badge
  if (snapshot.onlineCount > 0) {
    els.meshBadge.className = snapshot.wsConnected ? 'status-badge online' : 'status-badge warn';
    els.meshBadgeText.textContent = snapshot.wsConnected
      ? `ONLINE · ${snapshot.onlineCount} device${snapshot.onlineCount === 1 ? '' : 's'}`
      : 'RECONNECTING...';
  } else {
    els.meshBadge.className = 'status-badge offline';
    els.meshBadgeText.textContent = 'OFFLINE (0 devices)';
  }

  // Metrics
  els.metricDevices.textContent = String(snapshot.onlineCount);
  els.metricWs.textContent = snapshot.wsConnected ? `Pool: ${snapshot.room}` : 'Signaling offline (retrying)';
  els.metricCapacity.textContent = formatBytes(snapshot.totalQuotaBytes);
  els.metricFree.textContent = `${formatBytes(snapshot.totalFreeBytes)} free across pool`;
  els.metricUsed.textContent = formatBytes(snapshot.totalUsedBytes);
  els.metricChunks.textContent = `${snapshot.uniqueChunkCount} unique chunk(s)`;

  const isMirror = snapshot.self.replicationMode === 'mirror';
  els.metricMode.textContent = isMirror ? 'Full Mirror' : 'Balanced';
  els.metricModeSub.textContent = isMirror
    ? 'Any 1 device can serve all'
    : 'Capacity-weighted distribution';

  // Sync settings controls only if not actively typing
  if (document.activeElement !== els.deviceNameInput) {
    els.deviceNameInput.value = snapshot.self.name;
  }
  els.quotaSlider.value = String(snapshot.self.quotaMB);
  els.quotaValue.textContent = `${snapshot.self.quotaMB} MB`;
  els.modeSelect.value = snapshot.self.replicationMode;

  // Peers
  els.onlinePill.textContent = `${snapshot.onlineCount} online`;
  els.peersList.innerHTML = snapshot.peers
    .map((p) => {
      const pct = p.quotaBytes > 0 ? Math.min(100, Math.round((p.usedBytes / p.quotaBytes) * 100)) : 0;
      const stateLabel = p.isSelf
        ? 'Active (Local)'
        : p.state === 'open'
          ? p.transport === 'relay'
            ? 'Relay Open'
            : 'P2P Open'
          : 'Connecting...';
      const stateClass = p.state === 'open' ? '' : 'connecting';
      return `
        <div class="peer-item">
          <div class="peer-top">
            <div class="peer-name">${escapeHtml(p.name)}${p.isSelf ? '<span class="peer-tag">YOU</span>' : ''}</div>
            <div class="peer-state ${stateClass}">${stateLabel}</div>
          </div>
          <div class="peer-bar"><div class="peer-bar-fill" style="width:${pct}%"></div></div>
          <div class="peer-sub">
            <span>${formatBytes(p.usedBytes)} / ${formatBytes(p.quotaBytes)}</span>
            <span>${p.chunkCount} chunk(s)</span>
          </div>
        </div>
      `;
    })
    .join('');

  // Files + Folders
  lastSnapshot = snapshot;
  const allFiles = snapshot.files || [];
  const folderSet = new Set(customFolders);
  for (const f of allFiles) {
    if (f.folder) folderSet.add(f.folder);
  }
  const sortedFolders = Array.from(folderSet).sort((a, b) => a.localeCompare(b));
  if (els.activeFolderLabel) {
    els.activeFolderLabel.textContent = activeFolder ? `📁 ${activeFolder}` : 'All Files';
  }
  if (els.folderBar) {
    if (sortedFolders.length === 0) {
      els.folderBar.classList.add('hidden');
      els.folderBar.innerHTML = '';
    } else {
      els.folderBar.classList.remove('hidden');
      const tabs = ['<button type="button" class="folder-tab ' + (!activeFolder ? 'active' : '') + '" data-folder="">All (' + allFiles.length + ')</button>']
        .concat(sortedFolders.map((name) => {
          const count = allFiles.filter((f) => f.folder === name).length;
          const activeCls = activeFolder === name ? 'active' : '';
          return `<button type="button" class="folder-tab ${activeCls}" data-folder="${escapeHtml(name)}">📁 ${escapeHtml(name)} (${count})</button>`;
        }));
      els.folderBar.innerHTML = tabs.join('');
    }
  }

  const files = activeFolder ? allFiles.filter((f) => f.folder === activeFolder) : allFiles;
  els.filesCount.textContent = String(files.length);
  els.filesEmpty.classList.toggle('hidden', files.length > 0);
  els.filesList.innerHTML = files
    .map((f) => {
      let badgeClass = 'badge-healthy';
      let badgeLabel = `${f.avgReplicas.toFixed(1)}x · Safe`;
      if (f.status === 'single-copy') {
        badgeClass = 'badge-single';
        badgeLabel = '1 copy · Single device';
      } else if (f.status === 'degraded') {
        badgeClass = 'badge-degraded';
        badgeLabel = `${f.availabilityPct}% · Reconnect to heal`;
      } else if (f.status === 'offline') {
        badgeClass = 'badge-offline';
        badgeLabel = 'Offline · Open source device';
      }

      const isOffline = f.status === 'offline';
      const savedPct = f.compression === 'gzip' && f.storedSize && f.size
        ? Math.round((1 - f.storedSize / f.size) * 100)
        : 0;
      const folderBadge = f.folder
        ? `<span class="badge folder-chip" data-folder="${escapeHtml(f.folder)}">📁 ${escapeHtml(f.folder)}</span>`
        : '';
      const lockBadge = f.encrypted
        ? '<span class="badge badge-lock">🔒 Protected</span>'
        : '';
      const holdersText = f.holders.length > 0 ? f.holders.join(', ') : 'none online';
      return `
        <div class="file-row" data-file-id="${escapeHtml(f.id)}" data-encrypted="${f.encrypted ? '1' : '0'}">
          <div class="file-info">
            <div class="file-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</div>
            <div class="file-meta">
              ${folderBadge}
              ${lockBadge}
              <span>${formatBytes(f.size)}</span>
              ${savedPct > 0 ? `<span class="badge badge-healthy">gzip −${savedPct}%</span>` : ''}
              <span>${f.chunkCount} chunk(s)</span>
              <span class="badge ${badgeClass}">${badgeLabel}</span>
              <span>On: ${escapeHtml(holdersText)}</span>
            </div>
          </div>
          <div class="file-actions">
            <button class="btn btn-ghost btn-sm" data-action="view" ${isOffline ? 'disabled title="Open the device holding this file first"' : ''}>View</button>
            <button class="btn btn-primary btn-sm" data-action="download" ${isOffline ? 'disabled title="Open the device holding this file first"' : ''}>Download</button>
            <button class="btn btn-danger-ghost btn-sm" data-action="delete">Delete</button>
          </div>
        </div>
      `;
    })
    .join('');
}

const node = new MeshStoreNode({
  onStateChange: render,
  onLog: appendLog,
});

// --- Upload handling ---

async function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  const password = els.protectToggle?.checked ? (els.uploadPasswordInput?.value || '').trim() : '';
  if (els.protectToggle?.checked && !password) {
    showToast('Enter a password or uncheck "Protect uploads".', 'error');
    els.uploadPasswordInput?.focus();
    return;
  }

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const rel = file.webkitRelativePath || '';
    const relFolder = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    const folder = relFolder || activeFolder;
    if (folder) customFolders.add(folder);
    try {
      await node.uploadFile(
        file,
        ({ phase, progress }) => {
          const label = phase === 'hashing' ? `Compressing & preparing ${file.name}...` : `Uploading ${file.name} (${i + 1}/${files.length})...`;
          setProgress(label, progress);
        },
        { folder, password }
      );
      showToast(`Uploaded ${file.name}`, 'success');
    } catch (err) {
      appendLog({ time: new Date(), message: `Upload failed: ${err.message}`, level: 'error' });
    }
  }
  hideProgress();
}

function togglePwVisibility(input, btn) {
  if (!input || !btn) return;
  const showing = input.type === 'text';
  input.type = showing ? 'password' : 'text';
  btn.textContent = showing ? 'Show' : 'Hide';
}

els.protectToggle?.addEventListener('change', () => {
  const on = els.protectToggle.checked;
  els.protectFields?.classList.toggle('hidden', !on);
  if (on) els.uploadPasswordInput?.focus();
});

els.toggleUploadPw?.addEventListener('click', () => {
  togglePwVisibility(els.uploadPasswordInput, els.toggleUploadPw);
});

els.toggleUnlockPw?.addEventListener('click', () => {
  togglePwVisibility(els.unlockPasswordInput, els.toggleUnlockPw);
});

function openFolderModal() {
  els.newFolderName.value = '';
  els.folderModal?.classList.remove('hidden');
  setTimeout(() => els.newFolderName?.focus(), 30);
}

function closeFolderModal() {
  els.folderModal?.classList.add('hidden');
}

function createFolderFromModal() {
  const name = (els.newFolderName?.value || '').replace(/^\/+|\/+$/g, '').trim();
  if (!name) {
    showToast('Enter a folder name.', 'error');
    return;
  }
  customFolders.add(name);
  activeFolder = name;
  closeFolderModal();
  if (lastSnapshot) render(lastSnapshot);
  showToast(`Switched to folder "${name}"`, 'success');
}

els.newFolderBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  openFolderModal();
});
els.folderModalClose?.addEventListener('click', closeFolderModal);
els.folderModal?.querySelector('.modal-backdrop')?.addEventListener('click', closeFolderModal);
els.folderModalCreate?.addEventListener('click', createFolderFromModal);
els.newFolderName?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') createFolderFromModal();
});

els.folderBar?.addEventListener('click', (e) => {
  const tab = e.target.closest('.folder-tab');
  if (!tab) return;
  activeFolder = tab.dataset.folder || '';
  if (lastSnapshot) render(lastSnapshot);
});

function promptUnlockPassword(fileName, errorMsg = '') {
  return new Promise((resolve) => {
    if (!els.passwordModal) {
      resolve(null);
      return;
    }
    els.passwordModalSubtitle.textContent = `Enter password to unlock "${fileName}".`;
    els.unlockPasswordInput.value = '';
    els.unlockPasswordInput.type = 'password';
    if (els.toggleUnlockPw) els.toggleUnlockPw.textContent = 'Show';
    if (errorMsg) {
      els.passwordModalError.textContent = errorMsg;
      els.passwordModalError.classList.remove('hidden');
    } else {
      els.passwordModalError.classList.add('hidden');
    }
    els.passwordModal.classList.remove('hidden');
    setTimeout(() => els.unlockPasswordInput?.focus(), 30);

    const cleanup = () => {
      els.passwordModal.classList.add('hidden');
      els.passwordModalSubmit.removeEventListener('click', onSubmit);
      els.passwordModalClose.removeEventListener('click', onCancel);
      els.passwordModal.querySelector('.modal-backdrop')?.removeEventListener('click', onCancel);
      els.unlockPasswordInput.removeEventListener('keydown', onKey);
    };
    const onSubmit = () => {
      const val = els.unlockPasswordInput.value.trim();
      if (!val) {
        els.passwordModalError.textContent = 'Please enter a password.';
        els.passwordModalError.classList.remove('hidden');
        return;
      }
      cleanup();
      resolve(val);
    };
    const onCancel = () => {
      cleanup();
      resolve(null);
    };
    const onKey = (e) => {
      if (e.key === 'Enter') onSubmit();
      if (e.key === 'Escape') onCancel();
    };
    els.passwordModalSubmit.addEventListener('click', onSubmit);
    els.passwordModalClose.addEventListener('click', onCancel);
    els.passwordModal.querySelector('.modal-backdrop')?.addEventListener('click', onCancel);
    els.unlockPasswordInput.addEventListener('keydown', onKey);
  });
}

els.browseBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  els.fileInput.click();
});

els.folderBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  els.folderInput?.click();
});

els.folderInput?.addEventListener('change', (e) => {
  handleFiles(e.target.files);
  e.target.value = '';
});

els.dropzone.addEventListener('click', () => els.fileInput.click());

els.fileInput.addEventListener('change', (e) => {
  handleFiles(e.target.files);
  e.target.value = '';
});

els.dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  els.dropzone.classList.add('dragover');
});

els.dropzone.addEventListener('dragleave', () => {
  els.dropzone.classList.remove('dragover');
});

els.dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  els.dropzone.classList.remove('dragover');
  handleFiles(e.dataTransfer.files);
});

// --- File Actions (View / Download / Delete) ---

els.filesList.addEventListener('click', async (e) => {
  const folderChip = e.target.closest('.folder-chip');
  if (folderChip && folderChip.dataset.folder) {
    activeFolder = folderChip.dataset.folder;
    if (lastSnapshot) render(lastSnapshot);
    return;
  }

  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const row = btn.closest('.file-row');
  if (!row) return;
  const fileId = row.dataset.fileId;
  const action = btn.dataset.action;

  if (action === 'delete') {
    const name = row.querySelector('.file-name')?.textContent || 'this file';
    if (!confirm(`Delete "${name}" from ALL connected devices?`)) return;
    await node.deleteFile(fileId);
    return;
  }

  const fileName = row.querySelector('.file-name')?.textContent || 'file';

  if (action === 'download') {
    const isEncrypted = row.dataset.encrypted === '1';
    let password = '';
    if (isEncrypted) {
      const entered = await promptUnlockPassword(fileName);
      if (entered === null) return;
      password = entered;
    }
    try {
      btn.disabled = true;
      const { blob, record, sources } = await node.retrieveFile(fileId, (ratio) => {
        setProgress(`Fetching chunks...`, ratio);
      }, password);
      hideProgress();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = record.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      const srcSummary = sources.map((s) => `${s.name}: ${s.count}`).join(', ');
      appendLog({ time: new Date(), message: `Downloaded "${record.name}" (${srcSummary}).`, level: 'success' });
    } catch (err) {
      hideProgress();
      appendLog({ time: new Date(), message: `Download failed: ${err.message}`, level: 'error' });
    } finally {
      btn.disabled = false;
    }
    return;
  }

  if (action === 'view') {
    const isEncrypted = row.dataset.encrypted === '1';
    let password = '';
    if (isEncrypted) {
      const entered = await promptUnlockPassword(fileName);
      if (entered === null) return;
      password = entered;
    }
    try {
      btn.disabled = true;
      const { blob, record, sources } = await node.retrieveFile(fileId, (ratio) => {
        setProgress(`Loading preview...`, ratio);
      }, password);
      hideProgress();
      openPreview(record, blob, sources);
    } catch (err) {
      hideProgress();
      appendLog({ time: new Date(), message: `Preview failed: ${err.message}`, level: 'error' });
    } finally {
      btn.disabled = false;
    }
  }
});

async function openPreview(record, blob, sources) {
  closePreview();
  const url = URL.createObjectURL(blob);
  currentPreview = { url, name: record.name };

  els.previewTitle.textContent = record.name;
  const srcSummary = sources.map((s) => `${s.name} (${s.count} chunk${s.count === 1 ? '' : 's'})`).join(' · ');
  els.previewMeta.textContent = `${formatBytes(record.size)} · Served via P2P from: ${srcSummary}`;
  els.previewBody.innerHTML = '';

  const mime = (record.mime || '').toLowerCase();
  const lowerName = record.name.toLowerCase();

  if (mime.startsWith('image/')) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = record.name;
    els.previewBody.appendChild(img);
  } else if (mime.startsWith('video/')) {
    const video = document.createElement('video');
    video.src = url;
    video.controls = true;
    els.previewBody.appendChild(video);
  } else if (mime.startsWith('audio/')) {
    const audio = document.createElement('audio');
    audio.src = url;
    audio.controls = true;
    els.previewBody.appendChild(audio);
  } else if (mime === 'application/pdf' || lowerName.endsWith('.pdf')) {
    const iframe = document.createElement('iframe');
    iframe.src = url;
    els.previewBody.appendChild(iframe);
  } else if (
    mime.startsWith('text/') ||
    mime.includes('json') ||
    mime.includes('xml') ||
    mime.includes('javascript') ||
    /\.(md|txt|csv|json|js|ts|py|java|go|rs|html|css|yml|yaml|log|sh)$/i.test(lowerName)
  ) {
    const text = await blob.text();
    const pre = document.createElement('pre');
    pre.textContent = text.slice(0, 200000);
    els.previewBody.appendChild(pre);
  } else {
    const msg = document.createElement('div');
    msg.className = 'empty-state';
    msg.textContent = 'Inline preview is not available for this file type. Click Download to save it.';
    els.previewBody.appendChild(msg);
  }

  els.previewModal.classList.remove('hidden');
}

function closePreview() {
  els.previewModal.classList.add('hidden');
  if (currentPreview.url) {
    URL.revokeObjectURL(currentPreview.url);
    currentPreview = { url: null, name: '' };
  }
}

els.previewCloseBtn.addEventListener('click', closePreview);
els.previewModal.querySelector('.modal-backdrop').addEventListener('click', closePreview);
els.previewDownloadBtn.addEventListener('click', () => {
  if (!currentPreview.url) return;
  const a = document.createElement('a');
  a.href = currentPreview.url;
  a.download = currentPreview.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
});

// --- Room & Settings Controls ---

els.roomJoinBtn.addEventListener('click', () => {
  const room = els.roomInput.value.trim() || 'default';
  location.hash = `room=${encodeURIComponent(room)}`;
  node.switchRoom(room);
});

els.copyLinkBtn.addEventListener('click', async () => {
  const url = await getShareableUrl();
  try {
    await navigator.clipboard.writeText(url);
    const orig = els.copyLinkBtn.textContent;
    els.copyLinkBtn.textContent = 'Copied!';
    setTimeout(() => (els.copyLinkBtn.textContent = orig), 1400);
  } catch {
    prompt('Share this link with another device:', url);
  }
});

async function getShareableUrl() {
  const roomHash = `#room=${encodeURIComponent(node.room)}`;
  const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if (isLocal) {
    try {
      const info = await (await fetch('/api/info')).json();
      if (Array.isArray(info.lanUrls) && info.lanUrls.length > 0) {
        return `${info.lanUrls[0]}/${roomHash}`;
      }
    } catch {
      // fallback to location.origin
    }
  }
  return `${location.origin}/${roomHash}`;
}

async function openQrModal() {
  const url = await getShareableUrl();
  els.qrUrlInput.value = url;
  try {
    els.qrSvgWrap.innerHTML = renderQrSvg(url);
  } catch (err) {
    els.qrSvgWrap.textContent = `Could not generate QR: ${err.message}`;
  }
  els.qrModal.classList.remove('hidden');
}

function closeQrModal() {
  els.qrModal.classList.add('hidden');
}

els.qrBtn.addEventListener('click', openQrModal);
els.qrCloseBtn.addEventListener('click', closeQrModal);
els.qrModal.querySelector('.modal-backdrop').addEventListener('click', closeQrModal);
els.qrCopyBtn.addEventListener('click', async () => {
  const url = els.qrUrlInput.value;
  try {
    await navigator.clipboard.writeText(url);
    els.qrCopyBtn.textContent = 'Copied!';
    setTimeout(() => (els.qrCopyBtn.textContent = 'Copy'), 1400);
  } catch {
    els.qrUrlInput.select();
  }
});

els.saveNameBtn.addEventListener('click', () => {
  node.setDeviceName(els.deviceNameInput.value);
});

els.quotaSlider.addEventListener('input', () => {
  els.quotaValue.textContent = `${els.quotaSlider.value} MB`;
});

els.quotaSlider.addEventListener('change', () => {
  node.setQuotaMB(Number(els.quotaSlider.value));
});

els.modeSelect.addEventListener('change', () => {
  node.setReplicationMode(els.modeSelect.value);
});

els.healBtn.addEventListener('click', () => {
  node.reconcileAndHeal();
  appendLog({ time: new Date(), message: 'Triggered manual replica sync & self-healing.' });
});

els.wipeBtn.addEventListener('click', async () => {
  if (!confirm('Clear all locally cached chunks & manifest on THIS device? (Online peers will re-sync files if connected.)')) return;
  await node.wipeLocalDevice();
});

els.clearLogBtn.addEventListener('click', () => {
  els.activityLog.innerHTML = '';
});

// --- Boot ---
const initialRoom = getInitialRoom();
els.roomInput.value = initialRoom;
node.init(initialRoom);
