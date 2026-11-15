const API_URL = '/api';
const token = localStorage.getItem('maddix_token');
let user = null;
let socket = null;
let currentBotType = null;
let currentBotCost = 0;
let currentBotDuration = 30;
let pairingInterval = null;
let pairingTimer = null;
let currentPairingInstance = null;
let allPackages = [];
let allPayments = [];
let paymentPollTimer = null;
let currentPaymentRef = null;
let dayBalance = 0;
let currentBotTypeForDays = null;

const ugx = (n) => 'UGX ' + Number(n || 0).toLocaleString('en-UG');
// Admins never pay — show them the truth instead of a price.
const amAdmin = () => Boolean(user && user.role === 'admin');
const fmtDays = (d) => {
  const n = Math.round(Number(d || 0) * 100) / 100;
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
};

if (!token) {
  window.location.href = '/';
}

document.addEventListener('DOMContentLoaded', () => {
  loadDashboard();
  setupSocket();
});

async function loadDashboard() {
  try {
    const res = await fetch(`${API_URL}/user/dashboard`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Failed to load dashboard');
    const data = await res.json();
    user = data.user;
    
    document.getElementById('user-name').textContent = user.username;
    document.getElementById('user-payments').textContent = data.stats.payments || 0;
    document.getElementById('spent-stat').textContent = Number(data.stats.totalSpent || 0).toLocaleString('en-UG');
    document.getElementById('total-bots').textContent = data.stats.totalBots;
    document.getElementById('active-bots').textContent = data.stats.activeBots;
    dayBalance = Number(data.stats.dayBalance || 0);
    const bankEl = document.getElementById('day-balance');
    if (bankEl) bankEl.textContent = fmtDays(dayBalance);
    document.getElementById('referral-code').textContent = user.referralCode;

    renderDeployedBots(user.botInstances);
    await loadAvailableBots();
    await loadPackages();
    await loadPayments();
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

async function loadAvailableBots() {
  try {
    const res = await fetch(`${API_URL}/bot/available`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await res.json();
    const container = document.getElementById('available-bots');
    
    if (!data.bots || data.bots.length === 0) {
      container.innerHTML = '<div class="empty-state">No bots are currently available for renting</div>';
      return;
    }

    container.innerHTML = data.bots.map(bot => `
      <div class="bot-card" style="display: flex; flex-direction: column; justify-content: space-between;">
        <div>
          <h3>${bot.icon} ${bot.displayName}</h3>
          <p style="color: var(--text-muted); font-size: 14px; margin-bottom: 12px;">${bot.description}</p>
          <div style="font-size: 13px; color: var(--primary); margin-bottom: 12px; font-weight: 600;">
            📅 Default Plan: ${bot.durationDays || 30} Days
          </div>
          <div class="features">
            ${bot.features.slice(0, 4).map(f => `
              <div class="feature-item">
                <span>✓</span>
                <span>${f}</span>
              </div>
            `).join('')}
          </div>
        </div>
        <div class="cost" style="border-top: 1px solid var(--border); padding-top: 12px; margin-top: 12px;">
          <span>${amAdmin()
            ? '<strong style="color: var(--success);">FREE</strong> — admin account'
            : `<strong>${ugx(bot.cost)}</strong> / ${bot.durationDays || 30} days`}</span>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn btn-primary btn-sm" onclick="openDeployModal('${bot.botId}', ${bot.cost}, ${bot.durationDays || 30})">Deploy</button>
            ${dayBalance >= 0.5 ? `<button class="btn btn-secondary btn-sm" onclick="openDaysModal('${bot.botId}')">Use my ${fmtDays(dayBalance)} days</button>` : ''}
          </div>
        </div>
      </div>
    `).join('');
  } catch (err) {
    console.error('Load bots error:', err);
  }
}

async function loadPackages() {
  try {
    const res = await fetch(`${API_URL}/bot/packages`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await res.json();
    allPackages = data.packages || [];
    
    const container = document.getElementById('packages-cards-container');
    const section = document.getElementById('packages-section');
    
    if (allPackages.length === 0) {
      section.style.display = 'none';
      return;
    }
    
    section.style.display = 'block';
    container.innerHTML = allPackages.map(pkg => `
      <div class="bot-card" style="display: flex; flex-direction: column; justify-content: space-between; border-color: var(--warning);">
        <div>
          <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 8px;">
            <h3 style="font-size: 16px; color: var(--warning); margin-bottom: 0;">🌟 ${pkg.name}</h3>
            <span class="status-badge status-pending" style="font-size: 10px; padding: 2px 8px;">Special</span>
          </div>
          <p style="color: var(--text-muted); font-size: 13px; margin-bottom: 12px;">
            Rent plan for <strong>${pkg.botType === 'bot-one' ? 'Maddix Bot One' : 'Maddix Bot Two'}</strong>.
          </p>
          <div style="font-size: 14px; margin-bottom: 4px;">⏱️ Duration: <strong>${pkg.durationDays} Days</strong></div>
          <div style="font-size: 14px; margin-bottom: 4px;">💰 Total cost: <strong>${ugx(pkg.price)}</strong></div>
        </div>
        <button class="btn btn-primary btn-sm" onclick="openDeployWithPackage('${pkg.botType}', '${pkg._id}', ${pkg.price})" style="margin-top: 16px; background: var(--warning); color: #000;">Deploy Package</button>
      </div>
    `).join('');
  } catch (err) {
    console.error('Load packages error:', err);
  }
}

function renderDeployedBots(bots) {
  const container = document.getElementById('deployed-bots');
  if (!bots || bots.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="icon">🤖</div>
        <h3>No bots deployed yet</h3>
        <p>Deploy a bot above to get started!</p>
      </div>
    `;
    return;
  }
  
  container.innerHTML = `<div class="bot-list">${bots.map(bot => {
    const expiresDate = bot.expiresAt ? new Date(bot.expiresAt).toLocaleDateString() : 'N/A';
    return `
      <div class="bot-item" style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px;">
        <div>
          <strong>${bot.name}</strong>
          ${bot.comped ? '<span class="status-badge" style="font-size:10px;background:rgba(168,85,247,.18);color:#c9b4ff;border:1px solid #6d4bb0;">FREE</span>' : ''}
          <div style="color: var(--text-muted); font-size: 13px; margin-top: 4px;">
            ID: ${bot.instanceId} | ${bot.botType === 'bot-one' ? '🤖 Maddix Bot One' : '⚔️ Maddix Bot Two'} | Phone: ${bot.phoneNumber || 'Not connected'}
          </div>
          <div style="color: var(--text-muted); font-size: 12px; margin-top: 2px;">
            Plan duration: <strong>${bot.lifetime ? 'Lifetime' : `${fmtDays(bot.durationDays)} Days`}</strong> | Expires: <span style="color: var(--warning);">${bot.lifetime ? 'Never' : expiresDate}</span>${bot.lifetime ? '' : ` · <span style="color: var(--success);">${fmtDays(bot.daysLeft)} days left</span>`}
          </div>
        </div>
        <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
          <span class="status-badge status-${bot.status}">${bot.status}</span>
          ${bot.status === 'pending' || bot.status === 'connecting' || bot.status === 'waiting_for_pairing' ? `
            <button class="btn btn-secondary btn-sm" onclick="showPairingModal('${bot.instanceId}')">Pairing Code</button>
          ` : ''}
          <button class="btn btn-secondary btn-sm" onclick="viewLogs('${bot.instanceId}')">Logs</button>
          <button class="btn btn-secondary btn-sm" onclick="restartBot('${bot.instanceId}')">Restart</button>
          <button class="btn btn-secondary btn-sm" onclick="stopBot('${bot.instanceId}')">Stop</button>
          <button class="btn btn-danger btn-sm" onclick="deleteBot('${bot.instanceId}')" style="background:#e74c3c;color:white;border:none;">Delete</button>
        </div>
      </div>
    `;
  }).join('')}</div>`;
}

function openDeployModal(botType, cost, durationDays) {
  currentBotType = botType;
  currentBotCost = cost;
  currentBotDuration = durationDays;
  
  document.getElementById('deploy-form').reset();
  
  // Populate packages dropdown in the modal
  const select = document.getElementById('deploy-package');
  select.innerHTML = `<option value="default" selected>Standard Plan (${durationDays} Days) - ${ugx(cost)}</option>`;
  
  const botPkgs = allPackages.filter(p => p.botType === botType);
  botPkgs.forEach(pkg => {
    select.innerHTML += `<option value="${pkg._id}">${pkg.name} (${pkg.durationDays} Days) - ${ugx(pkg.price)}</option>`;
  });
  
  document.getElementById('deploy-total').textContent = amAdmin() ? 'FREE (admin account)' : ugx(cost);
  document.getElementById('deploy-modal').classList.add('active');
}

function openDeployWithPackage(botType, packageId, price) {
  currentBotType = botType;
  currentBotCost = price;
  
  document.getElementById('deploy-form').reset();
  
  // Find bot duration from our default list or keep fallback
  const select = document.getElementById('deploy-package');
  select.innerHTML = '';
  
  const botPkgs = allPackages.filter(p => p.botType === botType);
  botPkgs.forEach(pkg => {
    const isSelected = pkg._id === packageId ? 'selected' : '';
    select.innerHTML += `<option value="${pkg._id}" ${isSelected}>${pkg.name} (${pkg.durationDays} Days) - ${ugx(pkg.price)}</option>`;
  });
  
  // Add standard plan option too as fallback
  select.innerHTML += `<option value="default">Standard Plan (30 Days)</option>`;
  
  document.getElementById('deploy-total').textContent = amAdmin() ? 'FREE (admin account)' : ugx(price);
  document.getElementById('deploy-modal').classList.add('active');
}

function updateSelectedPackageCost() {
  const val = document.getElementById('deploy-package').value;
  if (val === 'default') {
    currentBotCost = currentBotCost || 0;
  } else {
    const pkg = allPackages.find(p => p._id === val);
    if (pkg) currentBotCost = pkg.price;
  }
  const el = document.getElementById('deploy-total');
  if (el) el.textContent = amAdmin() ? 'FREE (admin account)' : ugx(currentBotCost);
}

function closeModal(id) {
  document.getElementById(id).classList.remove('active');
  if (id === 'pairing-modal') {
    if (pairingInterval) clearInterval(pairingInterval);
    if (pairingTimer) clearInterval(pairingTimer);
  }
}

// Hiring = mobile money payment. The bot is created by the backend only after
// LivePay confirms the charge, then this page picks the instance up by polling.
async function submitDeploy(e) {
  e.preventDefault();
  const name = document.getElementById('deploy-name').value.trim();
  const phone = document.getElementById('deploy-phone').value.trim().replace(/[\s\-]/g, '').replace(/^\+/, '');
  const payerInput = document.getElementById('deploy-payer');
  const payerPhone = (payerInput && payerInput.value.trim()) || phone;
  const packageId = document.getElementById('deploy-package').value;

  try {
    const res = await fetch(`${API_URL}/payments/initiate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({
        botType: currentBotType,
        instanceName: name,
        phoneNumber: phone,
        payerPhone,
        packageId,
        days: (() => {
          const el = document.getElementById('deploy-days');
          const v = el && el.value ? Number(el.value) : NaN;
          return Number.isFinite(v) && v > 0 ? v : undefined;
        })()
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not start the payment');

    // Admins never pay — the backend deploys straight away and tells us so.
    if (data.free && data.instance) {
      closeModal('deploy-modal');
      showToast('success', 'Free bot (admin)', `${data.instance.name} is starting — no payment needed.`);
      loadDashboard();
      setTimeout(() => showPairingModal(data.instance.instanceId), 1200);
      return;
    }

    closeModal('deploy-modal');
    openPaymentModal(data.payment);
    startPaymentPolling(data.payment.reference);
  } catch (err) {
    showToast('error', 'Payment Failed', err.message);
  }
}

function openPaymentModal(payment) {
  currentPaymentRef = payment.reference;
  document.getElementById('pay-title').textContent = 'Approve the payment';
  document.getElementById('pay-subtitle').textContent = 'A mobile money prompt has been sent to your phone.';
  document.getElementById('pay-amount').textContent = ugx(payment.amount);
  document.getElementById('pay-phone').textContent = payment.payerMsisdn || payment.phoneNumber;
  document.getElementById('pay-ref').textContent = payment.reference;
  const status = document.getElementById('pay-status');
  status.style.background = 'rgba(234,179,8,.12)';
  status.textContent = '⏳ Waiting for you to enter your PIN on your phone…';
  document.getElementById('payment-modal').classList.add('active');
}

async function pollPayment(reference) {
  const res = await fetch(`${API_URL}/payments/${reference}`, {
    headers: { 'Authorization': `Bearer ${token}` }
  });
  if (!res.ok) return null;
  return res.json();
}

function startPaymentPolling(reference) {
  if (paymentPollTimer) clearInterval(paymentPollTimer);
  currentPaymentRef = reference;

  paymentPollTimer = setInterval(async () => {
    try {
      const data = await pollPayment(reference);
      if (!data) return;
      const p = data.payment;
      const statusEl = document.getElementById('pay-status');

      if (p.status === 'success') {
        clearInterval(paymentPollTimer);
        paymentPollTimer = null;
        statusEl.style.background = 'rgba(34,197,94,.18)';
        statusEl.textContent = '✅ Payment received — starting your bot…';
        document.getElementById('pay-title').textContent = 'Payment confirmed';
        loadDashboard();
        setTimeout(() => {
          closeModal('payment-modal');
          const id = data.instance?.instanceId;
          if (id) showPairingModal(id);
        }, 1500);
      } else if (p.status === 'failed' || p.status === 'expired' || p.status === 'cancelled') {
        clearInterval(paymentPollTimer);
        paymentPollTimer = null;
        statusEl.style.background = 'rgba(239,68,68,.16)';
        statusEl.textContent = '❌ ' + (p.message || 'Payment was not completed. You were not charged.');
        document.getElementById('pay-title').textContent = 'Payment not completed';
      }
    } catch (err) {
      console.error('Payment poll error:', err);
    }
  }, 4000);
}

async function refreshPaymentNow() {
  if (!currentPaymentRef) return;
  const btn = document.getElementById('pay-retry-btn');
  btn.disabled = true;
  btn.textContent = 'Checking…';
  try {
    const data = await pollPayment(currentPaymentRef);
    const statusEl = document.getElementById('pay-status');
    if (data?.payment?.status === 'success') {
      statusEl.style.background = 'rgba(34,197,94,.18)';
      statusEl.textContent = '✅ Payment received — starting your bot…';
      startPaymentPolling(currentPaymentRef);
    } else if (data?.payment) {
      statusEl.textContent = '⏳ Still waiting for confirmation on ' + (data.payment.payerMsisdn || 'your phone') + '…';
    }
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
  btn.disabled = false;
  btn.textContent = 'Check status';
}

function cancelPaymentWait() {
  if (paymentPollTimer) clearInterval(paymentPollTimer);
  paymentPollTimer = null;
  closeModal('payment-modal');
  loadDashboard();
}

async function loadPayments() {
  try {
    const res = await fetch(`${API_URL}/payments`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) return;
    const data = await res.json();
    allPayments = data.payments || [];
    const section = document.getElementById('payments-section');
    const container = document.getElementById('payments-list');
    if (!allPayments.length) { section.style.display = 'none'; return; }
    section.style.display = 'block';

    const colour = { success: 'var(--success)', failed: 'var(--danger)', pending: 'var(--warning)', expired: 'var(--text-muted)', cancelled: 'var(--text-muted)' };
    container.innerHTML = `<div class="bot-list">${allPayments.map(p => `
      <div class="bot-item" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
        <div>
          <strong>${ugx(p.amount)}</strong> — ${p.planName}
          <div style="color: var(--text-muted); font-size: 12px; margin-top: 4px;">
            ${new Date(p.createdAt).toLocaleString()} · ${p.payerMsisdn} · ref <code>${p.reference}</code>
          </div>
        </div>
        <span style="color:${colour[p.status] || 'inherit'};font-weight:600;text-transform:capitalize;">${p.status}</span>
      </div>`).join('')}</div>`;
  } catch (err) {
    console.error('Load payments error:', err);
  }
}

async function showPairingModal(instanceId) {
  currentPairingInstance = instanceId;
  document.getElementById('pairing-code').textContent = '⏳';
  document.getElementById('pairing-timer').textContent = 'Code expires in 60 seconds';
  document.getElementById('pairing-modal').classList.add('active');
  document.getElementById('regenerate-btn').disabled = false;
  document.getElementById('regenerate-btn').textContent = 'Get New Code';
  
  try {
    const res = await fetch(`${API_URL}/bot/instance/${instanceId}`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await res.json();
    if (data.bot?.phoneNumber) {
      document.getElementById('pairing-phone').textContent = '+' + data.bot.phoneNumber;
    }
    if (data.bot?.pairingCode) {
      document.getElementById('pairing-code').textContent = data.bot.pairingCode;
      startPairingTimer(60);
    }
  } catch (err) {
    console.error('Check pairing code error:', err);
  }
  
  if (pairingInterval) clearInterval(pairingInterval);
  pairingInterval = setInterval(async () => {
    try {
      const res = await fetch(`${API_URL}/bot/instance/${instanceId}`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      const data = await res.json();
      if (data.bot?.status === 'connected') {
        closeModal('pairing-modal');
        showToast('success', 'Connected!', 'WhatsApp is now connected.');
        loadDashboard();
      }
      if (data.bot?.pairingCode && document.getElementById('pairing-code').textContent !== data.bot.pairingCode) {
        document.getElementById('pairing-code').textContent = data.bot.pairingCode;
        startPairingTimer(60);
      }
    } catch (err) {
      console.error('Pairing check error:', err);
    }
  }, 3000);
}

function startPairingTimer(seconds) {
  if (pairingTimer) clearInterval(pairingTimer);
  let remaining = seconds;
  const timerEl = document.getElementById('pairing-timer');
  const update = () => {
    remaining--;
    if (remaining <= 0) {
      timerEl.textContent = 'Code expired. Click Get New Code.';
      clearInterval(pairingTimer);
    } else {
      timerEl.textContent = `Code expires in ${remaining} seconds`;
    }
  };
  update();
  pairingTimer = setInterval(update, 1000);
}

async function regenerateCode() {
  if (!currentPairingInstance) return;
  const btn = document.getElementById('regenerate-btn');
  btn.disabled = true;
  btn.textContent = 'Requesting...';
  
  try {
    const res = await fetch(`${API_URL}/bot/restart/${currentPairingInstance}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Failed to restart bot');
    
    document.getElementById('pairing-code').textContent = '⏳';
    document.getElementById('pairing-timer').textContent = 'Requesting new code from WhatsApp...';
    showToast('info', 'New Code', 'Requesting fresh pairing code from WhatsApp...');
    
    setTimeout(() => {
      btn.disabled = false;
      btn.textContent = 'Get New Code';
    }, 5000);
  } catch (err) {
    showToast('error', 'Error', err.message);
    btn.disabled = false;
    btn.textContent = 'Get New Code';
  }
}

async function restartBot(instanceId) {
  try {
    const res = await fetch(`${API_URL}/bot/restart/${instanceId}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Restart failed');
    showToast('success', 'Restarting', 'Bot restart initiated');
    loadDashboard();
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

async function stopBot(instanceId) {
  if (!confirm('Stop this bot?')) return;
  try {
    const res = await fetch(`${API_URL}/bot/stop/${instanceId}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Stop failed');
    showToast('info', 'Stopped', 'Bot stopped');
    loadDashboard();
  } catch (err) {
    showToast('error', 'Error', err.message);
  }
}

async function deleteBot(instanceId) {
  if (!confirm('⚠️ DELETE this bot?\n\nThis will:\n- Kill the process\n- Delete its WhatsApp session\n- Remove it from your account\n\nGood news: the days it has left go BACK to your bank, so you can deploy another bot with them.\n\nContinue?')) return;
  try {
    const res = await fetch(`${API_URL}/bot/${instanceId}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Delete failed');
    showToast(
      'success',
      'Deleted',
      data.daysRefunded > 0
        ? `${fmtDays(data.daysRefunded)} days went back to your bank (${fmtDays(data.dayBalance)} available)`
        : 'Bot permanently deleted'
    );
    loadDashboard();
  } catch (err) {
    showToast('error', 'Delete Failed', err.message);
  }
}

async function viewLogs(instanceId) {
  try {
    const res = await fetch(`${API_URL}/bot/logs/${instanceId}`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await res.json();
    
    const modal = document.createElement('div');
    modal.className = 'modal-overlay active';
    modal.innerHTML = `
      <div class="modal" style="max-width: 600px; width: 90%;">
        <h2>Bot Logs</h2>
        <div class="logs-container">
          ${data.logs.map(log => `
            <div class="log-entry">
              <span class="timestamp">${new Date(log.timestamp).toLocaleTimeString()}</span>
              <span class="log-${log.level}">${log.message}</span>
            </div>
          `).join('') || '<p style="color: var(--text-muted);">No logs yet</p>'}
        </div>
        <div class="modal-actions">
          <button class="btn btn-secondary" onclick="this.closest('.modal-overlay').remove()">Close</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
  } catch (err) {
    showToast('error', 'Error', 'Failed to load logs');
  }
}

function setupSocket() {
  socket = io({ auth: { token } });
  
  socket.on('bot:pairing-code', (data) => {
    document.getElementById('pairing-code').textContent = data.code;
    startPairingTimer(60);
  });
  
  socket.on('bot:status', (data) => {
    if (data.status === 'connected') {
      closeModal('pairing-modal');
      showToast('success', 'Connected!', data.message);
    }
    loadDashboard();
  });
  
  socket.on('payment:success', (data) => {
    const statusEl = document.getElementById('pay-status');
    if (statusEl && currentPaymentRef === data.reference) {
      statusEl.style.background = 'rgba(34,197,94,.18)';
      statusEl.textContent = '✅ Payment received — starting your bot…';
    }
    loadDashboard();
    if (data.instanceId) {
      setTimeout(() => {
        closeModal('payment-modal');
        showPairingModal(data.instanceId);
      }, 1500);
    }
  });

  socket.on('bot:deleted', (data) => {
    showToast('info', 'Deleted', `Bot ${data.instanceId} removed`);
    loadDashboard();
  });

  // An admin gave this account a free bot — show it without a reload.
  socket.on('bot:awarded', (data) => {
    showToast(
      'success',
      '🎁 You got a free bot',
      `${data.name} (${data.instanceId}) is starting${data.lifetime ? ' — lifetime, no expiry' : ''}.`
    );
    loadDashboard();
    if (data.instanceId) {
      setTimeout(() => showPairingModal(data.instanceId), 1200);
    }
  });
}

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

// ==================== DEPLOY USING PAID DAYS (DAY BANK) ====================
// Paying once buys DAYS, not a bot. This flow lets one payment become several
// bots (2 x 15, 4 x 7.5, ...) and re-uses the time of a deleted bot.
function openDaysModal(botType) {
  currentBotTypeForDays = botType;
  const balEl = document.getElementById('days-modal-balance');
  if (balEl) balEl.textContent = fmtDays(dayBalance);
  const amt = document.getElementById('days-amount');
  if (amt) {
    amt.max = String(dayBalance || 0);
    amt.value = fmtDays(dayBalance);
  }
  document.getElementById('days-form').reset();
  if (amt) amt.value = fmtDays(dayBalance);
  document.getElementById('days-modal').classList.add('active');
}

async function submitDaysDeploy(e) {
  e.preventDefault();
  const name = document.getElementById('days-name').value.trim();
  const phone = document.getElementById('days-phone').value.trim().replace(/[\s\-]/g, '').replace(/^\+/, '');
  const days = Number(document.getElementById('days-amount').value);

  try {
    const res = await fetch(`${API_URL}/bot/from-days`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({
        botType: currentBotTypeForDays,
        instanceName: name,
        phoneNumber: phone,
        days
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Deploy failed');

    closeModal('days-modal');
    showToast(
      'success',
      'Deployed',
      `${data.instance.name} is starting with ${fmtDays(data.daysUsed)} days — ${fmtDays(data.daysLeft)} days left in your bank`
    );
    loadDashboard();
    setTimeout(() => showPairingModal(data.instance.instanceId), 1200);
  } catch (err) {
    showToast('error', 'Deploy failed', err.message);
  }
}
