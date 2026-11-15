const API_URL = '/api';
const token = localStorage.getItem('maddix_token');

if (!token) {
  window.location.href = '/';
}

document.addEventListener('DOMContentLoaded', () => {
  loadStats();
  loadUsers();
  loadBots();
  loadBotPricing();
  loadPackages();
  loadBranding();
  loadPayments();
  loadAwardOptions();
});

const MY_USER = (() => {
  try { return JSON.parse(localStorage.getItem('maddix_user') || '{}'); } catch (_) { return {}; }
})();

// ==================== STATS ====================
async function loadStats() {
  try {
    const res = await fetch(`${API_URL}/admin/stats`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Failed to load stats');
    const data = await res.json();
    document.getElementById('admin-users').textContent = data.stats.users;
    document.getElementById('admin-bots').textContent = data.stats.totalBots;
    document.getElementById('admin-active').textContent = data.stats.activeBots;
    const rev = document.getElementById('admin-revenue');
    if (rev) rev.textContent = Number(data.stats.revenue || 0).toLocaleString('en-UG');
    const pend = document.getElementById('admin-pending-payments');
    if (pend) pend.textContent = data.stats.pendingPayments || 0;
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

// ==================== USER MANAGEMENT ====================
async function loadUsers() {
  try {
    const res = await fetch(`${API_URL}/admin/users`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await res.json();
    const container = document.getElementById('users-list');
    
    if (!data.users || data.users.length === 0) {
      container.innerHTML = '<div class="empty-state">No users registered yet</div>';
      return;
    }

    container.innerHTML = data.users.map(u => {
      const userJson = encodeURIComponent(JSON.stringify(u));
      return `
        <div class="bot-item">
          <div>
            <strong>${u.username}</strong> ${u.role === 'admin' ? '<span class="status-badge status-pending" style="font-size: 10px;">Admin</span>' : ''}
            <div style="color: var(--text-muted); font-size: 13px; margin-top: 4px;">
              ${u.email} | Status: <span style="color: ${u.isActive ? 'var(--success)' : 'var(--danger)'}">${u.isActive ? 'Active' : 'Disabled'}</span>
            </div>
          </div>
          <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
            <button class="btn btn-secondary btn-sm" onclick="focusAwardFor('${u._id}')" title="Give this user a bot for free">🎁 Free bot</button>
            <button class="btn btn-primary btn-sm" onclick="openEditUser('${userJson}')">Edit</button>
            <button class="btn btn-danger btn-sm" onclick="deleteUser('${u._id}')" style="background: var(--danger);">Delete</button>
          </div>
        </div>
      `;
    }).join('');
  } catch (err) {
    showToast('error', 'Error', 'Failed to load users');
  }
}

function openEditUser(encodedUser) {
  const u = JSON.parse(decodeURIComponent(encodedUser));
  
  const modal = document.createElement('div');
  modal.className = 'modal-overlay active';
  modal.id = 'edit-user-modal';
  modal.innerHTML = `
    <div class="modal" style="max-width: 450px;">
      <h2>Edit User</h2>
      <p>Modify account options for ${u.username}</p>
      <form id="edit-user-form" onsubmit="saveUser(event, '${u._id}')">
        <div class="form-group">
          <label>Username</label>
          <input type="text" id="edit-username" value="${u.username}" required>
        </div>
        <div class="form-group">
          <label>Email</label>
          <input type="email" id="edit-email" value="${u.email}" required>
        </div>
        <div class="form-group">
          <label>Role</label>
          <select id="edit-role" class="duration-select" style="width: 100%; padding: 12px 16px; background: var(--input-bg); color: var(--text); border: 1px solid var(--border); border-radius: 8px;">
            <option value="user" ${u.role === 'user' ? 'selected' : ''}>User</option>
            <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin</option>
          </select>
        </div>
        <div class="form-group" style="display: flex; align-items: center; gap: 8px; margin-top: 12px;">
          <input type="checkbox" id="edit-active" ${u.isActive ? 'checked' : ''} style="width: auto;">
          <label for="edit-active" style="margin-bottom: 0;">Account Active</label>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" onclick="document.getElementById('edit-user-modal').remove()">Cancel</button>
          <button type="submit" class="btn btn-primary">Save Changes</button>
        </div>
      </form>
    </div>
  `;
  document.body.appendChild(modal);
}

async function saveUser(e, userId) {
  e.preventDefault();
  const username = document.getElementById('edit-username').value;
  const email = document.getElementById('edit-email').value;
  const role = document.getElementById('edit-role').value;
  const isActive = document.getElementById('edit-active').checked;

  try {
    const res = await fetch(`${API_URL}/admin/user/${userId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ username, email, role, isActive })
    });
    
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to update user');
    }

    showToast('success', 'User Updated', 'User account updated successfully');
    document.getElementById('edit-user-modal').remove();
    loadUsers();
    loadStats();
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

async function deleteUser(userId) {
  if (!confirm('⚠️ Are you sure you want to permanently delete this user?\nAll their deployed bots and configuration will be terminated!')) return;
  try {
    const res = await fetch(`${API_URL}/admin/user/${userId}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Failed to delete user');
    showToast('success', 'User Deleted', 'User deleted successfully');
    loadUsers();
    loadStats();
    loadBots();
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

// ==================== BOT MONITORING & CONTROL ====================
async function loadBots() {
  try {
    const res = await fetch(`${API_URL}/admin/bots`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await res.json();
    const container = document.getElementById('bots-list');
    
    if (!data.bots || data.bots.length === 0) {
      container.innerHTML = '<div class="empty-state">No bots deployed on the system</div>';
      return;
    }

    container.innerHTML = data.bots.map(b => {
      const expDate = b.expiresAt ? new Date(b.expiresAt).toLocaleDateString() : 'N/A';
      return `
        <div class="bot-item">
          <div>
            <strong>${b.name}</strong> <span style="font-size: 11px; color: var(--text-muted);">(${b.instanceId})</span>
            ${b.comped ? '<span class="status-badge" style="font-size:10px;background:rgba(168,85,247,.18);color:#c9b4ff;border:1px solid #6d4bb0;">FREE</span>' : ''}
            <div style="color: var(--text-muted); font-size: 13px; margin-top: 4px;">
              Owner: <strong>${b.user?.username || 'Deleted User'}</strong> (${b.user?.email || 'N/A'})
            </div>
            <div style="color: var(--text-muted); font-size: 12px; margin-top: 2px;">
              Type: ${b.botType} | Phone: ${b.phoneNumber || 'Not bound'} | Expires: <span style="color: var(--warning); font-weight: 600;">${b.lifetime ? 'Never' : expDate}</span> (${b.lifetime ? 'lifetime, free' : `${b.durationDays} days${b.comped ? ', free' : ''}`})
            </div>
            ${b.pairingCode ? `<div style="margin-top: 4px; font-size: 12px; color: var(--primary);">Pairing Code: <strong>${b.pairingCode}</strong></div>` : ''}
          </div>
          <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
            <span class="status-badge status-${b.status}">${b.status}</span>
            <button class="btn btn-secondary btn-sm" onclick="viewBotLogs('${b.instanceId}')">Logs</button>
            <button class="btn btn-secondary btn-sm" onclick="restartBotInstance('${b.instanceId}')">Restart</button>
            <button class="btn btn-secondary btn-sm" onclick="stopBotInstance('${b.instanceId}')">Stop</button>
            <button class="btn btn-danger btn-sm" onclick="deleteBotInstance('${b.instanceId}')" style="background: var(--danger);">Delete</button>
          </div>
        </div>
      `;
    }).join('');
  } catch (err) {
    showToast('error', 'Error', 'Failed to load bots');
  }
}

async function viewBotLogs(instanceId) {
  try {
    const res = await fetch(`${API_URL}/admin/bot/${instanceId}/logs`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Failed to load logs');
    const data = await res.json();
    
    const modal = document.createElement('div');
    modal.className = 'modal-overlay active';
    modal.id = 'logs-modal';
    modal.innerHTML = `
      <div class="modal" style="max-width: 650px; width: 90%;">
        <h2>Bot Logs - ${instanceId}</h2>
        <p>Real-time terminal output logs</p>
        <div class="logs-container" style="max-height: 350px; background: #000; color: #0f0; padding: 16px;">
          ${data.logs && data.logs.length > 0 ? data.logs.map(log => `
            <div class="log-entry" style="border: none; padding: 2px 0;">
              <span class="timestamp" style="color: #888;">[${new Date(log.timestamp).toLocaleTimeString()}]</span>
              <span class="log-${log.level}" style="color: ${log.level === 'error' ? '#ff5555' : '#55ff55'};">${log.message}</span>
            </div>
          `).join('') : '<p style="color: #888;">No logs are registered for this bot yet.</p>'}
        </div>
        <div class="modal-actions">
          <button class="btn btn-secondary" onclick="document.getElementById('logs-modal').remove()">Close</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

async function restartBotInstance(instanceId) {
  try {
    const res = await fetch(`${API_URL}/admin/bot/${instanceId}/restart`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Failed to restart bot');
    showToast('success', 'Bot Restarted', 'Restart command sent successfully');
    loadBots();
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

async function stopBotInstance(instanceId) {
  try {
    const res = await fetch(`${API_URL}/admin/bot/${instanceId}/stop`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Failed to stop bot');
    showToast('info', 'Bot Stopped', 'Bot instance has been stopped');
    loadBots();
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

async function deleteBotInstance(instanceId) {
  if (!confirm('⚠️ Permanently delete this bot? This will kill its process and purge its storage directory!')) return;
  try {
    const res = await fetch(`${API_URL}/admin/bot/${instanceId}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Failed to delete bot');
    showToast('success', 'Bot Deleted', 'Bot instance permanently removed');
    loadBots();
    loadStats();
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

// ==================== BOT CONFIGURATION & PRICING ====================
async function loadBotPricing() {
  try {
    const res = await fetch(`${API_URL}/admin/bot-pricing`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await res.json();
    const container = document.getElementById('bot-pricing-list');
    
    container.innerHTML = data.pricing.map(p => `
      <div class="package-card" style="margin-bottom: 12px;" data-bot-id="${p.botId}">
        <div style="font-weight: 700; margin-bottom: 8px; font-size: 15px; color: var(--primary);">${p.displayName || p.name} (${p.botId})</div>
        <div class="form-group" style="margin-bottom: 8px;">
          <label style="font-size: 12px;">Rent Cost (UGX)</label>
          <input type="number" class="bot-cost-input" value="${p.cost}" min="500" step="500" style="padding: 6px 12px;">
        </div>
        <div class="form-group" style="margin-bottom: 8px;">
          <label style="font-size: 12px;">Rent Duration (Days)</label>
          <input type="number" class="bot-duration-input" value="${p.durationDays || 30}" style="padding: 6px 12px;">
        </div>
        <div style="display: flex; align-items: center; gap: 8px; margin-top: 8px;">
          <input type="checkbox" class="bot-active-input" ${p.isActive ? 'checked' : ''} style="width: auto;">
          <label style="margin-bottom: 0; font-size: 13px;">Active / Available to rent</label>
        </div>
      </div>
    `).join('');
  } catch (err) {
    showToast('error', 'Error', 'Failed to load bot pricing');
  }
}

async function saveBotPrices() {
  const cards = document.querySelectorAll('#bot-pricing-list .package-card');
  const pricing = [];
  
  cards.forEach(card => {
    const botId = card.getAttribute('data-bot-id');
    const cost = parseInt(card.querySelector('.bot-cost-input').value);
    const durationDays = parseInt(card.querySelector('.bot-duration-input').value);
    const isActive = card.querySelector('.bot-active-input').checked;
    
    pricing.push({ botId, cost, durationDays, isActive });
  });

  try {
    const res = await fetch(`${API_URL}/admin/bot-pricing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ pricing })
    });
    if (!res.ok) throw new Error('Failed to save prices');
    showToast('success', 'Prices Saved', 'Bot prices and durations updated successfully');
    loadBotPricing();
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

// ==================== RENTAL PACKAGES ====================
async function loadPackages() {
  try {
    const res = await fetch(`${API_URL}/admin/packages`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await res.json();
    const container = document.getElementById('packages-list');
    
    if (!data.packages || data.packages.length === 0) {
      container.innerHTML = '<div class="empty-state" style="padding: 20px;">No custom rental packages created yet</div>';
      return;
    }

    container.innerHTML = `
      <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 12px;">
        ${data.packages.map(p => `
          <div class="package-card" style="display: flex; flex-direction: column; justify-content: space-between;">
            <div>
              <h4 style="color: var(--primary); margin-bottom: 6px;">${p.name}</h4>
              <div style="font-size: 13px; color: var(--text-muted); margin-bottom: 4px;">Bot: ${p.botType === 'bot-one' ? 'Maddix Bot One' : 'Maddix Bot Two'}</div>
              <div style="font-size: 13px; color: var(--text-muted); margin-bottom: 4px;">Duration: <strong>${p.durationDays} Days</strong></div>
              <div style="font-size: 15px; font-weight: 700; color: var(--warning); margin-top: 8px;">UGX ${Number(p.price).toLocaleString('en-UG')}</div>
            </div>
            <button class="btn btn-danger btn-sm" onclick="deletePackage('${p._id}')" style="margin-top: 12px; width: 100%;">Delete Package</button>
          </div>
        `).join('')}
      </div>
    `;
  } catch (err) {
    showToast('error', 'Error', 'Failed to load packages');
  }
}

async function createPackage() {
  const name = document.getElementById('pkg-name').value.trim();
  const botType = document.getElementById('pkg-bot-type').value;
  const price = parseInt(document.getElementById('pkg-price').value);
  const durationDays = parseInt(document.getElementById('pkg-duration').value);

  if (!name) {
    showToast('error', 'Validation Error', 'Please enter a package name');
    return;
  }

  try {
    const res = await fetch(`${API_URL}/admin/packages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ name, botType, price, durationDays })
    });
    
    if (!res.ok) throw new Error('Failed to create package');
    
    showToast('success', 'Package Created', 'Package created successfully');
    document.getElementById('pkg-name').value = '';
    loadPackages();
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

async function deletePackage(pkgId) {
  if (!confirm('Are you sure you want to delete this package?')) return;
  try {
    const res = await fetch(`${API_URL}/admin/packages/${pkgId}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Failed to delete package');
    showToast('success', 'Package Deleted', 'Package deleted successfully');
    loadPackages();
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}


// ==================== BOT BRANDING ====================
// Several promo links can be active at once; every one of them is appended to
// every bot reply (one line each, in this order).
let promoLinks = [];

function promoRowHtml(link, i) {
  return `
    <div class="promo-row" data-index="${i}" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;background:#0f1117;border:1px solid #2a2f3a;border-radius:8px;padding:8px 10px;">
      <input type="text" class="promo-icon" value="${(link.icon || '').replace(/"/g, '&quot;')}" placeholder="🔗" maxlength="8" style="width:64px;text-align:center;padding:8px;">
      <input type="text" class="promo-label" value="${(link.label || '').replace(/"/g, '&quot;')}" placeholder="Label (YouTube)" maxlength="40" style="flex:1 1 150px;min-width:120px;padding:8px;">
      <input type="url" class="promo-url" value="${(link.url || '').replace(/"/g, '&quot;')}" placeholder="https://…" style="flex:2 1 240px;min-width:180px;padding:8px;">
      <button type="button" class="btn btn-danger btn-sm" onclick="removePromoLinkRow(${i})" title="Remove this link" style="background:#e74c3c;color:#fff;border:none;">✕</button>
    </div>`;
}

function renderPromoLinkRows() {
  const box = document.getElementById('promo-links-list');
  if (!box) return;
  box.innerHTML = promoLinks.map(promoRowHtml).join('');
  box.querySelectorAll('input').forEach((el) => el.addEventListener('input', updatePromoPreview));
  updatePromoPreview();
}

function addPromoLinkRow(link) {
  promoLinks.push(link && typeof link === 'object' ? link : { icon: '🔗', label: '', url: '', enabled: true });
  renderPromoLinkRows();
}

function removePromoLinkRow(index) {
  promoLinks.splice(index, 1);
  renderPromoLinkRows();
}

function collectPromoLinks() {
  const rows = document.querySelectorAll('#promo-links-list .promo-row');
  const out = [];
  rows.forEach((row) => {
    const url = row.querySelector('.promo-url').value.trim();
    const label = row.querySelector('.promo-label').value.trim();
    const icon = row.querySelector('.promo-icon').value.trim();
    if (!url) return;
    out.push({ icon, label, url, enabled: true });
  });
  return out;
}

async function loadBranding() {
  try {
    const res = await fetch(`${API_URL}/admin/branding`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Failed to load branding');
    const { branding, youtubeCookies, downloadHealth: health } = await res.json();
    renderCookiesStatus(youtubeCookies);
    renderDownloadHealth(health);
    document.getElementById('brand-bot-name').value = branding.botName || '';
    document.getElementById('brand-bot-owner').value = branding.botOwner || '';
    document.getElementById('brand-owner-number').value = branding.ownerNumber || '';
    document.getElementById('brand-packname').value = branding.packname || '';
    document.getElementById('brand-author').value = branding.author || '';
    document.getElementById('brand-channel-link').value = branding.channelLink || '';
    document.getElementById('brand-channel-jid').value = branding.channelJid || '';
    // multi-link list (falls back to the old single promo fields)
    promoLinks = Array.isArray(branding.promoLinks) && branding.promoLinks.length
      ? branding.promoLinks.map((l) => ({ icon: l.icon || '', label: l.label || '', url: l.url || '', enabled: l.enabled !== false }))
      : (branding.promoUrl
          ? [{ icon: branding.promoIcon || '', label: branding.promoLabel || '', url: branding.promoUrl, enabled: true }]
          : []);
    if (!promoLinks.length) promoLinks = [{ icon: '🔗', label: '', url: '', enabled: true }];
    renderPromoLinkRows();
    const styleSel = document.getElementById('brand-promo-style');
    if (styleSel) styleSel.value = (branding.promoStyle === 'plain') ? 'plain' : 'fancy';
    document.getElementById('brand-promo-button').checked = branding.promoAsButton !== false;
    document.getElementById('brand-song-document').checked = branding.songAsDocument !== false;
    document.getElementById('brand-fast-songs').checked = branding.preferFastSongs !== false;
    document.getElementById('brand-group-link').value = branding.groupLink || '';
    updatePromoPreview();
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

function renderCookiesStatus(info) {
  const el = document.getElementById('yt-cookies-status');
  if (!el) return;
  if (info && info.browser) {
    el.innerHTML = `Cookies: <span style="color:#7ee2a8;">live from the logged-in browser</span> ` +
      `(<code>${info.browser}</code>) — the browser refreshes them, so they should not expire. ` +
      `The pasted file stays as a fallback.`;
    return;
  }
  if (info && info.set && info.hasLogin) {
    el.innerHTML = `Cookies: <span style="color:#7ee2a8;">login cookies on file</span> ` +
      `(${(info.bytes / 1024).toFixed(1)} KB, saved ${new Date(info.updatedAt).toLocaleString()})`;
  } else if (info && info.set) {
    el.innerHTML = `YouTube cookies: <span style="color:#ffd479;">expired</span> — YouTube is skipped and songs come ` +
      `from SoundCloud/Audius. Paste a fresh cookies.txt only if you want official YouTube audio.`;
  } else {
    el.innerHTML = `YouTube cookies: <span style="color:#ffb4a2;">none</span> — songs come from SoundCloud/Audius, ` +
      `.video needs cookies.`;
  }
}

function renderDownloadHealth(h) {
  const el = document.getElementById('yt-health-status');
  if (!el) return;
  if (!h) { el.textContent = 'Downloader: not checked yet'; return; }
  const when = h.checkedAt ? new Date(h.checkedAt).toLocaleString() : '?';
  if (h.ok) {
    el.innerHTML = `Downloads: <span style="color:#7ee2a8;">working via YouTube</span> (checked ${when})`;
  } else if (h.fallbackOk) {
    el.innerHTML = `Downloads: <span style="color:#7ee2a8;">working</span> — served by SoundCloud/Audius ` +
      `(YouTube unavailable, checked ${when})`;
  } else {
    const why = {
      cookies_expired: 'cookies expired — export a fresh cookies.txt',
      blocked: 'YouTube is blocking this server IP',
      no_formats: 'no downloadable stream served',
      test_video_unavailable: 'test video unavailable'
    }[h.reason] || h.reason || 'failed';
    const fb = h.fallbackOk
      ? ' <span style="color:#7ee2a8;">/ fallback OK</span>'
      : ' <span style="color:#ffb4a2;">/ fallback also down</span>';
    el.innerHTML = `YouTube: <span style="color:#ffb4a2;">not working</span> — ${why}${fb} (checked ${when})`;
  }
}

async function testDownloader() {
  const btn = document.getElementById('yt-test-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Testing… (up to 2 min)'; }
  try {
    const res = await fetch(`${API_URL}/admin/downloads/test`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Test failed');
    renderDownloadHealth(data.health);
    showToast(data.health && data.health.ok ? 'success' : 'error',
      data.health && data.health.ok ? 'Downloads working' : 'Downloads failing',
      data.health && data.health.ok ? 'A real stream was fetched from YouTube.' : (data.health.detail || 'See status line'));
  } catch (err) {
    showToast('error', 'Error', err.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Test downloader now'; }
  }
}

async function putBranding(payload) {
  const res = await fetch(`${API_URL}/admin/branding`, {
    method: 'PUT',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to save');
  return data;
}

async function saveYoutubeCookies() {
  const box = document.getElementById('brand-yt-cookies');
  const text = (box.value || '').trim();
  if (!text) return showToast('error', 'Nothing to save', 'Paste the contents of cookies.txt first');
  try {
    const data = await putBranding({ youtubeCookies: text });
    renderCookiesStatus(data.youtubeCookies);
    box.value = '';
    showToast('success', 'Cookies saved', '.song and .video can now download from YouTube');
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

async function clearYoutubeCookies() {
  try {
    const data = await putBranding({ youtubeCookiesClear: true });
    renderCookiesStatus(data.youtubeCookies);
    showToast('success', 'Cookies removed', 'Downloads will fall back to the public APIs');
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

async function saveBranding() {
  const payload = {
    botName: document.getElementById('brand-bot-name').value.trim(),
    botOwner: document.getElementById('brand-bot-owner').value.trim(),
    ownerNumber: document.getElementById('brand-owner-number').value.trim(),
    packname: document.getElementById('brand-packname').value.trim(),
    author: document.getElementById('brand-author').value.trim(),
    channelLink: document.getElementById('brand-channel-link').value.trim(),
    channelJid: document.getElementById('brand-channel-jid').value.trim(),
    promoLinks: collectPromoLinks(),
    // legacy single-link mirror (first enabled link) for older bot builds
    promoLabel: (collectPromoLinks()[0] || {}).label || '',
    promoIcon: (collectPromoLinks()[0] || {}).icon || '',
    promoUrl: (collectPromoLinks()[0] || {}).url || '',
    promoStyle: (document.getElementById('brand-promo-style')?.value) || 'fancy',
    promoAsButton: document.getElementById('brand-promo-button').checked,
    songAsDocument: document.getElementById('brand-song-document').checked,
    preferFastSongs: document.getElementById('brand-fast-songs').checked,
    groupLink: document.getElementById('brand-group-link').value.trim()
  };
  try {
    const res = await fetch(`${API_URL}/admin/branding`, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to save branding');
    showToast('success', 'Saved', 'Applied to every bot instantly — no restart needed.');
    loadBranding();
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

// Mirrors bots/*/lib/promoBlock.js so the preview is exactly what customers get.
const PROMO_DIVIDER = '━━━━━━━━━━━━━━━';

function buildPromoPreviewBlock(links, style) {
  if (!links.length) return '';
  if (style === 'plain') {
    return links.map((l) => `${l.icon ? l.icon + ' ' : ''}${l.label || 'Link'}: ${l.url}`).join('\n');
  }
  const cards = links.map((l) => `${l.icon || '🔗'} *${l.label || 'Link'}*\n↳ ${l.url}`).join('\n\n');
  return [
    PROMO_DIVIDER,
    '*🔗 QUICK LINKS*',
    PROMO_DIVIDER,
    '',
    cards,
    '',
    PROMO_DIVIDER,
    '_👆 Tap any link to open_'
  ].join('\n');
}

function updatePromoPreview() {
  const box = document.getElementById('brand-promo-preview');
  if (!box) return;
  const links = [];
  document.querySelectorAll('#promo-links-list .promo-row').forEach((row) => {
    const icon = row.querySelector('.promo-icon').value.trim();
    const label = row.querySelector('.promo-label').value.trim();
    const url = row.querySelector('.promo-url').value.trim();
    if (!url) return;
    links.push({ icon, label, url });
  });
  const block = buildPromoPreviewBlock(links, document.getElementById('brand-promo-style')?.value || 'fancy');
  if (!block) {
    box.textContent = '(promo block off — no link is appended)';
    box.style.color = '#8b93a1';
    return;
  }
  box.textContent = 'Pong!\n\n' + block;
  box.style.color = '#9fd6ff';
}

function wirePromoPreview() {
  const style = document.getElementById('brand-promo-style');
  if (style && !style.dataset.wired) {
    style.dataset.wired = '1';
    style.addEventListener('change', updatePromoPreview);
  }
  updatePromoPreview();
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', wirePromoPreview);
} else {
  wirePromoPreview();
}

// ==================== COMMON UTILITIES ====================
function showToast(type, title, message) {
  let container = document.querySelector('.toast-container');
  if (!container) {
    container = document.createElement('div');
    container.className = 'toast-container';
    document.body.appendChild(container);
  }
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `<h4>${title}</h4><p>${message}</p>`;
  container.appendChild(toast);
  setTimeout(() => toast.remove(), 4000);
}

function logout() {
  localStorage.removeItem('maddix_token');
  localStorage.removeItem('maddix_user');
  window.location.href = '/';
}

// ==================== PAYMENTS (LivePay) ====================
async function loadPayments() {
  const container = document.getElementById('admin-payments-list');
  const summary = document.getElementById('admin-payments-summary');
  if (!container) return;
  try {
    const res = await fetch(`${API_URL}/admin/payments`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Failed to load payments');
    const data = await res.json();
    const list = data.payments || [];

    if (summary) {
      summary.innerHTML = `Confirmed revenue: <strong>UGX ${Number(data.stats.revenue || 0).toLocaleString('en-UG')}</strong>
        across <strong>${data.stats.successful || 0}</strong> payment(s).`;
    }

    if (!list.length) {
      container.innerHTML = '<div class="empty-state">No payments yet</div>';
      return;
    }

    const colour = { success: 'var(--success)', failed: 'var(--danger)', pending: 'var(--warning)', expired: 'var(--text-muted)', cancelled: 'var(--text-muted)' };
    container.innerHTML = `<div class="bot-list">${list.map(p => `
      <div class="bot-item" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
        <div>
          <strong>UGX ${Number(p.amount).toLocaleString('en-UG')}</strong>
          <span style="color: var(--text-muted);">· ${p.planName} · ${p.botType}</span>
          <div style="color: var(--text-muted); font-size: 12px; margin-top: 4px;">
            ${new Date(p.createdAt).toLocaleString()} · ${p.user?.username || 'deleted user'} (${p.user?.email || '-'})
            · payer ${p.payerMsisdn} · ${p.network} · ref <code>${p.reference}</code>
          </div>
          ${p.message ? `<div style="color: var(--text-muted); font-size: 12px;">${p.message}</div>` : ''}
        </div>
        <span style="color:${colour[p.status] || 'inherit'};font-weight:600;text-transform:capitalize;">${p.status}</span>
      </div>`).join('')}</div>`;
  } catch (err) {
    container.innerHTML = `<div class="empty-state">${err.message}</div>`;
  }
}

// ==================== FREE BOTS (ADMIN AWARDS) ====================
// Rule 1: an admin can give a bot to any user, free.
// Rule 2: every admin gets their own bots free (handled server-side in
//         /api/payments/initiate, so nothing to do here).
let awardOptions = { users: [], bots: [], durations: [] };

async function loadAwardOptions() {
  const sel = document.getElementById('award-user');
  if (!sel) return;
  try {
    const res = await fetch(`${API_URL}/admin/award/options`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Failed to load users');
    awardOptions = await res.json();

    const me = MY_USER && (MY_USER._id || MY_USER.id);
    const users = awardOptions.users || [];
    sel.innerHTML = '';

    const byId = (id) => users.find((u) => u._id === id);
    if (me && byId(me)) {
      const u = byId(me);
      sel.innerHTML += `<option value="${u._id}">— myself — ${u.username} (${u.email})</option>`;
    }
    const rest = users.filter((u) => u._id !== me);
    if (rest.length) {
      sel.innerHTML += '<option disabled>──────────</option>';
      rest.forEach((u) => {
        const tag = u.role === 'admin' ? ' [admin]' : '';
        const off = u.isActive ? '' : ' — disabled';
        sel.innerHTML += `<option value="${u._id}">${u.username} (${u.email})${tag}${off} · ${u.bots} bot${u.bots === 1 ? '' : 's'}</option>`;
      });
    }
    if (!users.length) sel.innerHTML = '<option value="">No users yet</option>';

    const typeSel = document.getElementById('award-bot-type');
    if (typeSel && awardOptions.bots && awardOptions.bots.length) {
      typeSel.innerHTML = awardOptions.bots
        .map((b) => `<option value="${b.botId}">${b.displayName || b.botId}</option>`)
        .join('');
    }
  } catch (err) {
    sel.innerHTML = '<option value="">Could not load users</option>';
  }
}

function focusAwardFor(userId) {
  const sel = document.getElementById('award-user');
  if (!sel) return;
  if (![...sel.options].some((o) => o.value === userId)) return loadAwardOptions();
  sel.value = userId;
  document.getElementById('award-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  document.getElementById('award-phone')?.focus();
}

async function awardFreeBot() {
  const btn = document.getElementById('award-submit');
  const out = document.getElementById('award-result');
  const userId = document.getElementById('award-user').value;
  const botType = document.getElementById('award-bot-type').value;
  const instanceName = document.getElementById('award-name').value.trim();
  const phoneNumber = document.getElementById('award-phone').value.trim();
  const durationDays = document.getElementById('award-duration').value;
  const note = document.getElementById('award-note').value.trim();

  if (!userId) { showToast('error', 'No user', 'Pick who receives the bot'); return; }
  if (!/^\+?[0-9\s\-]{9,20}$/.test(phoneNumber)) {
    showToast('error', 'Number needed', 'Enter the WhatsApp number the bot will run on');
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Deploying…';
  if (out) out.innerHTML = '<span style="opacity:.7;">Creating the bot…</span>';

  try {
    const res = await fetch(`${API_URL}/admin/bot/award`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ userId, botType, instanceName, phoneNumber, durationDays, note })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Award failed');

    const i = data.instance;
    const freeFor = i.lifetime ? 'lifetime' : `${i.durationDays} days`;
    if (out) {
      out.innerHTML = `
        <div style="background:#132a1b;border:1px solid #2f6b45;border-radius:8px;padding:10px 12px;">
          ✅ <strong>${data.user.username}</strong> now has <strong>${i.name}</strong><br>
          <span style="opacity:.8;">ID <code>${i.instanceId}</code> · free for ${freeFor} · no payment taken</span><br>
          <span style="opacity:.8;">It is connecting now — the pairing code appears in All Bots / on their dashboard.</span>
        </div>`;
    }
    showToast('success', 'Free bot awarded', `${i.name} → ${data.user.username}`);
    document.getElementById('award-phone').value = '';
    document.getElementById('award-name').value = '';
    document.getElementById('award-note').value = '';
    loadBots();
    loadStats();
    loadAwardOptions();
  } catch (err) {
    if (out) out.innerHTML = `<div style="color:var(--danger);">${err.message}</div>`;
    showToast('error', 'Award failed', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '🎁 Give bot for free';
  }
}
