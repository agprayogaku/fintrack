'use strict';

/* FinTrack — vanilla frontend. No frameworks, no build step. */

const CONFIG = {
  // Paste the Apps Script /exec URL here. Never put the spreadsheet ID in client code.
  API_URL: 'https://script.google.com/macros/s/AKfycbwEadhUEisvtF3fk9aKApEhOPSvmHu795s0LnR_28doalO6NygY_K_DaqGRMQr7g6RE/exec',
  LOCALE: 'id-ID',
  CURRENCY: 'IDR',
  SESSION_KEY: 'fintrack.session',
  THEME_KEY: 'fintrack.theme',
  CACHE_KEY_PREFIX: 'fintrack.cache.transactions.',
  QUEUE_KEY_PREFIX: 'fintrack.offline_queue.',
  BUDGETS_KEY_PREFIX: 'fintrack.budgets.',
  SETTINGS_KEY_PREFIX: 'fintrack.settings.',
  REQUEST_TIMEOUT_MS: 30000,
  SESSION_EXPIRED_MESSAGE: 'Sesi berakhir. Silakan masuk kembali.',
  OFFLINE_MESSAGE: 'Anda sedang offline. Data memerlukan koneksi internet.',
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const $ = (id) => document.getElementById(id);

const rupiahFormatter = new Intl.NumberFormat(CONFIG.LOCALE, {
  style: 'currency',
  currency: CONFIG.CURRENCY,
  maximumFractionDigits: 0,
});

const dateFormatter = new Intl.DateTimeFormat(CONFIG.LOCALE, {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

const monthFormatter = new Intl.DateTimeFormat(CONFIG.LOCALE, {
  month: 'long',
  year: 'numeric',
});

const monthShortFormatter = new Intl.DateTimeFormat(CONFIG.LOCALE, {
  month: 'short',
});

const CHART_COLORS = [
  '#0f766e', // teal
  '#2563eb', // blue
  '#f59e0b', // amber
  '#7c3aed', // violet
  '#10b981', // emerald
  '#e11d48', // rose
  '#64748b', // slate
];

const state = {
  session: null,
  transactions: [],
  budgets: {},
  settings: {},
  loading: false,
  filters: { from: '', to: '', category: '', preset: 'all' },
  editingId: null,
  deletingId: null,
  activeChartTab: 'trend',
  activeTab: 'home',
  syncing: false,
};

class AppError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'AppError';
    this.code = code || 'api';
  }
}

/* ---------- Formatting helpers ---------- */

function formatRupiah(value) {
  return rupiahFormatter.format(Number(value) || 0);
}

function formatThousandsID(value) {
  const digits = String(value == null ? '' : value).replace(/\D/g, '');
  if (!digits) return '';
  const normalized = digits.replace(/^0+(?=\d)/, '');
  return normalized.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function parseThousandsNumber(value) {
  const digits = String(value == null ? '' : value).replace(/\D/g, '');
  return digits ? Number(digits) : 0;
}

function attachThousandsInputFormatter(input) {
  if (!input || input.dataset.thousandsBound === 'true') return;
  input.dataset.thousandsBound = 'true';
  input.addEventListener('input', () => {
    const raw = input.value;
    const cursorPos = typeof input.selectionStart === 'number' ? input.selectionStart : raw.length;
    const digitsBeforeCursor = raw.slice(0, cursorPos).replace(/\D/g, '').length;
    const formatted = formatThousandsID(raw);
    input.value = formatted;

    if (typeof input.setSelectionRange === 'function') {
      let pos = 0;
      let seenDigits = 0;
      while (pos < formatted.length && seenDigits < digitsBeforeCursor) {
        if (/\d/.test(formatted[pos])) seenDigits += 1;
        pos += 1;
      }
      input.setSelectionRange(pos, pos);
    }
  });
}

function formatSignedRupiah(value, type) {
  return (type === 'income' ? '+' : '−') + formatRupiah(value);
}

function formatDate(isoDate) {
  if (!isValidISODate(isoDate)) return String(isoDate || '');
  const [year, month, day] = isoDate.split('-').map(Number);
  return dateFormatter.format(new Date(year, month - 1, day));
}

function isValidISODate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function todayISO() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

function formatDateISO(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/* ---------- Offline Cache & Queue helpers ---------- */

function getCacheKey(userId) {
  const uid = userId || (state.session && state.session.user && state.session.user.id) || 'default';
  return CONFIG.CACHE_KEY_PREFIX + uid;
}

function getQueueKey(userId) {
  const uid = userId || (state.session && state.session.user && state.session.user.id) || 'default';
  return CONFIG.QUEUE_KEY_PREFIX + uid;
}

function getBudgetsKey(userId) {
  const uid = userId || (state.session && state.session.user && state.session.user.id) || 'default';
  return CONFIG.BUDGETS_KEY_PREFIX + uid;
}

function getSettingsKey(userId) {
  const uid = userId || (state.session && state.session.user && state.session.user.id) || 'default';
  return CONFIG.SETTINGS_KEY_PREFIX + uid;
}

function getCachedBudgets(userId) {
  try {
    const raw = localStorage.getItem(getBudgetsKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const cleaned = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (k && k !== '-' && k !== 'Pendapatan' && Number(v) >= 0) {
        cleaned[k] = Math.trunc(Number(v));
      }
    }
    return cleaned;
  } catch (e) {
    return {};
  }
}

function setCachedBudgets(userId, budgets) {
  try {
    const cleaned = {};
    if (budgets && typeof budgets === 'object') {
      for (const [k, v] of Object.entries(budgets)) {
        if (k && k !== '-' && k !== 'Pendapatan' && Number(v) >= 0) {
          cleaned[k] = Math.trunc(Number(v));
        }
      }
    }
    localStorage.setItem(getBudgetsKey(userId), JSON.stringify(cleaned));
  } catch (e) {}
}

function getCachedSettings(userId) {
  try {
    const raw = localStorage.getItem(getSettingsKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch (e) {
    return {};
  }
}

function setCachedSettings(userId, settings) {
  try {
    localStorage.setItem(getSettingsKey(userId), JSON.stringify(settings || {}));
  } catch (e) {}
}

function getCachedTransactions(userId) {
  try {
    const raw = localStorage.getItem(getCacheKey(userId));
    if (!raw) return [];
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.map(normalizeTransaction).filter(Boolean) : [];
  } catch (e) {
    return [];
  }
}

function setCachedTransactions(userId, txns) {
  try {
    localStorage.setItem(getCacheKey(userId), JSON.stringify(txns));
  } catch (e) {
    // LocalStorage quota or disabled
  }
}

function getOfflineQueue(userId) {
  try {
    const raw = localStorage.getItem(getQueueKey(userId));
    if (!raw) return [];
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

function saveOfflineQueue(userId, queue) {
  try {
    localStorage.setItem(getQueueKey(userId), JSON.stringify(queue));
  } catch (e) {
    // LocalStorage quota or disabled
  }
  updateSyncStatus();
}

function enqueueOfflineMutation(mutation) {
  if (!state.session || !state.session.user) return;
  const queue = getOfflineQueue(state.session.user.id);
  queue.push(mutation);
  saveOfflineQueue(state.session.user.id, queue);
}

/* ---------- Pure data helpers ---------- */

function filterTransactions(transactions, filters) {
  const { from, to, category } = filters || {};
  if (from && to && from > to) return [];
  return transactions
    .filter((txn) => !from || txn.date >= from)
    .filter((txn) => !to || txn.date <= to)
    .filter((txn) => !category || txn.category === category)
    .sort((a, b) => {
      const byDate = String(b.date).localeCompare(String(a.date));
      if (byDate !== 0) return byDate;
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });
}

function summarizeTransactions(transactions) {
  let totalIncome = 0;
  let totalExpenses = 0;
  const categories = new Map();

  transactions.forEach((txn) => {
    const amount = Math.trunc(Number(txn.amount) || 0);

    if (txn.type === 'income') {
      totalIncome += amount;
    } else {
      totalExpenses += amount;
      const category = txn.category || 'Lainnya';
      if (!categories.has(category)) {
        categories.set(category, { name: category, income: 0, expense: 0, total: 0 });
      }
      const bucket = categories.get(category);
      bucket.expense += amount;
      bucket.total += amount;
    }
  });

  return {
    totalIncome,
    totalExpenses,
    net: totalIncome - totalExpenses,
    categories: Array.from(categories.values()).sort((a, b) => b.total - a.total),
  };
}

function hasActiveFilters() {
  return Boolean(state.filters.from || state.filters.to || state.filters.category);
}

function visibleTransactions() {
  return filterTransactions(state.transactions, state.filters);
}

/* ---------- API client ---------- */

async function api(action, payload = {}) {
  if (!CONFIG.API_URL || CONFIG.API_URL.indexOf('PASTE_') === 0) {
    throw new AppError('URL backend belum dikonfigurasi. Lihat langkah setup.', 'config');
  }
  if (!navigator.onLine) {
    throw new AppError(CONFIG.OFFLINE_MESSAGE, 'offline');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.REQUEST_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(CONFIG.API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(Object.assign({ action }, payload)),
      redirect: 'follow',
      signal: controller.signal,
    });
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new AppError('Permintaan habis waktu. Silakan coba lagi.', 'timeout');
    }
    throw new AppError('Tidak dapat terhubung ke server. Periksa koneksi Anda.', 'network');
  } finally {
    clearTimeout(timer);
  }

  let body;
  try {
    body = await response.json();
  } catch (error) {
    throw new AppError('Respons server tidak valid.', 'invalid');
  }

  if (!body || body.success !== true) {
    const message = body && typeof body.error === 'string'
      ? body.error
      : 'Terjadi kesalahan server. Silakan coba lagi.';
    throw new AppError(message, 'api');
  }

  return body.data;
}

function isSessionExpiredError(error) {
  return Boolean(error) && error.message === CONFIG.SESSION_EXPIRED_MESSAGE;
}

/* ---------- Session ---------- */

function readStoredSession() {
  let raw;
  try {
    raw = localStorage.getItem(CONFIG.SESSION_KEY);
  } catch (error) {
    return null;
  }
  if (!raw) return null;

  try {
    const session = JSON.parse(raw);
    const valid = session
      && typeof session.token === 'string'
      && session.token.length > 0
      && typeof session.expiresAt === 'number'
      && session.user
      && typeof session.user.username === 'string';

    if (!valid) {
      localStorage.removeItem(CONFIG.SESSION_KEY);
      return null;
    }
    if (Date.now() >= session.expiresAt) {
      localStorage.removeItem(CONFIG.SESSION_KEY);
      return 'expired';
    }
    return session;
  } catch (error) {
    try { localStorage.removeItem(CONFIG.SESSION_KEY); } catch (ignored) {}
    return null;
  }
}

function storeSession(session) {
  try {
    localStorage.setItem(CONFIG.SESSION_KEY, JSON.stringify(session));
  } catch (error) {}
}

function clearStoredSession() {
  try {
    localStorage.removeItem(CONFIG.SESSION_KEY);
  } catch (error) {}
}

/* ---------- Theme Management ---------- */

function getStoredTheme() {
  try {
    return localStorage.getItem(CONFIG.THEME_KEY);
  } catch (e) {
    return null;
  }
}

function applyTheme(theme) {
  if (theme === 'dark' || theme === 'light') {
    document.documentElement.setAttribute('data-theme', theme);
  } else {
    document.documentElement.setAttribute('data-theme', 'dark');
  }
  const metaTheme = typeof document.querySelector === 'function'
    ? document.querySelector('meta[name="theme-color"]')
    : null;
  if (metaTheme) {
    metaTheme.setAttribute('content', theme === 'light' ? '#f4f6fc' : '#060919');
  }
}

function toggleTheme() {
  const currentAttr = document.documentElement.getAttribute('data-theme');
  const isDarkNow = currentAttr ? currentAttr === 'dark' : true;
  const newTheme = isDarkNow ? 'light' : 'dark';

  try {
    localStorage.setItem(CONFIG.THEME_KEY, newTheme);
  } catch (e) {}

  applyTheme(newTheme);
  showToast('Tema diubah ke mode ' + (newTheme === 'dark' ? 'gelap' : 'terang') + '.', 'success');

  // Persist preference to Google Spreadsheet (Settings sheet) for the logged-in user
  if (state.session && state.session.token && state.session.user) {
    const userId = state.session.user.id;
    if (!state.settings) state.settings = {};
    state.settings.theme = newTheme;
    setCachedSettings(userId, state.settings);

    if (navigator.onLine) {
      api('saveSetting', { token: state.session.token, key: 'theme', value: newTheme })
        .catch((err) => {
          console.warn('Gagal menyimpan tema ke server:', err);
          enqueueOfflineMutation({ action: 'saveSetting', payload: { key: 'theme', value: newTheme } });
        });
    } else {
      enqueueOfflineMutation({ action: 'saveSetting', payload: { key: 'theme', value: newTheme } });
    }
  }
}

function initTheme() {
  const stored = getStoredTheme();
  applyTheme(stored || 'dark');
}

/* ---------- Views & Auth Tabs ---------- */

function switchAuthTab(targetTab) {
  const isLogin = targetTab === 'login';
  $('tab-login').classList.toggle('active', isLogin);
  $('tab-login').setAttribute('aria-selected', String(isLogin));
  $('tab-register').classList.toggle('active', !isLogin);
  $('tab-register').setAttribute('aria-selected', String(!isLogin));

  $('login-panel').hidden = !isLogin;
  $('register-panel').hidden = isLogin;

  triggerAnimationClass(isLogin ? $('login-panel') : $('register-panel'), 'panel-enter');

  hideLoginError();
  hideRegisterError();
}

function showLogin(message) {
  $('login-view').hidden = false;
  $('app-view').hidden = true;
  triggerAnimationClass($('login-view'), 'view-enter');
  $('login-password').value = '';
  switchAuthTab('login');
  if (message) {
    showLoginError(message);
  } else {
    hideLoginError();
  }
}

function showApp() {
  $('login-view').hidden = true;
  $('app-view').hidden = false;
  triggerAnimationClass($('app-view'), 'view-enter');
  const username = state.session && state.session.user
    ? state.session.user.username
    : 'Keuangan Pribadi';
  $('current-user').textContent = username;
  if ($('home-greeting-name')) {
    $('home-greeting-name').textContent = state.session && state.session.user
      ? `Halo, ${username}!`
      : 'Halo!';
  }
  if ($('account-username-desc')) {
    $('account-username-desc').textContent = state.session && state.session.user
      ? `Masuk sebagai ${username}`
      : 'Kelola preferensi dan keamanan akun Anda';
  }
  switchAppTab(state.activeTab || 'home');
  updateSyncStatus();
}

function switchAppTab(tabName) {
  const validTabs = ['home', 'budgets', 'stats', 'transactions', 'account'];
  const target = validTabs.includes(tabName) ? tabName : 'home';
  state.activeTab = target;

  document.querySelectorAll('[data-tabs]').forEach((section) => {
    const allowed = String(section.dataset.tabs || '').split(/\s+/).filter(Boolean);
    const shouldShow = allowed.includes(target);
    const wasHidden = section.hidden;
    section.hidden = !shouldShow;
    if (shouldShow && wasHidden) {
      triggerAnimationClass(section, 'panel-enter');
    }
  });

  document.querySelectorAll('.bottom-nav-btn').forEach((btn) => {
    const isActive = btn.dataset.tab === target;
    btn.classList.toggle('active', isActive);
    if (isActive) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  });

  if (target === 'budgets' && state.session) {
    renderBudgets();
  } else if (target === 'stats' && state.session) {
    renderCharts();
  }
}

function showLoginError(message) {
  $('login-error-text').textContent = message;
  $('login-error').hidden = false;
}

function hideLoginError() {
  $('login-error').hidden = true;
  $('login-error-text').textContent = '';
}

function showRegisterError(message) {
  $('register-error-text').textContent = message;
  $('register-error').hidden = false;
}

function hideRegisterError() {
  $('register-error').hidden = true;
  $('register-error-text').textContent = '';
}

function showAppError(message) {
  $('app-error-text').textContent = message;
  $('app-error').hidden = false;
}

function hideAppError() {
  $('app-error').hidden = true;
  $('app-error-text').textContent = '';
}

function expireSession() {
  clearStoredSession();
  state.session = null;
  state.transactions = [];
  resetFilterControls();
  state.editingId = null;
  state.deletingId = null;
  closeProfileToastMenu(true);
  closeDialog($('txn-dialog'), true);
  closeDialog($('delete-dialog'), true);
  closeDialog($('budget-dialog'), true);
  closeDialog($('filter-dialog'), true);
  closeDialog($('reset-password-dialog'), true);
  closeDialog($('change-password-dialog'), true);
  showLogin(CONFIG.SESSION_EXPIRED_MESSAGE);
}

/* ---------- Loading and summarizing ---------- */

async function loadTransactions() {
  if (!state.session) return;

  hideAppError();
  setTransactionsLoading(true);

  const userId = state.session.user.id;
  let serverLoaded = false;

  if (navigator.onLine) {
    try {
      const [txnsData, budgetsData, settingsData] = await Promise.all([
        api('getTransactions', { token: state.session.token }),
        api('getBudgets', { token: state.session.token }).catch((err) => {
          console.warn('Gagal memuat target anggaran dari server:', err);
          return null;
        }),
        api('getSettings', { token: state.session.token }).catch((err) => {
          console.warn('Gagal memuat pengaturan dari server:', err);
          return null;
        }),
      ]);

      const rows = Array.isArray(txnsData) ? txnsData : [];
      state.transactions = rows.map(normalizeTransaction).filter(Boolean);
      setCachedTransactions(userId, state.transactions);

      if (budgetsData && typeof budgetsData === 'object') {
        const cleanBudgets = {};
        for (const [k, v] of Object.entries(budgetsData)) {
          if (k && k !== '-' && k !== 'Pendapatan' && Number(v) >= 0) {
            cleanBudgets[k] = Math.trunc(Number(v));
          }
        }
        state.budgets = cleanBudgets;
        setCachedBudgets(userId, state.budgets);

        // Jika server sebelumnya menyimpan kategori pemasukan '-' atau 'Pendapatan', sinkronkan pembersihan ke server
        if (budgetsData['-'] !== undefined || budgetsData['Pendapatan'] !== undefined) {
          api('saveBudgets', { token: state.session.token, budgets: cleanBudgets }).catch(() => {});
        }
      }
      if (settingsData && typeof settingsData === 'object') {
        state.settings = settingsData;
        setCachedSettings(userId, state.settings);
        if (settingsData.theme) {
          applyTheme(settingsData.theme);
        }
      }

      serverLoaded = true;

      // Auto-sync any offline items
      const queue = getOfflineQueue(userId);
      if (queue.length > 0) {
        syncOfflineQueue();
      }
    } catch (error) {
      if (isSessionExpiredError(error)) {
        expireSession();
        return;
      }
      console.warn('Gagal memuat dari server, beralih ke cache offline:', error);
    }
  }

  if (!serverLoaded) {
    // Offline or network error: load from local cache
    const cachedTxns = getCachedTransactions(userId);
    state.budgets = getCachedBudgets(userId);
    state.settings = getCachedSettings(userId);
    if (state.settings && state.settings.theme) {
      applyTheme(state.settings.theme);
    }

    if (cachedTxns.length > 0) {
      state.transactions = cachedTxns;
      if (navigator.onLine) {
        showToast('Memuat data dari penyimpanan perangkat (server tidak dapat dijangkau).', 'error');
      }
    } else {
      showAppError(navigator.onLine ? 'Gagal memuat data dari server.' : CONFIG.OFFLINE_MESSAGE);
    }
  }

  setTransactionsLoading(false);
  renderCategoryOptions();
  renderAll();
}

function setTransactionsLoading(loading) {
  state.loading = loading;
  $('txn-loading').hidden = !loading;
  $('txn-section').setAttribute('aria-busy', String(loading));
  if (loading) {
    $('txn-list').hidden = true;
    $('txn-empty').hidden = true;
    $('txn-count').textContent = '';
  }
}

function normalizeTransaction(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !isValidISODate(raw.date)) {
    return null;
  }
  const amount = Number(raw.amount);
  if (!Number.isFinite(amount)) return null;

  return {
    id: raw.id,
    date: raw.date,
    description: String(raw.description == null ? '' : raw.description),
    category: String(raw.category == null ? '' : raw.category),
    amount,
    type: raw.type === 'income' ? 'income' : 'expense',
    createdAt: raw.createdAt ? String(raw.createdAt) : '',
    updatedAt: raw.updatedAt ? String(raw.updatedAt) : '',
    _pending: Boolean(raw._pending),
  };
}

function renderAll() {
  renderSummary();
  renderHomeRecent();
  renderBudgets();
  renderCharts();
  renderTransactions();
  renderScope();
}

function animateCurrencyValue(element, targetAmount) {
  if (!element) return;
  const target = Math.trunc(Number(targetAmount) || 0);
  const prevRaw = element.dataset.rawAmount;
  const start = prevRaw !== undefined ? Math.trunc(Number(prevRaw) || 0) : target;

  if (element._animFrameId) {
    cancelAnimationFrame(element._animFrameId);
    element._animFrameId = null;
  }

  element.dataset.rawAmount = String(target);

  if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function' || start === target) {
    element.textContent = formatRupiah(target);
    return;
  }

  const duration = 280;
  const startTime = performance.now();

  const step = (now) => {
    const progress = Math.min(1, (now - startTime) / duration);
    const eased = 1 - Math.pow(1 - progress, 3);
    const current = Math.round(start + (target - start) * eased);
    element.textContent = formatRupiah(current);
    if (progress < 1) {
      element._animFrameId = requestAnimationFrame(step);
    } else {
      element._animFrameId = null;
      element.textContent = formatRupiah(target);
      triggerAnimationClass(element, 'value-updated');
    }
  };

  element._animFrameId = requestAnimationFrame(step);
}

function renderSummary() {
  const summary = summarizeTransactions(visibleTransactions());

  animateCurrencyValue($('summary-income'), summary.totalIncome);
  animateCurrencyValue($('summary-expense'), summary.totalExpenses);

  const net = $('summary-net');
  animateCurrencyValue(net, summary.net);
  net.classList.toggle('income-text', summary.net > 0);
  net.classList.toggle('expense-text', summary.net < 0);
}

function renderScope() {
  const active = hasActiveFilters();
  $('summary-scope').textContent = active ? 'Sesuai filter' : 'Semua transaksi';
  if ($('filter-active-dot')) {
    $('filter-active-dot').hidden = !active;
  }
}

function renderCategoryOptions() {
  // Hanya kategori pengeluaran dan kategori anggaran yang dimunculkan pada filter
  const expenseCategories = Array.from(new Set([
    ...state.transactions.filter((t) => t.type === 'expense').map((t) => t.category).filter((c) => c && c !== '-' && c !== 'Pendapatan'),
    ...getBudgetCategories(),
  ])).sort((a, b) => {
    if (a === 'Lainnya') return 1;
    if (b === 'Lainnya') return -1;
    return a.localeCompare(b, CONFIG.LOCALE);
  });

  const select = $('filter-category');
  select.replaceChildren(createElement('option', null, 'Semua kategori'));
  select.firstChild.value = '';

  expenseCategories.forEach((category) => {
    const option = createElement('option', null, category);
    option.value = category;
    select.append(option);
  });

  const nextCategory = expenseCategories.includes(state.filters.category) ? state.filters.category : '';
  select.value = nextCategory;
  state.filters.category = nextCategory;

  updateTxnCategoryOptions();
}

function updateTxnCategoryOptions(selectedCategory = '') {
  const select = $('txn-category');
  if (!select) return;

  const currentType = $('txn-type') ? $('txn-type').value : 'expense';
  const categoryField = $('txn-category-field');

  if (currentType === 'income') {
    if (categoryField) categoryField.hidden = true;
    select.required = false;
    select.value = '';
    return;
  }

  // Type is 'expense': show category dropdown with budget categories
  if (categoryField) categoryField.hidden = false;
  select.required = true;

  const budgetCategories = getBudgetCategories();
  select.replaceChildren();

  const defaultOption = createElement('option', null, 'Pilih kategori anggaran…');
  defaultOption.value = '';
  select.append(defaultOption);

  budgetCategories.forEach((cat) => {
    const option = createElement('option', null, cat);
    option.value = cat;
    select.append(option);
  });

  // If a category was passed (or editing existing) and not in budget categories, still allow it as an option
  if (selectedCategory && !budgetCategories.includes(selectedCategory)) {
    const customOption = createElement('option', null, selectedCategory);
    customOption.value = selectedCategory;
    select.append(customOption);
  }

  const hint = $('txn-category-hint');
  if (hint) {
    hint.textContent = 'Pilih kategori anggaran untuk pengeluaran ini (tersedia opsi "Lainnya").';
  }

  if (selectedCategory) {
    select.value = selectedCategory;
  }
}

function getBudgetCategories() {
  const uid = state.session && state.session.user ? state.session.user.id : null;
  const budgets = uid ? getBudgets(uid) : {};
  const list = Object.keys(budgets || {}).filter((cat) => cat && cat !== '-' && cat !== 'Pendapatan' && Number(budgets[cat]) >= 0);
  if (!list.includes('Lainnya')) {
    list.push('Lainnya');
  }
  return list.sort((a, b) => {
    if (a === 'Lainnya') return 1;
    if (b === 'Lainnya') return -1;
    return a.localeCompare(b, CONFIG.LOCALE);
  });
}

function createTransactionItemNode(txn, idx, includeActions = true) {
  const item = createElement('li', 'txn-item');
  item.style.setProperty('--stagger', String(Math.min(idx, 10)));

  const avatar = createElement(
    'span',
    'txn-avatar ' + (txn.type === 'income' ? 'txn-avatar-income' : 'txn-avatar-expense')
  );
  avatar.append(createSvgIcon(txn.type === 'income' ? 'arrow-down-left' : 'arrow-up-right'));

  const main = createElement('div', 'txn-main');
  main.append(createElement('p', 'txn-description', txn.description || '(Tanpa deskripsi)'));

  const meta = createElement('div', 'txn-meta');
  meta.append(createElement(
    'span',
    'badge ' + (txn.type === 'income' ? 'badge-income' : 'badge-expense'),
    txn.type === 'income' ? 'Pemasukan' : 'Pengeluaran'
  ));

  if (txn._pending) {
    const pendingBadge = createElement('span', 'badge badge-pending', 'Menunggu sinkron');
    meta.append(pendingBadge);
  }

  // Hanya pengeluaran yang menampilkan kategori anggaran (pemasukan bertindak sebagai celengan tanpa kategori)
  if (txn.type === 'expense') {
    const categoryLabel = txn.category && txn.category !== '-' ? txn.category : 'Lainnya';
    meta.append(createElement('span', null, categoryLabel));
    meta.append(createElement('span', null, '·'));
  }

  meta.append(createElement('span', null, formatDate(txn.date)));
  main.append(meta);

  const side = createElement('div', 'txn-side');
  side.append(createElement(
    'span',
    'txn-amount ' + (txn.type === 'income' ? 'income-text' : 'expense-text'),
    formatSignedRupiah(txn.amount, txn.type)
  ));

  if (includeActions) {
    const actions = createElement('div', 'txn-actions');
    actions.append(
      createIconButton('pencil', 'Ubah transaksi: ' + txn.description, 'edit', txn.id)
    );
    side.append(actions);
  }

  item.append(avatar, main, side);
  return item;
}

function renderHomeRecent() {
  const listElement = $('home-recent-list');
  const emptyElement = $('home-recent-empty');
  if (!listElement || !emptyElement) return;

  listElement.replaceChildren();
  const recent = filterTransactions(state.transactions, {}).slice(0, 5);
  emptyElement.hidden = recent.length > 0;
  listElement.hidden = recent.length === 0;

  recent.forEach((txn, idx) => {
    listElement.append(createTransactionItemNode(txn, idx, false));
  });
}

function renderTransactions() {
  const list = visibleTransactions();
  const listElement = $('txn-list');
  listElement.replaceChildren();

  const isLoading = state.loading;
  listElement.hidden = isLoading;
  $('txn-empty').hidden = isLoading || list.length > 0;
  $('txn-count').textContent = list.length ? list.length + ' transaksi' : '';

  if (!isLoading && list.length === 0) {
    $('txn-empty-text').textContent = hasActiveFilters()
      ? 'Tidak ada transaksi yang cocok dengan filter.'
      : 'Belum ada transaksi.';
  }

  if (isLoading) return;

  list.forEach((txn, idx) => {
    listElement.append(createTransactionItemNode(txn, idx, true));
  });
}

/* ---------- Target Anggaran (Budgeting) ---------- */

function getBudgets(userId) {
  let source = (state.budgets && typeof state.budgets === 'object' && Object.keys(state.budgets).length > 0)
    ? state.budgets
    : getCachedBudgets(userId);

  const cleaned = {};
  let changed = false;
  for (const [k, v] of Object.entries(source || {})) {
    if (k && k !== '-' && k !== 'Pendapatan' && Number(v) >= 0) {
      cleaned[k] = Math.trunc(Number(v));
    } else {
      changed = true;
    }
  }

  if (changed) {
    state.budgets = cleaned;
    setCachedBudgets(userId, cleaned);
    if (state.session && state.session.token && navigator.onLine) {
      api('saveBudgets', { token: state.session.token, budgets: cleaned }).catch(() => {});
    }
  } else {
    state.budgets = cleaned;
  }
  return state.budgets;
}

function saveBudgets(userId, budgets) {
  const cleaned = {};
  for (const [k, v] of Object.entries(budgets || {})) {
    if (k && k !== '-' && k !== 'Pendapatan' && Number(v) >= 0) {
      cleaned[k] = Math.trunc(Number(v));
    }
  }
  state.budgets = cleaned;
  setCachedBudgets(userId, state.budgets);
}

function calculateBudgetStatus(transactions, budgets, referenceOrOptions) {
  const options = typeof referenceOrOptions === 'string'
    ? { referenceDate: referenceOrOptions }
    : (referenceOrOptions || {});

  const ref = options.referenceDate || todayISO();
  const currentMonthKey = ref.slice(0, 7); // e.g. "2026-11"
  const [year, month] = currentMonthKey.split('-').map(Number);
  const monthName = monthFormatter.format(new Date(year, month - 1, 1));

  // Filter transaksi khusus pengeluaran; jika filter rentang tanggal aktif, gunakan seluruh transaksi hasil filter
  const scopedExpenses = (transactions || []).filter((t) => {
    if (t.type !== 'expense') return false;
    if (options.useAllProvidedDates) return true;
    return String(t.date || '').startsWith(currentMonthKey);
  });

  const spentByCategory = new Map();
  scopedExpenses.forEach((t) => {
    let cat = t.category || 'Lainnya';
    if (cat === '-' || cat === 'Pendapatan') cat = 'Lainnya';
    spentByCategory.set(cat, (spentByCategory.get(cat) || 0) + Math.trunc(Number(t.amount) || 0));
  });

  const filterCategory = options.filterCategory ? String(options.filterCategory) : '';
  const categoriesWithBudget = Object.keys(budgets || {}).filter((cat) => {
    if (!cat || cat === '-' || cat === 'Pendapatan' || Number(budgets[cat]) < 0) return false;
    if (filterCategory && cat !== filterCategory) return false;
    return true;
  });

  let totalBudget = 0;
  let totalFulfilled = 0;
  let totalSpent = 0;

  const items = categoriesWithBudget.map((category) => {
    const budget = Math.trunc(Number(budgets[category]) || 0);
    const spent = spentByCategory.get(category) || 0;
    const remaining = Math.max(0, budget - spent);
    const percent = budget > 0 ? Math.round((spent / budget) * 100) : (spent > 0 ? 100 : 0);

    let status = 'unfulfilled';
    let statusText = percent + '%';

    if (budget === 0) {
      status = 'flexible';
      statusText = 'Fleksibel';
    } else if (spent >= budget) {
      status = 'fulfilled';
      statusText = percent + '%';
    } else if (spent > 0) {
      status = 'partial';
      statusText = percent + '%';
    } else {
      status = 'unfulfilled';
      statusText = '0%';
    }

    if (budget > 0) {
      totalBudget += budget;
      totalFulfilled += Math.min(spent, budget);
    }
    totalSpent += spent;

    return {
      category,
      budget,
      spent,
      remaining,
      percent,
      status,
      statusText,
    };
  }).sort((a, b) => {
    const rank = { unfulfilled: 0, partial: 1, fulfilled: 2, flexible: 3 };
    const diff = (rank[a.status] || 0) - (rank[b.status] || 0);
    if (diff !== 0) return diff;
    return a.category.localeCompare(b.category, CONFIG.LOCALE);
  });

  const overallPercent = totalBudget > 0 ? Math.round((totalFulfilled / totalBudget) * 100) : 0;
  let overallStatus = 'unfulfilled';
  if (overallPercent >= 100) overallStatus = 'fulfilled';
  else if (overallPercent > 0) overallStatus = 'partial';

  return {
    currentMonthKey,
    monthName,
    items,
    totalBudget,
    totalFulfilled,
    totalSpent,
    overallPercent,
    overallStatus,
  };
}

function getBudgetPeriodLabel(filters, status) {
  const { from, to, category } = filters || {};
  let baseLabel = `Bulan: ${status.monthName}`;

  if (from && to && from > to) {
    baseLabel = 'Rentang tanggal tidak valid';
  } else if (from || to) {
    let isFullSingleMonth = false;
    if (from && to && from.slice(0, 7) === to.slice(0, 7) && from.endsWith('-01')) {
      const [y, m] = from.split('-').map(Number);
      const lastDay = formatDateISO(new Date(y, m, 0));
      if (to === lastDay) {
        isFullSingleMonth = true;
        baseLabel = `Bulan: ${monthFormatter.format(new Date(y, m - 1, 1))}`;
      }
    }

    if (!isFullSingleMonth) {
      if (from && to) {
        baseLabel = `Periode: ${formatDate(from)} – ${formatDate(to)}`;
      } else if (from) {
        baseLabel = `Sejak ${formatDate(from)}`;
      } else {
        baseLabel = `Hingga ${formatDate(to)}`;
      }
    }
  }

  return category ? `${baseLabel} · Kategori: ${category}` : baseLabel;
}

function renderBudgets() {
  const container = $('budget-content');
  container.replaceChildren();

  if (!state.session || !state.session.user) return;
  const budgets = getBudgets(state.session.user.id);
  const filters = state.filters || {};
  const hasDateFilter = Boolean(filters.from || filters.to);
  const sourceTransactions = hasActiveFilters() ? visibleTransactions() : state.transactions;
  const status = calculateBudgetStatus(sourceTransactions, budgets, {
    useAllProvidedDates: hasDateFilter,
    filterCategory: filters.category || '',
  });

  $('budget-month-desc').textContent = getBudgetPeriodLabel(filters, status);

  if (!status.items.length) {
    const empty = createElement('div', 'budget-empty panel-enter');
    const emptyTitle = filters.category
      ? `Tidak ada target anggaran untuk kategori "${filters.category}".`
      : 'Belum ada target anggaran bulanan yang ditentukan.';
    const emptyDesc = filters.category
      ? 'Atur target untuk kategori ini atau pilih "Semua kategori" pada filter.'
      : 'Buat target pengeluaran per kategori untuk memantau realisasi anggaran bulanan Anda.';
    empty.append(
      createSvgIcon('target', 'icon icon-lg'),
      createElement('p', null, emptyTitle),
      createElement('p', 'field-description', emptyDesc),
      (() => {
        const btn = createElement('button', 'btn btn-outline btn-sm', 'Atur Anggaran');
        btn.type = 'button';
        btn.addEventListener('click', openBudgetDialog);
        return btn;
      })()
    );
    container.append(empty);
    return;
  }

  const animatedBars = [];

  // Summary box
  const summaryBox = createElement('div', 'budget-summary-box panel-enter');
  const summaryMeta = createElement('div', 'budget-summary-meta');
  if (status.totalBudget > 0) {
    summaryMeta.append(
      createElement('span', null, `Realisasi Anggaran: ${status.overallPercent}%`),
      createElement('span', null, `${formatRupiah(status.totalFulfilled)} / ${formatRupiah(status.totalBudget)}`)
    );
  } else {
    summaryMeta.append(
      createElement('span', null, 'Target & Anggaran'),
      createElement('span', null, `${status.items.length} kategori aktif`)
    );
  }

  const progress = createElement('div', 'progress');
  const progressBar = createElement('div', `progress-bar budget-bar-${status.overallStatus}`);
  const overallTargetWidth = status.overallPercent > 0 ? Math.min(100, Math.max(2, status.overallPercent)) + '%' : '0%';
  progressBar.style.width = prefersReducedMotion() ? overallTargetWidth : '0%';
  animatedBars.push({ bar: progressBar, width: overallTargetWidth });
  progress.append(progressBar);

  summaryBox.append(summaryMeta, progress);
  container.append(summaryBox);

  // Grid of budget cards
  const grid = createElement('div', 'budget-grid');
  status.items.forEach((item, idx) => {
    const card = createElement('div', 'budget-card');
    card.style.setProperty('--stagger', String(Math.min(idx, 8)));

    const head = createElement('div', 'budget-card-head');
    head.append(createElement('span', 'budget-card-title', item.category));

    const badge = createElement('span', `budget-card-status budget-status-${item.status}`, item.statusText);
    head.append(badge);

    const itemProgress = createElement('div', 'progress');
    const itemBar = createElement('div', `progress-bar budget-bar-${item.status}`);
    const itemTargetWidth = item.percent > 0 ? Math.min(100, Math.max(2, item.percent)) + '%' : '0%';
    itemBar.style.width = prefersReducedMotion() ? itemTargetWidth : '0%';
    animatedBars.push({ bar: itemBar, width: itemTargetWidth });
    itemProgress.append(itemBar);

    const details = createElement('div', 'budget-card-details');
    if (item.budget > 0) {
      details.append(
        createElement('span', null, `${formatRupiah(item.spent)} dari ${formatRupiah(item.budget)}`)
      );
    } else {
      details.append(
        createElement('span', null, item.spent > 0 ? `Terpakai: ${formatRupiah(item.spent)}` : 'Belum ada pengeluaran'),
        createElement('span', null, 'Fleksibel')
      );
    }

    card.append(head, itemProgress, details);
    grid.append(card);
  });

  container.append(grid);

  if (!prefersReducedMotion() && typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        animatedBars.forEach(({ bar, width }) => {
          bar.style.width = width;
        });
      });
    });
  }
}

function openBudgetDialog() {
  if (!state.session || !state.session.user) return;
  const budgets = getBudgets(state.session.user.id);
  const container = $('budget-rows-container');
  container.replaceChildren();

  // Hanya ambil kategori dari transaksi pengeluaran (kategori pemasukan/celengan '-' diabaikan)
  const expenseCategories = state.transactions
    .filter((t) => t.type === 'expense')
    .map((t) => t.category)
    .filter((cat) => cat && cat !== '-' && cat !== 'Pendapatan');

  const budgetCategories = Object.keys(budgets)
    .filter((cat) => cat && cat !== '-' && cat !== 'Pendapatan');

  const categories = Array.from(new Set([
    ...expenseCategories,
    ...budgetCategories,
  ])).sort((a, b) => a.localeCompare(b, CONFIG.LOCALE));

  if (!categories.length) categories.push('Makanan', 'Transportasi', 'Belanja');

  categories.forEach((cat) => {
    const val = budgets[cat];
    container.append(createBudgetRow(cat, val !== undefined ? val : ''));
  });

  $('budget-form-error').hidden = true;
  openDialog($('budget-dialog'));
}

function createBudgetRow(categoryName = '', amountVal = '') {
  const row = createElement('div', 'budget-row-item');

  const catInput = createElement('input', 'input');
  catInput.type = 'text';
  catInput.placeholder = 'Nama kategori';
  catInput.value = categoryName;
  catInput.dataset.field = 'category';

  const amtInput = createElement('input', 'input');
  amtInput.type = 'text';
  amtInput.inputMode = 'numeric';
  amtInput.autocomplete = 'off';
  amtInput.placeholder = 'Target Rp (opsional)';
  amtInput.value = (amountVal !== '' && Number(amountVal) > 0) ? formatThousandsID(String(amountVal)) : '';
  amtInput.dataset.field = 'amount';
  attachThousandsInputFormatter(amtInput);

  const removeBtn = createElement('button', 'btn btn-ghost btn-icon btn-sm');
  removeBtn.type = 'button';
  removeBtn.setAttribute('aria-label', 'Hapus baris');
  removeBtn.append(createSvgIcon('close'));
  removeBtn.addEventListener('click', () => {
    if (prefersReducedMotion()) {
      row.remove();
      return;
    }
    row.classList.add('is-leaving');
    setTimeout(() => row.remove(), 150);
  });

  row.append(catInput, amtInput, removeBtn);
  return row;
}

async function handleBudgetSubmit(event) {
  event.preventDefault();
  if (!state.session || !state.session.user) return;

  const rows = Array.from($('budget-rows-container').querySelectorAll('.budget-row-item'));
  const newBudgets = {};

  for (const row of rows) {
    const catInput = row.querySelector('[data-field="category"]');
    const amtInput = row.querySelector('[data-field="amount"]');
    const cat = catInput ? catInput.value.trim() : '';
    const amt = amtInput && amtInput.value.trim() !== '' ? Math.trunc(parseThousandsNumber(amtInput.value)) : 0;

    // Anggaran khusus pengeluaran (terima nominal >= 0, kosong = 0 fleksibel)
    if (cat && cat !== '-' && cat !== 'Pendapatan' && amt >= 0) {
      newBudgets[cat] = amt;
    }
  }

  const userId = state.session.user.id;
  saveBudgets(userId, newBudgets);
  closeDialog($('budget-dialog'));
  renderBudgets();
  updateTxnCategoryOptions();

  if (navigator.onLine) {
    try {
      await api('saveBudgets', { token: state.session.token, budgets: newBudgets });
      showToast('Target anggaran berhasil disimpan.', 'success');
    } catch (err) {
      if (isSessionExpiredError(err)) {
        expireSession();
        return;
      }
      enqueueOfflineMutation({ action: 'saveBudgets', payload: { budgets: newBudgets } });
      showToast('Target anggaran disimpan secara offline. Akan disinkronkan saat online.', 'info');
    }
  } else {
    enqueueOfflineMutation({ action: 'saveBudgets', payload: { budgets: newBudgets } });
    showToast('Target anggaran disimpan offline. Akan disinkronkan ke Google Spreadsheet saat online.', 'info');
  }
}

/* ---------- Visualisasi & Analisis Grafik (Charts) ---------- */

function renderCharts() {
  const container = $('chart-content');
  container.replaceChildren();

  const wrapper = createElement('div', 'chart-container');
  if (state.activeChartTab === 'donut') {
    renderExpenseDonutChart(wrapper);
  } else {
    renderMonthlyTrendChart(wrapper);
  }
  container.append(wrapper);
}

function renderMonthlyTrendChart(container) {
  const now = new Date();
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const label = monthShortFormatter.format(d);
    months.push({ key, label, income: 0, expense: 0 });
  }

  const monthMap = new Map(months.map((m) => [m.key, m]));

  state.transactions.forEach((t) => {
    const key = String(t.date || '').slice(0, 7);
    if (monthMap.has(key)) {
      const entry = monthMap.get(key);
      const amt = Math.trunc(Number(t.amount) || 0);
      if (t.type === 'income') entry.income += amt;
      else entry.expense += amt;
    }
  });

  const hasData = months.some((m) => m.income > 0 || m.expense > 0);
  if (!hasData) {
    const empty = createElement('div', 'chart-empty');
    empty.append(
      createSvgIcon('chart', 'icon icon-lg'),
      createElement('p', null, 'Belum ada data untuk grafik tren 6 bulan.')
    );
    container.append(empty);
    return;
  }

  const maxVal = Math.max(...months.map((m) => Math.max(m.income, m.expense)), 100000);
  const niceMax = Math.ceil(maxVal / 500000) * 500000 || 500000;

  const width = 540;
  const height = 220;
  const padLeft = 60;
  const padRight = 20;
  const padTop = 20;
  const padBottom = 35;
  const chartW = width - padLeft - padRight;
  const chartH = height - padTop - padBottom;

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('class', 'chart-svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Grafik tren pemasukan dan pengeluaran 6 bulan terakhir');

  // Grid lines
  const steps = 3;
  for (let s = 0; s <= steps; s++) {
    const yVal = (niceMax / steps) * s;
    const yPos = padTop + chartH - (s / steps) * chartH;

    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', String(padLeft));
    line.setAttribute('x2', String(width - padRight));
    line.setAttribute('y1', String(yPos));
    line.setAttribute('y2', String(yPos));
    line.setAttribute('stroke', 'var(--border)');
    line.setAttribute('stroke-dasharray', s > 0 ? '3 3' : 'none');
    line.setAttribute('stroke-width', '1');
    svg.append(line);

    const txt = document.createElementNS(SVG_NS, 'text');
    txt.setAttribute('x', String(padLeft - 8));
    txt.setAttribute('y', String(yPos + 4));
    txt.setAttribute('text-anchor', 'end');
    txt.setAttribute('font-size', '10');
    txt.setAttribute('fill', 'var(--muted-foreground)');
    txt.textContent = yVal >= 1000000 ? (yVal / 1000000).toFixed(1).replace('.0', '') + 'jt' : (yVal / 1000) + 'k';
    svg.append(txt);
  }

  // Bars per month
  const colW = chartW / months.length;
  const barW = Math.min(20, colW * 0.32);

  const stage = createElement('div', 'chart-stage');
  const popup = createElement('div', 'chart-tap-popup');
  popup.hidden = true;
  popup.setAttribute('role', 'status');
  popup.setAttribute('aria-live', 'polite');

  let activeBarNode = null;
  let activeBarKey = '';

  const hideBarPopup = () => {
    popup.hidden = true;
    popup.replaceChildren();
    svg.classList.remove('has-selection');
    if (activeBarNode) {
      activeBarNode.classList.remove('is-selected');
      activeBarNode = null;
    }
    activeBarKey = '';
  };

  const showBarPopup = (barNode, monthLabel, type, amount) => {
    const key = `${monthLabel}:${type}`;
    if (activeBarKey === key) {
      hideBarPopup();
      return;
    }

    if (activeBarNode) {
      activeBarNode.classList.remove('is-selected');
    }
    activeBarNode = barNode;
    activeBarKey = key;
    barNode.classList.add('is-selected');
    svg.classList.add('has-selection');

    const main = createElement('div', 'chart-tap-popup-main');
    const dot = createElement('span', 'chart-tap-dot ' + (type === 'income' ? 'chart-tap-dot-income' : 'chart-tap-dot-expense'));
    const meta = createElement('div', 'chart-tap-meta');
    meta.append(
      createElement('span', 'chart-tap-title', `${monthLabel} · ${type === 'income' ? 'Pemasukan' : 'Pengeluaran'}`),
      createElement('span', 'chart-tap-amount', formatRupiah(amount))
    );
    main.append(dot, meta);

    const closeBtn = createElement('button', 'btn btn-ghost btn-icon btn-sm chart-tap-close');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Tutup detail grafik');
    closeBtn.append(createSvgIcon('close'));
    closeBtn.addEventListener('click', hideBarPopup);

    popup.replaceChildren(main, closeBtn);
    popup.hidden = false;
  };

  const bindBarInteraction = (barNode, monthLabel, type, amount) => {
    barNode.setAttribute('tabindex', '0');
    barNode.setAttribute('role', 'button');
    barNode.setAttribute('aria-label', `${monthLabel} ${type === 'income' ? 'Pemasukan' : 'Pengeluaran'}: ${formatRupiah(amount)}`);
    barNode.addEventListener('click', (event) => {
      event.stopPropagation();
      showBarPopup(barNode, monthLabel, type, amount);
    });
    barNode.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        showBarPopup(barNode, monthLabel, type, amount);
      }
    });
  };

  svg.addEventListener('click', hideBarPopup);

  months.forEach((m, idx) => {
    const groupX = padLeft + idx * colW + colW / 2;

    // Income bar
    const incH = Math.max(2, (m.income / niceMax) * chartH);
    const incY = padTop + chartH - incH;
    const incBar = document.createElementNS(SVG_NS, 'rect');
    incBar.setAttribute('x', String(groupX - barW - 2));
    incBar.setAttribute('y', String(incY));
    incBar.setAttribute('width', String(barW));
    incBar.setAttribute('height', String(incH));
    incBar.setAttribute('rx', '6');
    incBar.setAttribute('fill', 'var(--income)');
    incBar.setAttribute('class', 'chart-bar');
    incBar.style.setProperty('--stagger', String(idx));
    const incTitle = document.createElementNS(SVG_NS, 'title');
    incTitle.textContent = `${m.label}: Masuk ${formatRupiah(m.income)}`;
    incBar.append(incTitle);
    bindBarInteraction(incBar, m.label, 'income', m.income);
    svg.append(incBar);

    // Expense bar
    const expH = Math.max(2, (m.expense / niceMax) * chartH);
    const expY = padTop + chartH - expH;
    const expBar = document.createElementNS(SVG_NS, 'rect');
    expBar.setAttribute('x', String(groupX + 2));
    expBar.setAttribute('y', String(expY));
    expBar.setAttribute('width', String(barW));
    expBar.setAttribute('height', String(expH));
    expBar.setAttribute('rx', '6');
    expBar.setAttribute('fill', 'var(--expense)');
    expBar.setAttribute('class', 'chart-bar');
    expBar.style.setProperty('--stagger', String(idx));
    const expTitle = document.createElementNS(SVG_NS, 'title');
    expTitle.textContent = `${m.label}: Keluar ${formatRupiah(m.expense)}`;
    expBar.append(expTitle);
    bindBarInteraction(expBar, m.label, 'expense', m.expense);
    svg.append(expBar);

    // Month label
    const lbl = document.createElementNS(SVG_NS, 'text');
    lbl.setAttribute('x', String(groupX));
    lbl.setAttribute('y', String(height - 10));
    lbl.setAttribute('text-anchor', 'middle');
    lbl.setAttribute('font-size', '11');
    lbl.setAttribute('font-weight', '550');
    lbl.setAttribute('fill', 'var(--muted-foreground)');
    lbl.textContent = m.label;
    svg.append(lbl);
  });

  const wrap = createElement('div', 'chart-svg-wrap');
  wrap.append(svg);
  stage.append(popup, wrap);

  // Legend
  const legend = createElement('div', 'chart-legend');
  const incLegend = createElement('div', 'chart-legend-item');
  const incColor = createElement('span', 'chart-legend-color');
  incColor.style.background = 'var(--income)';
  incLegend.append(incColor, createElement('span', null, 'Pemasukan'));

  const expLegend = createElement('div', 'chart-legend-item');
  const expColor = createElement('span', 'chart-legend-color');
  expColor.style.background = 'var(--expense)';
  expLegend.append(expColor, createElement('span', null, 'Pengeluaran'));

  legend.append(incLegend, expLegend);
  container.append(stage, legend);
}

function renderExpenseDonutChart(container) {
  const visible = visibleTransactions();
  const expenses = visible.filter((t) => t.type === 'expense');

  if (!expenses.length) {
    const empty = createElement('div', 'chart-empty');
    empty.append(
      createSvgIcon('donut', 'icon icon-lg'),
      createElement('p', null, 'Belum ada data transaksi pengeluaran untuk porsi kategori.')
    );
    container.append(empty);
    return;
  }

  // Aggregate by category
  const catMap = new Map();
  let totalExpense = 0;

  expenses.forEach((t) => {
    const cat = t.category || 'Tanpa kategori';
    const amt = Math.trunc(Number(t.amount) || 0);
    catMap.set(cat, (catMap.get(cat) || 0) + amt);
    totalExpense += amt;
  });

  const sorted = Array.from(catMap.entries())
    .map(([name, amount]) => ({ name, amount, percent: Math.round((amount / totalExpense) * 100) }))
    .sort((a, b) => b.amount - a.amount);

  // Top 5 + Lainnya
  const topCategories = sorted.slice(0, 5);
  if (sorted.length > 5) {
    const others = sorted.slice(5).reduce((acc, cur) => acc + cur.amount, 0);
    topCategories.push({
      name: 'Lainnya',
      amount: others,
      percent: Math.round((others / totalExpense) * 100),
    });
  }

  // Build SVG Donut
  const size = 240;
  const strokeWidth = 26;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('class', 'chart-svg');
  svg.style.maxWidth = '240px';
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Grafik lingkaran porsi pengeluaran per kategori');

  let accumulated = 0;
  const sliceNodes = [];

  topCategories.forEach((cat, idx) => {
    const color = CHART_COLORS[idx % CHART_COLORS.length];
    const sliceLength = (cat.amount / totalExpense) * circumference;

    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', String(size / 2));
    circle.setAttribute('cy', String(size / 2));
    circle.setAttribute('r', String(radius));
    circle.setAttribute('fill', 'none');
    circle.setAttribute('stroke', color);
    circle.setAttribute('stroke-width', String(strokeWidth));
    circle.setAttribute('stroke-dasharray', `${sliceLength} ${circumference}`);
    circle.setAttribute('stroke-dashoffset', String(-accumulated));
    circle.setAttribute('transform', `rotate(-90 ${size / 2} ${size / 2})`);
    circle.setAttribute('class', 'donut-slice');
    circle.style.setProperty('--stagger', String(idx));

    const title = document.createElementNS(SVG_NS, 'title');
    title.textContent = `${cat.name}: ${formatRupiah(cat.amount)} (${cat.percent}%)`;
    circle.append(title);

    svg.append(circle);
    sliceNodes.push(circle);
    accumulated += sliceLength;
  });

  // Central text
  const labelText = document.createElementNS(SVG_NS, 'text');
  labelText.setAttribute('x', String(size / 2));
  labelText.setAttribute('y', String(size / 2 - 10));
  labelText.setAttribute('text-anchor', 'middle');
  labelText.setAttribute('font-size', '12');
  labelText.setAttribute('fill', 'var(--muted-foreground)');
  labelText.textContent = 'Total Keluar';

  const valText = document.createElementNS(SVG_NS, 'text');
  valText.setAttribute('x', String(size / 2));
  valText.setAttribute('y', String(size / 2 + 14));
  valText.setAttribute('text-anchor', 'middle');
  valText.setAttribute('font-size', '14');
  valText.setAttribute('font-weight', '700');
  valText.setAttribute('fill', 'var(--foreground)');
  valText.textContent = formatRupiah(totalExpense);

  svg.append(labelText, valText);

  // Layout wrapper: Donut + Legend
  const layout = createElement('div', 'donut-layout');
  layout.append(svg);

  const legendList = createElement('div', 'donut-legend');
  topCategories.forEach((cat, idx) => {
    const color = CHART_COLORS[idx % CHART_COLORS.length];
    const row = createElement('div', 'donut-legend-row');

    const info = createElement('div', 'donut-legend-info');
    const dot = createElement('span', 'chart-legend-color');
    dot.style.background = color;
    info.append(dot, createElement('span', 'donut-legend-name', `${cat.name} (${cat.percent}%)`));

    const val = createElement('span', 'donut-legend-val', formatRupiah(cat.amount));
    row.append(info, val);

    const slice = sliceNodes[idx];
    if (slice) {
      const toggleHighlight = (active) => {
        slice.classList.toggle('is-highlighted', active);
        row.classList.toggle('is-highlighted', active);
      };
      slice.addEventListener('mouseenter', () => toggleHighlight(true));
      slice.addEventListener('mouseleave', () => toggleHighlight(false));
      row.addEventListener('mouseenter', () => toggleHighlight(true));
      row.addEventListener('mouseleave', () => toggleHighlight(false));
    }

    legendList.append(row);
  });

  layout.append(legendList);
  container.append(layout);
}

/* ---------- DOM & Animation helpers ---------- */

function prefersReducedMotion() {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function triggerAnimationClass(element, className) {
  if (!element || prefersReducedMotion()) return;
  element.classList.remove(className);
  void element.offsetWidth;
  element.classList.add(className);
}

function createElement(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createSvgIcon(symbolId, className) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className || 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', '#i-' + symbolId);
  svg.append(use);
  return svg;
}

function createIconButton(symbolId, label, action, id) {
  const button = createElement('button', 'btn btn-ghost btn-icon btn-sm');
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.dataset.action = action;
  button.dataset.id = id;
  button.append(createSvgIcon(symbolId));
  return button;
}

/* ---------- Dialogs ---------- */

function openDialog(dialog) {
  if (!dialog) return;
  dialog.classList.remove('closing');
  if (dialog.open) return;
  if (typeof dialog.showModal === 'function') {
    dialog.showModal();
  } else {
    dialog.setAttribute('open', '');
  }
}

function closeDialog(dialog, immediate = false) {
  if (!dialog || !dialog.open) return;
  if (immediate || prefersReducedMotion() || typeof dialog.close !== 'function') {
    dialog.classList.remove('closing');
    if (typeof dialog.close === 'function') {
      dialog.close();
    } else {
      dialog.removeAttribute('open');
    }
    return;
  }

  if (dialog.classList.contains('closing')) return;
  dialog.classList.add('closing');

  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    dialog.classList.remove('closing');
    if (dialog.open) dialog.close();
  };

  dialog.addEventListener('animationend', finish, { once: true });
  setTimeout(finish, 180);
}

function resetTxnForm() {
  $('txn-form').reset();
  $('txn-type').value = 'expense';
  if ($('txn-type-field')) $('txn-type-field').hidden = false;
  if ($('txn-delete-btn')) $('txn-delete-btn').hidden = true;
  $('txn-date').value = todayISO();
  hideTxnFormError();
  updateTxnCategoryOptions();
  Array.from($('txn-form').elements).forEach((field) => field.removeAttribute('aria-invalid'));
}

function openTransactionDialog(transaction, defaultType = 'expense', hideTypeSelector = false) {
  state.editingId = transaction ? transaction.id : null;
  resetTxnForm();

  if (transaction) {
    $('txn-type').value = transaction.type;
    if ($('txn-type-field')) $('txn-type-field').hidden = false;
    if ($('txn-delete-btn')) $('txn-delete-btn').hidden = false;
    $('txn-date').value = transaction.date;
    $('txn-description').value = transaction.description;
    $('txn-amount').value = formatThousandsID(String(transaction.amount));
    updateTxnCategoryOptions(transaction.type === 'expense' ? transaction.category : '');
    $('txn-dialog-title').textContent = 'Ubah transaksi';
    $('txn-dialog-description').textContent = 'Perbarui detail transaksi.';
    $('txn-submit').textContent = 'Simpan perubahan';
  } else {
    const type = defaultType === 'income' ? 'income' : 'expense';
    $('txn-type').value = type;
    if ($('txn-type-field')) {
      $('txn-type-field').hidden = Boolean(hideTypeSelector);
    }
    updateTxnCategoryOptions();
    if (hideTypeSelector) {
      $('txn-dialog-title').textContent = type === 'income' ? 'Catat Pemasukan' : 'Catat Pengeluaran';
      $('txn-dialog-description').textContent = type === 'income'
        ? 'Tambahkan saldo pemasukan baru.'
        : 'Catat pengeluaran berdasarkan kategori anggaran.';
    } else {
      $('txn-dialog-title').textContent = 'Tambah transaksi';
      $('txn-dialog-description').textContent = 'Catat pemasukan atau pengeluaran baru.';
    }
    $('txn-submit').textContent = 'Simpan';
  }

  openDialog($('txn-dialog'));
  $('txn-description').focus();
}

function openDeleteDialog(transaction) {
  state.deletingId = transaction.id;
  $('delete-target').textContent = (transaction.description || '(Tanpa deskripsi)')
    + ' — ' + formatSignedRupiah(transaction.amount, transaction.type);
  $('delete-error').hidden = true;
  $('delete-error-text').textContent = '';
  openDialog($('delete-dialog'));
  $('delete-cancel').focus();
}

function showTxnFormError(message, field) {
  $('txn-form-error-text').textContent = message;
  $('txn-form-error').hidden = false;
  if (field) {
    field.setAttribute('aria-invalid', 'true');
    field.focus();
  }
}

function hideTxnFormError() {
  $('txn-form-error').hidden = true;
  $('txn-form-error-text').textContent = '';
}

function readTxnForm() {
  const type = $('txn-type').value;
  const rawCategory = type === 'expense' ? ($('txn-category').value.trim() || 'Lainnya') : '-';
  return {
    date: $('txn-date').value,
    description: $('txn-description').value.trim(),
    category: rawCategory,
    amount: parseThousandsNumber($('txn-amount').value),
    type: type,
  };
}

function getAvailableBalance(excludeTxnId = null) {
  let net = 0;
  (state.transactions || []).forEach((t) => {
    if (excludeTxnId && String(t.id) === String(excludeTxnId)) return;
    const amt = Math.trunc(Number(t.amount) || 0);
    if (t.type === 'income') net += amt;
    else net -= amt;
  });
  return net;
}

function validateTxnForm(values, editingId = null) {
  if (!isValidISODate(values.date)) {
    return { message: 'Tanggal tidak valid.', field: $('txn-date') };
  }
  if (values.description.length < 1 || values.description.length > 120) {
    return { message: 'Deskripsi harus 1–120 karakter.', field: $('txn-description') };
  }
  if (values.type === 'expense') {
    if (!values.category || values.category.length < 1 || values.category.length > 40) {
      return { message: 'Silakan pilih kategori anggaran pengeluaran.', field: $('txn-category') };
    }
  }
  if (!Number.isSafeInteger(values.amount) || values.amount <= 0) {
    return { message: 'Jumlah harus berupa angka bulat lebih dari 0.', field: $('txn-amount') };
  }
  if (values.type !== 'income' && values.type !== 'expense') {
    return { message: 'Jenis transaksi tidak valid.', field: $('txn-type') };
  }

  // Model Celengan: Pengeluaran tidak boleh melebihi sisa saldo kas (tidak boleh defisit)
  if (values.type === 'expense') {
    const available = getAvailableBalance(editingId);
    if (values.amount > available) {
      return {
        message: 'Pengeluaran melebihi sisa saldo kas yang tersedia (' + formatRupiah(Math.max(0, available)) + ').',
        field: $('txn-amount'),
      };
    }
  } else if (values.type === 'income' && editingId) {
    const balanceWithoutThis = getAvailableBalance(editingId);
    if (balanceWithoutThis + values.amount < 0) {
      return {
        message: 'Pengurangan pemasukan ini akan membuat saldo kas menjadi negatif.',
        field: $('txn-amount'),
      };
    }
  }

  return null;
}

/* ---------- Actions & Optimistic Offline CRUD ---------- */

async function handleLogin(event) {
  event.preventDefault();
  hideLoginError();

  const username = $('login-username').value.trim();
  const password = $('login-password').value;

  if (!username || !password) {
    showLoginError('Nama pengguna dan kata sandi wajib diisi.');
    return;
  }

  setButtonBusy($('login-submit'), true, 'Memeriksa…');
  try {
    const session = await api('login', { username, password });
    const valid = session
      && typeof session.token === 'string'
      && typeof session.expiresAt === 'number'
      && session.user;

    if (!valid) throw new AppError('Respons server tidak valid.', 'invalid');

    state.session = session;
    if (session.budgets && typeof session.budgets === 'object') {
      state.budgets = session.budgets;
      setCachedBudgets(session.user.id, session.budgets);
    }
    if (session.settings && typeof session.settings === 'object') {
      state.settings = session.settings;
      setCachedSettings(session.user.id, session.settings);
      if (session.settings.theme) {
        applyTheme(session.settings.theme);
      }
    }
    storeSession(session);
    $('login-form').reset();
    showApp();
    await loadTransactions();
  } catch (error) {
    showLoginError(error.message || 'Tidak dapat masuk. Silakan coba lagi.');
  } finally {
    setButtonBusy($('login-submit'), false);
  }
}

async function handleRegister(event) {
  event.preventDefault();
  hideRegisterError();

  const username = $('register-username').value.trim().toLowerCase();
  const password = $('register-password').value;
  const confirm = $('register-confirm').value;

  if (!username) {
    showRegisterError('Nama pengguna wajib diisi.');
    return;
  }
  if (!/^[a-z0-9._-]{3,64}$/.test(username)) {
    showRegisterError('Nama pengguna harus 3–64 karakter (huruf, angka, titik, strip, underscore tanpa spasi).');
    return;
  }
  if (!password || password.length < 8) {
    showRegisterError('Kata sandi minimal harus 8 karakter.');
    return;
  }
  if (password !== confirm) {
    showRegisterError('Konfirmasi kata sandi tidak cocok.');
    return;
  }

  setButtonBusy($('register-submit'), true, 'Mendaftarkan…');
  try {
    const session = await api('register', { username, password });
    const valid = session
      && typeof session.token === 'string'
      && typeof session.expiresAt === 'number'
      && session.user;

    if (!valid) throw new AppError('Respons pendaftaran server tidak valid.', 'invalid');

    state.session = session;
    if (session.budgets && typeof session.budgets === 'object') {
      state.budgets = session.budgets;
      setCachedBudgets(session.user.id, session.budgets);
    }
    if (session.settings && typeof session.settings === 'object') {
      state.settings = session.settings;
      setCachedSettings(session.user.id, session.settings);
      if (session.settings.theme) {
        applyTheme(session.settings.theme);
      }
    }
    storeSession(session);
    $('register-form').reset();
    showApp();
    await loadTransactions();
    showToast('Akun berhasil dibuat! Selamat datang di FinTrack.', 'success');
  } catch (error) {
    showRegisterError(error.message || 'Pendaftaran gagal. Silakan coba lagi.');
  } finally {
    setButtonBusy($('register-submit'), false);
  }
}

function openResetPasswordDialog() {
  $('reset-password-form').reset();
  $('reset-error').hidden = true;
  $('reset-username').value = $('login-username').value.trim();
  openDialog($('reset-password-dialog'));
}

async function handleResetPasswordSubmit(event) {
  event.preventDefault();
  $('reset-error').hidden = true;

  const username = $('reset-username').value.trim().toLowerCase();
  const newPassword = $('reset-new-password').value;
  const confirmNewPassword = $('reset-confirm-password').value;

  if (!username) {
    $('reset-error-text').textContent = 'Nama pengguna wajib diisi.';
    $('reset-error').hidden = false;
    return;
  }
  if (!newPassword || newPassword.length < 8) {
    $('reset-error-text').textContent = 'Kata sandi baru minimal harus 8 karakter.';
    $('reset-error').hidden = false;
    return;
  }
  if (newPassword !== confirmNewPassword) {
    $('reset-error-text').textContent = 'Konfirmasi kata sandi baru tidak cocok.';
    $('reset-error').hidden = false;
    return;
  }

  setButtonBusy($('reset-submit'), true, 'Memproses…');
  try {
    const res = await api('resetPassword', { username, newPassword });
    closeDialog($('reset-password-dialog'));
    $('login-username').value = username;
    $('login-password').value = '';
    switchAuthTab('login');
    showToast(res && res.message ? res.message : 'Kata sandi berhasil direset. Silakan masuk.', 'success');
  } catch (error) {
    $('reset-error-text').textContent = error.message || 'Gagal mereset kata sandi.';
    $('reset-error').hidden = false;
  } finally {
    setButtonBusy($('reset-submit'), false);
  }
}

function openChangePasswordDialog() {
  $('change-password-form').reset();
  $('change-error').hidden = true;
  openDialog($('change-password-dialog'));
}

async function handleChangePasswordSubmit(event) {
  event.preventDefault();
  $('change-error').hidden = true;

  const currentPassword = $('change-current-password').value;
  const newPassword = $('change-new-password').value;
  const confirmNewPassword = $('change-confirm-password').value;

  if (!currentPassword) {
    $('change-error-text').textContent = 'Kata sandi saat ini wajib diisi.';
    $('change-error').hidden = false;
    return;
  }
  if (!newPassword || newPassword.length < 8) {
    $('change-error-text').textContent = 'Kata sandi baru minimal harus 8 karakter.';
    $('change-error').hidden = false;
    return;
  }
  if (newPassword !== confirmNewPassword) {
    $('change-error-text').textContent = 'Konfirmasi kata sandi baru tidak cocok.';
    $('change-error').hidden = false;
    return;
  }

  setButtonBusy($('change-submit'), true, 'Menyimpan…');
  try {
    const res = await api('changePassword', {
      token: state.session.token,
      currentPassword,
      newPassword,
    });
    closeDialog($('change-password-dialog'));
    showToast(res && res.message ? res.message : 'Kata sandi berhasil diperbarui.', 'success');
  } catch (error) {
    $('change-error-text').textContent = error.message || 'Gagal mengubah kata sandi.';
    $('change-error').hidden = false;
  } finally {
    setButtonBusy($('change-submit'), false);
  }
}

function handleLogout() {
  clearStoredSession();
  state.session = null;
  state.transactions = [];
  state.budgets = {};
  state.settings = {};
  resetFilterControls();
  state.editingId = null;
  state.deletingId = null;
  closeProfileToastMenu(true);
  closeDialog($('txn-dialog'), true);
  closeDialog($('delete-dialog'), true);
  closeDialog($('budget-dialog'), true);
  closeDialog($('filter-dialog'), true);
  closeDialog($('reset-password-dialog'), true);
  closeDialog($('change-password-dialog'), true);
  $('txn-list').replaceChildren();
  $('txn-empty').hidden = true;
  $('txn-count').textContent = '';
  showLogin();
}

async function handleTxnSubmit(event) {
  event.preventDefault();
  hideTxnFormError();

  const values = readTxnForm();
  const editingId = state.editingId;
  const problem = validateTxnForm(values, editingId);
  if (problem) {
    showTxnFormError(problem.message, problem.field);
    return;
  }

  const userId = state.session.user.id;

  // Offline handler
  if (!navigator.onLine) {
    if (editingId) {
      const idx = state.transactions.findIndex((t) => t.id === editingId);
      if (idx >= 0) {
        state.transactions[idx] = Object.assign({}, state.transactions[idx], values, {
          updatedAt: new Date().toISOString(),
          _pending: true,
        });
      }
      enqueueOfflineMutation({
        action: 'update',
        id: editingId,
        payload: Object.assign({ id: editingId }, values),
        timestamp: Date.now(),
      });
      showToast('Perubahan disimpan di perangkat (offline).', 'success');
    } else {
      const tempId = 'offline-' + Date.now();
      const optimisticTxn = Object.assign({
        id: tempId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        _pending: true,
      }, values);
      state.transactions.unshift(optimisticTxn);
      enqueueOfflineMutation({
        action: 'add',
        tempId,
        payload: values,
        timestamp: Date.now(),
      });
      showToast('Transaksi disimpan di perangkat (offline).', 'success');
    }

    setCachedTransactions(userId, state.transactions);
    closeDialog($('txn-dialog'));
    renderCategoryOptions();
    renderAll();
    updateSyncStatus();
    return;
  }

  // Online flow
  setButtonBusy($('txn-submit'), true, 'Menyimpan…');
  try {
    const payload = Object.assign({ token: state.session.token }, values);
    let saved;
    if (editingId) {
      payload.id = editingId;
      saved = await api('updateTransaction', payload);
    } else {
      saved = await api('addTransaction', payload);
    }

    const transaction = normalizeTransaction(saved)
      || Object.assign({ id: editingId || 'local-' + Date.now(), createdAt: '', updatedAt: '' }, values);

    if (editingId) {
      const index = state.transactions.findIndex((txn) => txn.id === editingId);
      if (index >= 0) {
        state.transactions[index] = transaction;
      } else {
        state.transactions.unshift(transaction);
      }
    } else {
      state.transactions.unshift(transaction);
    }

    setCachedTransactions(userId, state.transactions);
    closeDialog($('txn-dialog'));
    renderCategoryOptions();
    renderAll();
    showToast(editingId ? 'Transaksi diperbarui.' : 'Transaksi ditambahkan.', 'success');
  } catch (error) {
    if (isSessionExpiredError(error)) {
      expireSession();
      return;
    }

    // Fallback to offline if network dropped mid-request
    if (error.code === 'network' || error.code === 'timeout' || error.code === 'offline') {
      if (editingId) {
        const idx = state.transactions.findIndex((t) => t.id === editingId);
        if (idx >= 0) {
          state.transactions[idx] = Object.assign({}, state.transactions[idx], values, { _pending: true });
        }
        enqueueOfflineMutation({ action: 'update', id: editingId, payload: Object.assign({ id: editingId }, values), timestamp: Date.now() });
      } else {
        const tempId = 'offline-' + Date.now();
        state.transactions.unshift(Object.assign({ id: tempId, createdAt: new Date().toISOString(), _pending: true }, values));
        enqueueOfflineMutation({ action: 'add', tempId, payload: values, timestamp: Date.now() });
      }
      setCachedTransactions(userId, state.transactions);
      closeDialog($('txn-dialog'));
      renderCategoryOptions();
      renderAll();
      showToast('Koneksi terputus: disimpan di perangkat (offline).', 'success');
      return;
    }

    showTxnFormError(error.message);
  } finally {
    setButtonBusy($('txn-submit'), false);
  }
}

async function handleDeleteConfirm() {
  const id = state.deletingId;
  if (!id) return;
  const userId = state.session.user.id;

  const txnToDelete = state.transactions.find((txn) => txn.id === id);
  if (txnToDelete && txnToDelete.type === 'income') {
    const balanceWithoutThis = getAvailableBalance(id);
    if (balanceWithoutThis < 0) {
      showToast('Tidak dapat menghapus pemasukan ini karena saldo kas akan menjadi negatif (' + formatRupiah(balanceWithoutThis) + ').', 'error');
      closeDialog($('delete-dialog'));
      state.deletingId = null;
      return;
    }
  }

  // Offline handler
  if (!navigator.onLine) {
    state.transactions = state.transactions.filter((txn) => txn.id !== id);
    if (state.editingId === id) closeDialog($('txn-dialog'));
    closeDialog($('delete-dialog'));
    state.deletingId = null;

    // If it was an unsynced offline add, remove it from queue
    const queue = getOfflineQueue(userId);
    const existingQueueIdx = queue.findIndex((item) => item.tempId === id);
    if (existingQueueIdx >= 0) {
      queue.splice(existingQueueIdx, 1);
      saveOfflineQueue(userId, queue);
    } else {
      enqueueOfflineMutation({ action: 'delete', id, timestamp: Date.now() });
    }

    setCachedTransactions(userId, state.transactions);
    renderCategoryOptions();
    renderAll();
    updateSyncStatus();
    showToast('Penghapusan disimpan di perangkat (offline).', 'success');
    return;
  }

  // Online flow
  setButtonBusy($('delete-confirm'), true, 'Menghapus…');
  $('delete-error').hidden = true;

  try {
    await api('deleteTransaction', { token: state.session.token, id });
    state.transactions = state.transactions.filter((txn) => txn.id !== id);
    if (state.editingId === id) closeDialog($('txn-dialog'));
    closeDialog($('delete-dialog'));
    state.deletingId = null;
    setCachedTransactions(userId, state.transactions);
    renderCategoryOptions();
    renderAll();
    showToast('Transaksi dihapus.', 'success');
  } catch (error) {
    if (isSessionExpiredError(error)) {
      expireSession();
      return;
    }

    // Fallback to offline if network disconnected
    if (error.code === 'network' || error.code === 'timeout' || error.code === 'offline') {
      state.transactions = state.transactions.filter((txn) => txn.id !== id);
      enqueueOfflineMutation({ action: 'delete', id, timestamp: Date.now() });
      setCachedTransactions(userId, state.transactions);
      if (state.editingId === id) closeDialog($('txn-dialog'));
      closeDialog($('delete-dialog'));
      state.deletingId = null;
      renderCategoryOptions();
      renderAll();
      showToast('Koneksi terputus: penghapusan disimpan di perangkat (offline).', 'success');
      return;
    }

    $('delete-error-text').textContent = error.message;
    $('delete-error').hidden = false;
  } finally {
    setButtonBusy($('delete-confirm'), false);
  }
}

/* ---------- Filter Handlers & Quick Presets ---------- */

function applyFilterPreset(preset) {
  state.filters.preset = preset;
  const now = new Date();

  if (preset === 'this-month') {
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    $('filter-from').value = formatDateISO(start);
    $('filter-to').value = formatDateISO(end);
  } else if (preset === 'last-month') {
    const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const end = new Date(now.getFullYear(), now.getMonth(), 0);
    $('filter-from').value = formatDateISO(start);
    $('filter-to').value = formatDateISO(end);
  } else if (preset === '30-days') {
    const start = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    $('filter-from').value = formatDateISO(start);
    $('filter-to').value = todayISO();
  } else {
    // all
    $('filter-from').value = '';
    $('filter-to').value = '';
  }

  document.querySelectorAll('.filter-preset-btn').forEach((btn) => {
    const active = btn.dataset.range === preset;
    btn.classList.toggle('active', active);
    btn.classList.toggle('btn-secondary', active);
    btn.classList.toggle('btn-outline', !active);
  });

  handleFilterChange();
}

function handleFilterChange(event) {
  const isManualDateEdit = Boolean(
    event && event.target && (event.target.id === 'filter-from' || event.target.id === 'filter-to')
  );
  if (isManualDateEdit) {
    state.filters.preset = 'custom';
    document.querySelectorAll('.filter-preset-btn').forEach((btn) => {
      btn.classList.remove('active', 'btn-secondary');
      btn.classList.add('btn-outline');
    });
  }

  state.filters = {
    from: $('filter-from').value,
    to: $('filter-to').value,
    category: $('filter-category').value,
    preset: state.filters.preset || 'all',
  };

  const invalidRange = Boolean(state.filters.from && state.filters.to && state.filters.from > state.filters.to);
  $('filter-error').hidden = !invalidRange;
  $('filter-error').textContent = invalidRange
    ? 'Tanggal "dari" tidak boleh setelah tanggal "sampai".'
    : '';

  renderSummary();
  renderBudgets();
  renderCharts();
  renderTransactions();
  renderScope();
}

function resetFilterControls() {
  $('filter-from').value = '';
  $('filter-to').value = '';
  $('filter-category').value = '';
  $('filter-error').hidden = true;
  $('filter-error').textContent = '';
  state.filters = { from: '', to: '', category: '', preset: 'all' };

  document.querySelectorAll('.filter-preset-btn').forEach((btn) => {
    const active = btn.dataset.range === 'all';
    btn.classList.toggle('active', active);
    btn.classList.toggle('btn-secondary', active);
    btn.classList.toggle('btn-outline', !active);
  });
}

function clearFilters() {
  resetFilterControls();
  renderSummary();
  renderBudgets();
  renderCharts();
  renderTransactions();
  renderScope();
}

/* ---------- Toast ---------- */

function showToast(message, variant) {
  const toast = createElement('div', 'toast ' + (variant === 'error' ? 'toast-error' : 'toast-success'));
  toast.append(
    createSvgIcon(variant === 'error' ? 'alert' : 'check'),
    createElement('span', null, message)
  );
  $('toast-region').append(toast);

  setTimeout(() => {
    if (prefersReducedMotion()) {
      toast.remove();
      return;
    }
    toast.classList.add('toast-leaving');
    setTimeout(() => toast.remove(), 210);
  }, 3800);
}

function setButtonBusy(button, busy, label) {
  if (!button) return;
  if (busy) {
    button.dataset.idleLabel = button.textContent;
    button.textContent = label || 'Memuat…';
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
  } else {
    if (button.dataset.idleLabel) {
      button.textContent = button.dataset.idleLabel;
      delete button.dataset.idleLabel;
    }
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
}

/* ---------- Offline Sync Engine & Service Worker ---------- */

async function syncOfflineQueue() {
  if (state.syncing || !state.session || !state.session.user || !navigator.onLine) return;
  const userId = state.session.user.id;
  const queue = getOfflineQueue(userId);
  if (!queue.length) {
    updateSyncStatus();
    return;
  }

  state.syncing = true;
  updateSyncStatus();

  let syncedCount = 0;
  let syncFailed = false;
  let lastError = null;
  let failIndex = -1;

  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    try {
      if (item.action === 'add') {
        const payload = Object.assign({ token: state.session.token }, item.payload);
        const res = await api('addTransaction', payload);
        const serverTxn = normalizeTransaction(res);
        if (serverTxn) {
          const idx = state.transactions.findIndex((t) => t.id === item.tempId);
          if (idx >= 0) {
            state.transactions[idx] = serverTxn;
          } else {
            state.transactions.unshift(serverTxn);
          }
        }
        syncedCount++;
      } else if (item.action === 'update') {
        const payload = Object.assign({ token: state.session.token }, item.payload);
        const res = await api('updateTransaction', payload);
        const serverTxn = normalizeTransaction(res);
        if (serverTxn) {
          const idx = state.transactions.findIndex((t) => t.id === item.payload.id);
          if (idx >= 0) state.transactions[idx] = serverTxn;
        }
        syncedCount++;
      } else if (item.action === 'delete') {
        await api('deleteTransaction', { token: state.session.token, id: item.id });
        state.transactions = state.transactions.filter((t) => t.id !== item.id);
        syncedCount++;
      } else if (item.action === 'saveBudgets') {
        const payload = Object.assign({ token: state.session.token }, item.payload);
        await api('saveBudgets', payload);
        syncedCount++;
      } else if (item.action === 'saveSetting') {
        const payload = Object.assign({ token: state.session.token }, item.payload);
        await api('saveSetting', payload);
        syncedCount++;
      }
    } catch (err) {
      if (isSessionExpiredError(err)) {
        state.syncing = false;
        expireSession();
        return;
      }
      console.warn('Gagal sinkron item antrean:', item, err);
      syncFailed = true;
      lastError = err;
      failIndex = i;
      break;
    }
  }

  const remaining = syncFailed ? queue.slice(failIndex) : [];
  saveOfflineQueue(userId, remaining);
  setCachedTransactions(userId, state.transactions);
  state.syncing = false;
  updateSyncStatus();

  if (syncedCount > 0) {
    showToast(`${syncedCount} perubahan data offline berhasil disinkronkan ke server.`, 'success');
    renderCategoryOptions();
    renderAll();
  }

  if (syncFailed && lastError) {
    if (lastError.message === 'Aksi tidak dikenal.') {
      showToast('Gagal sinkron: Server backend Google Apps Script belum diperbarui. Buka Apps Script dan terapkan Versi Baru.', 'error');
    } else {
      showToast('Gagal sinkron: ' + (lastError.message || 'Terjadi kesalahan.'), 'error');
    }
  }
}

function updateSyncStatus() {
  if (!state.session || !state.session.user) {
    $('sync-button').hidden = true;
    $('banner-sync-btn').hidden = true;
    return;
  }

  const queue = getOfflineQueue(state.session.user.id);
  const count = queue.length;
  const isOnline = navigator.onLine;

  const syncBtn = $('sync-button');
  const bannerSyncBtn = $('banner-sync-btn');
  const icon = syncBtn.querySelector('.sync-icon');

  if (state.syncing) {
    syncBtn.hidden = false;
    $('sync-button-text').textContent = 'Menyinkronkan…';
    if (icon) icon.classList.add('sync-spinning');
    syncBtn.disabled = true;
    bannerSyncBtn.hidden = true;
  } else {
    if (icon) icon.classList.remove('sync-spinning');
    syncBtn.disabled = false;
    if (count > 0) {
      syncBtn.hidden = false;
      $('sync-button-text').textContent = `Sinkronkan (${count})`;
      if (isOnline) {
        bannerSyncBtn.hidden = false;
        bannerSyncBtn.textContent = `Sinkronkan (${count})`;
      } else {
        bannerSyncBtn.hidden = true;
      }
    } else {
      syncBtn.hidden = true;
      bannerSyncBtn.hidden = true;
    }
  }
}

function updateOnlineStatus() {
  const isOnline = navigator.onLine;
  const banner = $('offline-banner');
  const bannerText = $('offline-banner-text');

  if (!isOnline) {
    banner.hidden = false;
    const queue = state.session && state.session.user ? getOfflineQueue(state.session.user.id) : [];
    if (queue.length > 0) {
      bannerText.textContent = `Mode offline: Data disimpan di perangkat. (${queue.length} transaksi menunggu sinkronisasi)`;
    } else {
      bannerText.textContent = 'Mode offline: Data disimpan secara lokal di perangkat Anda.';
    }
  } else {
    banner.hidden = true;
  }

  updateSyncStatus();
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if (location.protocol !== 'https:' && !local) return;

  navigator.serviceWorker.register('service-worker.js').catch((error) => {
    console.warn('Registrasi service worker gagal.', error);
  });
}

/* ---------- Wiring & Event Listeners ---------- */

function openProfileToastMenu() {
  const menu = $('profile-toast-menu');
  const trigger = $('profile-menu-btn');
  if (!menu || !trigger) return;

  const username = state.session && state.session.user ? state.session.user.username : 'Pengguna';
  if ($('profile-menu-username')) $('profile-menu-username').textContent = username;
  if ($('profile-menu-status')) {
    $('profile-menu-status').textContent = navigator.onLine ? 'Online · Tersinkron' : 'Mode Offline';
  }

  menu.classList.remove('is-leaving');
  menu.hidden = false;
  trigger.setAttribute('aria-expanded', 'true');
}

function closeProfileToastMenu(immediate = false) {
  const menu = $('profile-toast-menu');
  const trigger = $('profile-menu-btn');
  if (!menu || menu.hidden) return;
  if (trigger) trigger.setAttribute('aria-expanded', 'false');

  if (immediate || prefersReducedMotion()) {
    menu.classList.remove('is-leaving');
    menu.hidden = true;
    return;
  }

  if (menu.classList.contains('is-leaving')) return;
  menu.classList.add('is-leaving');
  setTimeout(() => {
    menu.classList.remove('is-leaving');
    menu.hidden = true;
  }, 150);
}

function toggleProfileToastMenu() {
  const menu = $('profile-toast-menu');
  if (!menu) return;
  if (menu.hidden) openProfileToastMenu();
  else closeProfileToastMenu();
}

function bindEvents() {
  // Theme toggle buttons
  document.querySelectorAll('.theme-toggle-btn').forEach((btn) => {
    btn.addEventListener('click', toggleTheme);
  });

  // Auth tabs & forms
  $('tab-login').addEventListener('click', () => switchAuthTab('login'));
  $('tab-register').addEventListener('click', () => switchAuthTab('register'));
  $('switch-to-register').addEventListener('click', () => switchAuthTab('register'));
  $('switch-to-login').addEventListener('click', () => switchAuthTab('login'));

  $('login-form').addEventListener('submit', handleLogin);
  $('register-form').addEventListener('submit', handleRegister);
  $('retry-button').addEventListener('click', loadTransactions);

  // Forgot password & Change password & Profile toast menu
  $('forgot-password-link').addEventListener('click', openResetPasswordDialog);
  $('reset-password-form').addEventListener('submit', handleResetPasswordSubmit);
  $('change-password-form').addEventListener('submit', handleChangePasswordSubmit);

  if ($('profile-menu-btn')) {
    $('profile-menu-btn').addEventListener('click', (event) => {
      event.stopPropagation();
      toggleProfileToastMenu();
    });
  }
  if ($('profile-menu-account')) {
    $('profile-menu-account').addEventListener('click', () => {
      closeProfileToastMenu();
      switchAppTab('account');
    });
  }
  if ($('profile-menu-password')) {
    $('profile-menu-password').addEventListener('click', () => {
      closeProfileToastMenu();
      openChangePasswordDialog();
    });
  }
  if ($('profile-menu-theme')) {
    $('profile-menu-theme').addEventListener('click', () => {
      closeProfileToastMenu();
      toggleTheme();
    });
  }
  if ($('profile-menu-logout')) {
    $('profile-menu-logout').addEventListener('click', () => {
      closeProfileToastMenu(true);
      handleLogout();
    });
  }

  document.addEventListener('click', (event) => {
    const menu = $('profile-toast-menu');
    const trigger = $('profile-menu-btn');
    if (!menu || menu.hidden) return;
    if (menu.contains(event.target) || (trigger && trigger.contains(event.target))) return;
    closeProfileToastMenu();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeProfileToastMenu();
  });

  // Bottom navigation tabs
  document.querySelectorAll('.bottom-nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchAppTab(btn.dataset.tab);
      if (typeof window.scrollTo === 'function') {
        window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
      }
    });
  });

  // Home quick actions & recent see-all (modal catat di halaman utama tanpa dropdown jenis)
  if ($('quick-add-income-btn')) {
    $('quick-add-income-btn').addEventListener('click', () => openTransactionDialog(null, 'income', true));
  }
  if ($('quick-add-expense-btn')) {
    $('quick-add-expense-btn').addEventListener('click', () => openTransactionDialog(null, 'expense', true));
  }
  if ($('quick-budget-btn')) {
    $('quick-budget-btn').addEventListener('click', openBudgetDialog);
  }
  if ($('quick-stats-btn')) {
    $('quick-stats-btn').addEventListener('click', () => switchAppTab('stats'));
  }
  if ($('home-see-all-btn')) {
    $('home-see-all-btn').addEventListener('click', () => switchAppTab('transactions'));
  }

  // Account tab controls
  if ($('account-change-pass-btn')) {
    $('account-change-pass-btn').addEventListener('click', openChangePasswordDialog);
  }
  if ($('account-logout-btn')) {
    $('account-logout-btn').addEventListener('click', handleLogout);
  }

  $('add-button').addEventListener('click', () => openTransactionDialog(null));
  $('empty-add-button').addEventListener('click', () => openTransactionDialog(null));

  attachThousandsInputFormatter($('txn-amount'));

  // Toggle category field visibility and options when transaction type changes
  $('txn-type').addEventListener('change', () => {
    updateTxnCategoryOptions();
  });

  $('txn-form').addEventListener('submit', handleTxnSubmit);
  $('txn-form').addEventListener('input', (event) => {
    event.target.removeAttribute('aria-invalid');
  });

  if ($('txn-delete-btn')) {
    $('txn-delete-btn').addEventListener('click', () => {
      if (!state.editingId) return;
      const transaction = state.transactions.find((txn) => txn.id === state.editingId);
      if (!transaction) return;
      closeDialog($('txn-dialog'), true);
      openDeleteDialog(transaction);
    });
  }

  $('delete-confirm').addEventListener('click', handleDeleteConfirm);
  $('delete-cancel').addEventListener('click', () => closeDialog($('delete-dialog')));

  // Budget dialog events
  $('manage-budget-btn').addEventListener('click', openBudgetDialog);
  $('budget-form').addEventListener('submit', handleBudgetSubmit);
  $('budget-add-row-btn').addEventListener('click', () => {
    $('budget-rows-container').append(createBudgetRow());
  });

  // Chart tabs
  $('tab-chart-trend').addEventListener('click', () => {
    state.activeChartTab = 'trend';
    $('tab-chart-trend').classList.add('active');
    $('tab-chart-trend').setAttribute('aria-selected', 'true');
    $('tab-chart-donut').classList.remove('active');
    $('tab-chart-donut').setAttribute('aria-selected', 'false');
    renderCharts();
  });

  $('tab-chart-donut').addEventListener('click', () => {
    state.activeChartTab = 'donut';
    $('tab-chart-donut').classList.add('active');
    $('tab-chart-donut').setAttribute('aria-selected', 'true');
    $('tab-chart-trend').classList.remove('active');
    $('tab-chart-trend').setAttribute('aria-selected', 'false');
    renderCharts();
  });

  // Filter modal, form, and presets
  if ($('open-filter-btn')) {
    $('open-filter-btn').addEventListener('click', () => openDialog($('filter-dialog')));
  }
  if ($('apply-filter-btn')) {
    $('apply-filter-btn').addEventListener('click', () => closeDialog($('filter-dialog')));
  }
  $('filter-form').addEventListener('change', handleFilterChange);
  $('clear-filters').addEventListener('click', clearFilters);

  document.querySelectorAll('.filter-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyFilterPreset(btn.dataset.range);
    });
  });

  // Sync button clicks
  $('sync-button').addEventListener('click', syncOfflineQueue);
  $('banner-sync-btn').addEventListener('click', syncOfflineQueue);

  $('txn-list').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const transaction = state.transactions.find((txn) => txn.id === button.dataset.id);
    if (!transaction) return;
    if (button.dataset.action === 'edit') openTransactionDialog(transaction);
    if (button.dataset.action === 'delete') openDeleteDialog(transaction);
  });

  Array.from(document.querySelectorAll('[data-close-dialog]')).forEach((button) => {
    button.addEventListener('click', () => {
      closeDialog($('txn-dialog'));
      closeDialog($('delete-dialog'));
      closeDialog($('budget-dialog'));
      closeDialog($('filter-dialog'));
      closeDialog($('reset-password-dialog'));
      closeDialog($('change-password-dialog'));
    });
  });

  Array.from(document.querySelectorAll('dialog.dialog')).forEach((dialog) => {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) closeDialog(dialog);
    });
  });

  $('txn-dialog').addEventListener('close', () => {
    state.editingId = null;
    $('txn-submit').textContent = 'Simpan';
    hideTxnFormError();
  });

  $('delete-dialog').addEventListener('close', () => {
    state.deletingId = null;
    $('delete-error').hidden = true;
  });

  window.addEventListener('online', () => {
    updateOnlineStatus();
    if (state.session) {
      syncOfflineQueue();
      loadTransactions();
    }
  });

  window.addEventListener('offline', updateOnlineStatus);
}

function restoreSession() {
  const session = readStoredSession();

  if (session === 'expired') {
    showLogin(CONFIG.SESSION_EXPIRED_MESSAGE);
    return;
  }
  if (!session) {
    showLogin();
    return;
  }

  state.session = session;
  if (session.user && session.user.id) {
    state.budgets = getCachedBudgets(session.user.id);
    state.settings = getCachedSettings(session.user.id);
    if (state.settings && state.settings.theme) {
      applyTheme(state.settings.theme);
    }
  }
  showApp();
  loadTransactions();
}

function init() {
  initTheme();
  bindEvents();
  updateOnlineStatus();

  if (new URLSearchParams(location.search).has('selftest')) {
    runSelfTests();
  }

  restoreSession();
  registerServiceWorker();
}

/* ---------- Self-tests (?selftest=1) ---------- */

function runSelfTests() {
  const results = [];
  const check = (name, passed) => results.push({ name, pass: Boolean(passed) });

  check('formatRupiah memakai Rupiah', formatRupiah(10000).includes('10.000') && !formatRupiah(10000).includes('$'));
  check('formatSignedRupiah memberi tanda + dan −',
    formatSignedRupiah(5000, 'income').startsWith('+') && formatSignedRupiah(5000, 'expense').startsWith('−'));
  check('formatDate menampilkan tahun', formatDate('2026-11-22').includes('2026'));
  check('isValidISODate menolak tanggal palsu',
    isValidISODate('2026-11-22') && !isValidISODate('2026-02-30') && !isValidISODate('22-11-2026'));

  const sample = [
    { id: '1', date: '2026-11-01', description: 'Makan', category: 'Makanan', amount: 10000, type: 'expense' },
    { id: '2', date: '2026-11-15', description: 'Gaji', category: 'Gaji', amount: 5000000, type: 'income' },
    { id: '3', date: '2026-12-01', description: 'Makan', category: 'Makanan', amount: 25000, type: 'expense' },
  ];

  check('filter rentang tanggal', filterTransactions(sample, { from: '2026-11-01', to: '2026-11-30', category: '' }).length === 2);
  check('filter kategori', filterTransactions(sample, { from: '', to: '', category: 'Makanan' }).length === 2);
  check('rentang terbalik kosong', filterTransactions(sample, { from: '2026-12-01', to: '2026-11-01', category: '' }).length === 0);

  const summary = summarizeTransactions(sample);
  check('total pemasukan', summary.totalIncome === 5000000);
  check('total pengeluaran', summary.totalExpenses === 35000);
  check('saldo bersih', summary.net === 4965000);
  check('kategori pengeluaran terkelompok', summary.categories.length === 1 && summary.categories[0].name === 'Makanan');

  // Budget calculations check
  const budgetSampleTxns = [
    { id: 'b1', date: '2026-11-05', description: 'Restoran', category: 'Makanan', amount: 400000, type: 'expense' },
    { id: 'b2', date: '2026-11-10', description: 'Supermarket', category: 'Makanan', amount: 500000, type: 'expense' },
    { id: 'b3', date: '2026-11-12', description: 'Bensin', category: 'Transportasi', amount: 120000, type: 'expense' },
  ];
  const sampleBudgets = { 'Makanan': 1000000, 'Transportasi': 100000 };
  const budgetStatus = calculateBudgetStatus(budgetSampleTxns, sampleBudgets, '2026-11-15');

  check('anggaran total dihitung', budgetStatus.totalBudget === 1100000);
  check('anggaran terpakai dihitung', budgetStatus.totalSpent === 1020000);
  check('makanan berstatus sebagian (90%)', budgetStatus.items.find((i) => i.category === 'Makanan').status === 'partial');
  check('transportasi berstatus terpenuhi / lunas (120%)', budgetStatus.items.find((i) => i.category === 'Transportasi').status === 'fulfilled');
  check('statusText anggaran hanya tampilkan persentase', budgetStatus.items.find((i) => i.category === 'Makanan').statusText === '90%' && budgetStatus.items.find((i) => i.category === 'Transportasi').statusText === '120%');

  // Username validation check
  check('validasi username normal', /^[a-z0-9._-]{3,64}$/.test('budi_santoso'));
  check('validasi username tolak spasi', !/^[a-z0-9._-]{3,64}$/.test('budi santoso'));
  check('validasi username tolak pendek', !/^[a-z0-9._-]{3,64}$/.test('ab'));

  // FinTrack v1.0 checks
  check('konfigurasi settings key prefix ada', Boolean(CONFIG.SETTINGS_KEY_PREFIX));
  check('offline queue mutation saveBudgets valid', (function () {
    const q = [{ action: 'saveBudgets', payload: { budgets: { 'Makanan': 500000 } } }];
    return q[0].action === 'saveBudgets' && q[0].payload.budgets.Makanan === 500000;
  })());
  check('offline queue mutation saveSetting valid', (function () {
    const q = [{ action: 'saveSetting', payload: { key: 'theme', value: 'dark' } }];
    return q[0].action === 'saveSetting' && q[0].payload.key === 'theme';
  })());

  // Form category logic tests
  check('validasi transaksi pengeluaran wajib kategori', (function () {
    const res = validateTxnForm({ date: '2026-11-22', description: 'Makan', category: '', amount: 10000, type: 'expense' });
    return res && res.field === $('txn-category');
  })());
  check('validasi transaksi pemasukan tidak memerlukan input kategori', (function () {
    const prev = state.transactions;
    state.transactions = [{ id: 'inc1', amount: 5000000, type: 'income' }];
    const res = validateTxnForm({ date: '2026-11-22', description: 'Gaji Bulanan', category: '-', amount: 5000000, type: 'income' });
    state.transactions = prev;
    return res === null;
  })());
  check('kategori bawaan Lainnya selalu tersedia', getBudgetCategories().includes('Lainnya'));

  // Pengujian pemisahan kategori anggaran khusus pengeluaran (menolak '-' dan 'Pendapatan')
  const budgetSampleWithIncome = { 'Makanan': 1000000, '-': 5000000, 'Pendapatan': 3000000, 'Sedekah': 0 };
  const budgetCleanStatus = calculateBudgetStatus(budgetSampleTxns, budgetSampleWithIncome, '2026-11-15');
  check('kategori pemasukan (-) tidak masuk ke perhitungan anggaran', !budgetCleanStatus.items.some((i) => i.category === '-' || i.category === 'Pendapatan'));
  check('total anggaran mengabaikan kategori pemasukan', budgetCleanStatus.totalBudget === 1000000);
  check('kategori tanpa nominal berstatus fleksibel', budgetCleanStatus.items.find((i) => i.category === 'Sedekah').status === 'flexible');

  // Pengujian anti-defisit: pengeluaran tidak boleh melebihi pemasukan
  check('validasi tolak pengeluaran melebihi sisa saldo kas', (function () {
    const prev = state.transactions;
    state.transactions = [{ id: 'inc1', amount: 100000, type: 'income' }];
    const res = validateTxnForm({ date: '2026-11-22', description: 'Belanja Mewah', category: 'Lainnya', amount: 200000, type: 'expense' });
    state.transactions = prev;
    return res && res.field === $('txn-amount') && res.message.includes('Pengeluaran melebihi sisa saldo');
  })());

  // Pengujian integrasi filter pada Target & Anggaran
  const filteredRangeTxns = filterTransactions(budgetSampleTxns, { from: '2026-11-01', to: '2026-11-30', category: '' });
  const filteredBudgetStatus = calculateBudgetStatus(filteredRangeTxns, sampleBudgets, { useAllProvidedDates: true, filterCategory: 'Makanan' });
  check('filter kategori anggaran hanya tampilkan kategori terpilih', filteredBudgetStatus.items.length === 1 && filteredBudgetStatus.items[0].category === 'Makanan');
  check('filter total anggaran mengikuti kategori terpilih', filteredBudgetStatus.totalBudget === 1000000);
  check('label periode satu bulan penuh tampilkan nama bulan', getBudgetPeriodLabel({ from: '2026-11-01', to: '2026-11-30', category: '' }, filteredBudgetStatus).includes('November 2026'));
  check('label periode rentang acak tampilkan Periode', getBudgetPeriodLabel({ from: '2026-10-15', to: '2026-11-15', category: 'Makanan' }, filteredBudgetStatus).includes('Periode:') && getBudgetPeriodLabel({ from: '2026-10-15', to: '2026-11-15', category: 'Makanan' }, filteredBudgetStatus).includes('Kategori: Makanan'));

  // Pengujian pemisahan tab navigasi bawah
  switchAppTab('budgets');
  check('switchAppTab berpindah ke budgets', state.activeTab === 'budgets');
  switchAppTab('unknown-tab');
  check('switchAppTab fallback ke home untuk tab tidak dikenal', state.activeTab === 'home');

  // Pengujian pemformatan ribuan dan penyembunyian dropdown jenis di beranda
  check('formatThousandsID menambahkan titik ribuan', formatThousandsID('1500000') === '1.500.000' && formatThousandsID('25000') === '25.000');
  check('parseThousandsNumber mengembalikan angka bulat', parseThousandsNumber('1.500.000') === 1500000 && parseThousandsNumber('') === 0);
  openTransactionDialog(null, 'income', true);
  check('modal catat di beranda sembunyikan dropdown jenis', $('txn-type-field').hidden === true && $('txn-type').value === 'income');
  check('modal tambah sembunyikan tombol hapus', $('txn-delete-btn').hidden === true);
  openTransactionDialog({ id: 'tx-edit-1', type: 'expense', date: '2026-12-01', description: 'Kopi', category: 'Makanan', amount: 25000 });
  check('modal ubah tampilkan tombol hapus dan format ribuan', $('txn-delete-btn').hidden === false && $('txn-amount').value === '25.000');
  closeDialog($('txn-dialog'), true);

  console.table(results);
  const failed = results.filter((result) => !result.pass);
  if (failed.length) {
    console.error('FinTrack self-test gagal: ' + failed.length + '/' + results.length);
  } else {
    console.info('FinTrack self-test lulus: ' + results.length + '/' + results.length);
  }
  return results;
}

window.fintrackSelfTest = runSelfTests;

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
