(function () {
  'use strict';
  const KN = window.KeloNote || {};
  const APP_VERSION = KN.APP_VERSION || '1.0.0';
  const { I18N, MAX_MANIFEST_BYTES, NB_ICONS, SVG_ICONS, svgIcon, createDefaultWorkspace } = KN;
  const {
    TASK_LINE_RE, escapeHtml, escapeRegex, stripInlineDataImages,
    sanitizeFilename, escapeYamlStr, unescapeYamlStr, formatNoteMarkdown,
    parseFrontmatter, normalizeTags, splitTableRow, isTableStart, isHrLine,
    matchFenceStart, isFenceClose, renderInline, renderMarkdown,
    splitMarkdownBlocks, toggleTaskCheckboxInMarkdown, computeNoteMetrics,
    extractCleanSnippet
  } = KN.markdown;
  const {
    fmtTime, fmtBytes, formatTimestampTag, compileHighlightRegex, highlightText,
    copyTextToClipboard, triggerDownload, countNewlinesBefore, fastTextHash, cssEsc,
    compressImageToDataUrl, validateWebdavConfig, stripMarkdownToPlainText,
    buildExportHtmlDocument, parseMarkdownFileToNote
  } = KN.utils;
  const { createFindReplaceController, createContextMenuController } = KN;

const STORAGE_KEY = 'kelonote_workspace_v1';
const WEBDAV_KEY = 'kelonote_webdav_cfg_v1';
const WEBDAV_SIM_KEY = 'kelonote_webdav_sim_snaps_v1';
const THEME_KEY = 'kelonote_theme_v1';
const LANG_KEY = 'kelonote_lang_v1';
const PREFS_KEY = 'kelonote_ui_prefs_v1';


const IS_TAURI = Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);

function tauriInvoke(cmd, args) {
  if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
    return window.__TAURI__.core.invoke(cmd, args);
  }
  if (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke) {
    return window.__TAURI_INTERNALS__.invoke(cmd, args);
  }
  return Promise.reject(new Error('Tauri runtime not available'));
}

const $ = id => document.getElementById(id);
const nowMs = () => Date.now();
const uid = () => 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);



async function withBusy(btn, busyLabel, fn) {
  if (!btn || btn.disabled) return;
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.style.opacity = '0.65';
  btn.textContent = busyLabel;
  try { return await fn(); }
  finally {
    if (!btn.isConnected) return;
    btn.disabled = false;
    btn.style.opacity = '';
    btn.innerHTML = orig;
    if (btn.dataset && btn.dataset.i18n) btn.textContent = t(btn.dataset.i18n);
    else btn.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  }
}




function showToast(msg, type = 'info', action = null) {
  const box = $('toastBox');
  while (box.children.length >= 4) box.firstElementChild.remove();
  const el = document.createElement('div');
  el.className = 'toast-item';
  el.style.background = type === 'error' ? '#dc2626' : type === 'success' ? '#2563eb' : '#3b82f6';
  const span = document.createElement('span');
  span.textContent = msg;
  el.appendChild(span);
  if (action && action.label && typeof action.onClick === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      el.remove();
      action.onClick();
    });
    el.appendChild(btn);
  }
  box.appendChild(el);
  const ttl = action ? 4500 : 2600;
  setTimeout(() => {
    if (!el.isConnected) return;
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 260);
  }, ttl);
}


const state = {
  notebooks: [],
  notes: [],
  filterType: 'all',
  filterValue: null,
  searchQuery: '',
  sortBy: 'updated',
  nbSortBy: 'title_asc',
  selectedNoteId: null,
  lang: 'zh',
  viewMode: 'split',
  defaultViewMode: 'split',
  showOutline: typeof window !== 'undefined' ? window.innerWidth >= 1180 : false,
  themeMode: 'light',
  editorFontSize: 14.5,
  editorLineHeight: 1.75,
  showLineNumbers: true,
  autoSaveMs: 300,
  closeToTray: false,
  collapsedNotebooks: new Set(),
  editingNotebookId: null,
  selectedNbIcon: '📁',
  confirmCallback: null,
  webdavConfig: {
    url: 'https://dav.jianguoyun.com/dav/',
    username: '',
    password: '',
    remote_dir: '/KeloNoteBackups'
  },
  webdavSnaps: [],
  portableInfo: { data_dir: '', is_portable: false }
};

// --- Debounced Persistence & Tauri SQLite Bridge ---
let saveTimer = null;
let previewTimer = null;
let previewRaf = null;
let scrollRaf = null;
let searchTimer = null;
let lastRenderedNoteId = null;
const pendingNotes = new Map();
let cachedWorkspaceBytes = 0;
let workspaceDirty = false;
let persistChain = Promise.resolve();
let lastPreviewKey = { body: null, readOnly: null };
let lastWysiwygKey = { body: null, readOnly: null };
const lpHtmlCache = new Map();
let wysiwygSyncTimer = null;
let wysiwygComposing = false;
let flushWysiwygPending = null;
let lpBlocks = [];
let lpHeadingBlockIndices = null;
let lpActiveIdx = -1;
let lpFocusOutTimer = null;
let syncWinMaxIconRef = null;
let editorLineMetrics = { key: '', heights: [], tops: [], padTop: 20 };
let activeEditorLineIdx = 0;
let currentHeadings = [];
let syncFindBarOnNoteChange = null;
let suppressScrollSyncUntil = 0;
let lastFocusedBeforeModal = null;
const LIST_PAGE_SIZE = 120;
let currentFilteredNotes = [];
let renderedListCount = 0;
const noteById = new Map();
const notebookById = new Map();
let remoteSearchQuery = '';
let remoteSearchIds = null;
let searchReqSeq = 0;
let cachedCollatorLang = '';
let cachedCollator = null;

function getCollator() {
  const lang = state.lang === 'en' ? 'en' : 'zh-CN';
  if (cachedCollator && cachedCollatorLang === lang) return cachedCollator;
  cachedCollatorLang = lang;
  cachedCollator = new Intl.Collator(lang, { numeric: true, sensitivity: 'base' });
  return cachedCollator;
}


const countLines = str => (str ? countNewlinesBefore(str, str.length) + 1 : 1);

function applyThemeMode(mode) {
  state.themeMode = ['light', 'dark', 'system'].includes(mode) ? mode : 'light';
  const preferDark = typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const isDark = state.themeMode === 'dark' || (state.themeMode === 'system' && preferDark);
  document.documentElement.classList.toggle('dark', isDark);
  return isDark;
}

function resetSearchState() {
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
  searchReqSeq++;
  remoteSearchIds = null;
  remoteSearchQuery = '';
  state.searchQuery = '';
  const si = $('searchInput');
  if (si) si.value = '';
  const cs = $('btnClearSearch');
  if (cs) cs.classList.add('hidden');
}

function rebuildIndexes() {
  noteById.clear();
  for (const n of state.notes) noteById.set(n.id, n);
  notebookById.clear();
  for (const nb of state.notebooks) notebookById.set(nb.id, nb);
}



function t(key, vars) {
  const dict = I18N[state.lang] || I18N.zh;
  let str = dict[key] !== undefined ? dict[key] : (I18N.zh[key] !== undefined ? I18N.zh[key] : key);
  if (vars) {
    for (const [k, v] of Object.entries(vars)) str = str.replaceAll(`{${k}}`, String(v));
  }
  return str;
}

function syncRuntimeBadge() {
  const slogan = $('brandSlogan');
  if (slogan && IS_TAURI && state.portableInfo && state.portableInfo.data_dir) {
    slogan.title = t('badge_data_dir_prefix') + state.portableInfo.data_dir;
  }
}

function applyI18n() {
  document.documentElement.lang = state.lang === 'en' ? 'en' : 'zh-CN';
  document.title = t('app_title');
  document.querySelectorAll('[data-i18n]').forEach(el => {
    el.textContent = t(el.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  });
  document.querySelectorAll('[data-i18n-title]').forEach(el => {
    const tip = t(el.dataset.i18nTitle);
    el.title = tip;
    if (el.hasAttribute('aria-label')) el.setAttribute('aria-label', tip);
  });

  syncRuntimeBadge();
  if (typeof syncWinMaxIconRef === 'function') syncWinMaxIconRef();
  lastPreviewKey = { body: null, readOnly: null };
  lastWysiwygKey = { body: null, readOnly: null };
  lpHtmlCache.clear();
  renderAll();
  if (!$('modalZip').classList.contains('hidden')) updateZipStatsBox();
  if (!$('modalWebdav').classList.contains('hidden')) {
    renderWebdavList();
    const notice = $('webdavModeNotice');
    if (notice) notice.innerHTML = IS_TAURI ? t('wd_notice_native') : t('wd_notice_preview');
  }
}

function buildPrefsSnapshot() {
  return {
    viewMode: state.viewMode,
    defaultViewMode: state.defaultViewMode,
    sortBy: state.sortBy,
    nbSortBy: state.nbSortBy,
    showOutline: state.showOutline,
    editorFontSize: state.editorFontSize,
    editorLineHeight: state.editorLineHeight,
    showLineNumbers: state.showLineNumbers,
    autoSaveMs: state.autoSaveMs,
    closeToTray: state.closeToTray,
    collapsedNotebooks: Array.from(state.collapsedNotebooks)
  };
}

function buildPortableSettingsPayload() {
  return {
    lang: state.lang,
    theme: state.themeMode || (document.documentElement.classList.contains('dark') ? 'dark' : 'light'),
    prefs: buildPrefsSnapshot(),
    webdavConfig: state.webdavConfig
  };
}

let settingsChain = Promise.resolve();
let settingsTimer = null;
let settingsDirty = false;
function flushPortableSettingsNow() {
  if (settingsTimer) { clearTimeout(settingsTimer); settingsTimer = null; }
  if (!IS_TAURI || !settingsDirty) return settingsChain;
  settingsDirty = false;
  const payload = JSON.stringify(buildPortableSettingsPayload(), null, 2);
  const run = () => tauriInvoke('save_app_settings', { settingsJson: payload }).catch(() => {});
  settingsChain = settingsChain.then(run, run);
  return settingsChain;
}
function persistPortableSettings(immediate = false) {
  if (!IS_TAURI) return;
  settingsDirty = true;
  if (immediate) { flushPortableSettingsNow(); return; }
  if (settingsTimer) clearTimeout(settingsTimer);
  settingsTimer = setTimeout(flushPortableSettingsNow, 180);
}

function getEditorLineHeightPx() {
  return Math.max(18, Math.round(state.editorFontSize * state.editorLineHeight));
}

function applyTypographyPrefs() {
  const lhPx = getEditorLineHeightPx();
  document.documentElement.style.setProperty('--editor-font-size', state.editorFontSize + 'px');
  document.documentElement.style.setProperty('--editor-line-height', String(state.editorLineHeight));
  document.documentElement.style.setProperty('--editor-line-height-px', lhPx + 'px');
  document.body.classList.toggle('hide-line-numbers', !state.showLineNumbers);
  editorLineMetrics.key = '';
  if (typeof updateEditorGutter === 'function') updateEditorGutter(true);
}

function saveUiPrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(buildPrefsSnapshot()));
  } catch (_) {}
  persistPortableSettings();
}

function estimateWorkspaceBytes() {
  let bytes = 64;
  for (const nb of state.notebooks) bytes += (nb.title ? nb.title.length * 2 : 0) + 96;
  for (const n of state.notes) bytes += ((n.title ? n.title.length : 0) + (n.body ? n.body.length : 0)) * 2 + 160;
  return bytes;
}

async function refreshStorageBytes() {
  if (IS_TAURI) {
    try {
      const dbBytes = await tauriInvoke('get_db_size');
      cachedWorkspaceBytes = (typeof dbBytes === 'number' && dbBytes > 0) ? dbBytes : estimateWorkspaceBytes();
    } catch (_) {
      cachedWorkspaceBytes = estimateWorkspaceBytes();
    }
  } else {
    cachedWorkspaceBytes = estimateWorkspaceBytes();
  }
  return cachedWorkspaceBytes;
}

function flushPersistNow() {
  if (typeof flushWysiwygPending === 'function') flushWysiwygPending();
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  const run = async () => {
    if (IS_TAURI) {
      if (pendingNotes.size) {
        const batch = Array.from(pendingNotes.values());
        pendingNotes.clear();
        remoteSearchIds = null;
        remoteSearchQuery = '';
        try {
          if (batch.length === 1) {
            await tauriInvoke('save_note', { note: batch[0] });
          } else {
            await tauriInvoke('save_notes_batch', { notes: batch });
          }
        } catch (err) {
          for (const n of batch) {
            if (!pendingNotes.has(n.id)) pendingNotes.set(n.id, n);
          }
          showToast(t('err_autosave', { err }), 'error');
        }
      }
    } else if (workspaceDirty || pendingNotes.size || cachedWorkspaceBytes === 0) {
      pendingNotes.clear();
      const serialized = JSON.stringify({ notebooks: state.notebooks, notes: state.notes });
      cachedWorkspaceBytes = typeof Blob !== 'undefined' ? new Blob([serialized]).size : serialized.length * 2;
      try {
        localStorage.setItem(STORAGE_KEY, serialized);
        workspaceDirty = false;
      } catch (_) {
        showToast(t('err_ls_full'), 'error');
      }
    }
    const sel = getSelectedNote();
    if (sel && $('statUpdated') && !pendingNotes.has(sel.id) && (IS_TAURI || !workspaceDirty)) {
      $('statUpdated').textContent = t('stat_updated', { time: fmtTime(sel.updated_at) });
    }
  };
  persistChain = persistChain.then(run, run);
  return persistChain;
}

function flushPersistOnUnload() {
  if (typeof flushWysiwygPending === 'function') flushWysiwygPending();
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (!IS_TAURI) {
    if (!workspaceDirty && !pendingNotes.size) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ notebooks: state.notebooks, notes: state.notes }));
      workspaceDirty = false;
    } catch (_) {}
    pendingNotes.clear();
    return;
  }
  if (settingsDirty) flushPortableSettingsNow();
  if (pendingNotes.size) flushPersistNow();
}

function schedulePersist(noteChanged) {
  workspaceDirty = true;
  if (noteChanged) pendingNotes.set(noteChanged.id, noteChanged);
  if ($('statUpdated')) $('statUpdated').textContent = t('stat_saving');
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { flushPersistNow(); }, state.autoSaveMs || 300);
}

function persistImmediate(tauriAction) {
  workspaceDirty = true;
  const hasAction = IS_TAURI && typeof tauriAction === 'function';
  flushPersistNow();
  if (hasAction) {
    const runAction = async () => {
      try {
        await tauriAction();
      } catch (err) {
        showToast(t('err_db_sync', { err }), 'error');
      }
    };
    persistChain = persistChain.then(runAction, runAction);
  }
  return persistChain;
}

function saveNoteImmediate(note) {
  if (!note) return persistChain;
  if (typeof flushWysiwygPending === 'function') flushWysiwygPending();
  pendingNotes.delete(note.id);
  remoteSearchIds = null;
  remoteSearchQuery = '';
  return persistImmediate(async () => {
    try {
      await tauriInvoke('save_note', { note });
      if (state.selectedNoteId === note.id && $('statUpdated') && !pendingNotes.has(note.id)) {
        $('statUpdated').textContent = t('stat_updated', { time: fmtTime(note.updated_at) });
      }
    } catch (err) {
      if (!pendingNotes.has(note.id)) pendingNotes.set(note.id, note);
      throw err;
    }
  });
}

async function initWorkspace() {
  try {
    const wd = localStorage.getItem(WEBDAV_KEY);
    if (wd) state.webdavConfig = Object.assign(state.webdavConfig, JSON.parse(wd));
  } catch (_) {}
  if (!IS_TAURI) {
    try {
      const snaps = localStorage.getItem(WEBDAV_SIM_KEY);
      if (snaps) state.webdavSnaps = JSON.parse(snaps);
    } catch (_) {}
  }
  try {
    const savedLang = localStorage.getItem(LANG_KEY);
    if (savedLang === 'en' || savedLang === 'zh') state.lang = savedLang;
  } catch (_) {}
  try {
    const savedTheme = localStorage.getItem(THEME_KEY);
    if (savedTheme) applyThemeMode(savedTheme);
  } catch (_) {}
  const applyLoadedPrefs = (prefs) => {
    if (!prefs || typeof prefs !== 'object') return;
    const normMode = m => (m === 'preview' ? 'wysiwyg' : (['edit', 'split', 'wysiwyg'].includes(m) ? m : null));
    const resolvedMode = normMode(prefs.defaultViewMode) || normMode(prefs.viewMode);
    if (resolvedMode) {
      state.defaultViewMode = resolvedMode;
      state.viewMode = resolvedMode;
    }
    if (['updated', 'created', 'title'].includes(prefs.sortBy)) {
      state.sortBy = prefs.sortBy;
      $('sortSelect').value = prefs.sortBy;
    }
    if (['title_asc', 'title_desc', 'created', 'updated'].includes(prefs.nbSortBy)) {
      state.nbSortBy = prefs.nbSortBy;
      $('nbSortSelect').value = prefs.nbSortBy;
    }
    if (typeof prefs.showOutline === 'boolean') state.showOutline = prefs.showOutline;
    if ([13, 14.5, 16, 18].includes(Number(prefs.editorFontSize))) state.editorFontSize = Number(prefs.editorFontSize);
    if ([1.55, 1.75, 1.95].includes(Number(prefs.editorLineHeight))) state.editorLineHeight = Number(prefs.editorLineHeight);
    if (typeof prefs.showLineNumbers === 'boolean') state.showLineNumbers = prefs.showLineNumbers;
    if ([300, 800, 2000].includes(Number(prefs.autoSaveMs))) state.autoSaveMs = Number(prefs.autoSaveMs);
    if (typeof prefs.closeToTray === 'boolean') state.closeToTray = prefs.closeToTray;
    if (Array.isArray(prefs.collapsedNotebooks)) state.collapsedNotebooks = new Set(prefs.collapsedNotebooks);
  };
  try {
    applyLoadedPrefs(JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'));
  } catch (_) {}

  let loaded = false;
  if (IS_TAURI) {
    const [pInfoRes, cfgRes, snapRes] = await Promise.allSettled([
      tauriInvoke('get_portable_info'),
      tauriInvoke('load_app_settings'),
      tauriInvoke('get_workspace')
    ]);
    if (pInfoRes.status === 'fulfilled' && pInfoRes.value && typeof pInfoRes.value.data_dir === 'string') {
      state.portableInfo = pInfoRes.value;
      syncRuntimeBadge();
    }
    if (cfgRes.status === 'fulfilled') {
      try {
        const parsed = JSON.parse(cfgRes.value || '{}');
        const hasPortableCfg = parsed && (parsed.lang || parsed.theme || parsed.prefs || parsed.webdavConfig);
        if (hasPortableCfg) {
          if (parsed.lang === 'en' || parsed.lang === 'zh') state.lang = parsed.lang;
          if (parsed.theme) applyThemeMode(parsed.theme);
          if (parsed.prefs) applyLoadedPrefs(parsed.prefs);
          if (parsed.webdavConfig && typeof parsed.webdavConfig === 'object') {
            state.webdavConfig = Object.assign(state.webdavConfig, parsed.webdavConfig);
          }
        } else {
          // 首次以绿色模式启动时，将已有偏好写入 data/settings.json，重装系统不丢失
          persistPortableSettings();
        }
        try { localStorage.removeItem(WEBDAV_KEY); } catch (_) {}
      } catch (_) {}
    }
    if (snapRes.status === 'fulfilled') {
      const snap = snapRes.value;
      if (snap && Array.isArray(snap.notebooks) && snap.notebooks.length) {
        state.notebooks = snap.notebooks;
        state.notes = snap.notes || [];
        loaded = true;
      }
    } else {
      showToast(t('err_db_load', { err: snapRes.reason }), 'error');
    }
  }
  applyTypographyPrefs();
  $('btnThemeToggle').innerHTML = document.documentElement.classList.contains('dark') ? svgIcon('sun') : svgIcon('moon');

  if (!loaded) {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.notebooks) && Array.isArray(parsed.notes) && parsed.notebooks.length) {
          state.notebooks = parsed.notebooks;
          state.notes = parsed.notes;
          loaded = true;
          if (IS_TAURI) {
            await tauriInvoke('import_snapshot', {
              snapshot: { version: APP_VERSION, exported_at: nowMs(), notebooks: state.notebooks, notes: state.notes }
            }).catch(() => {});
          }
        }
      }
    } catch (_) {}
  }

  if (!loaded) {
    const def = createDefaultWorkspace(state.lang);
    state.notebooks = def.notebooks;
    state.notes = def.notes;
    if (IS_TAURI) {
      await tauriInvoke('import_snapshot', {
        snapshot: { version: APP_VERSION, exported_at: nowMs(), notebooks: def.notebooks, notes: def.notes }
      }).catch(() => {});
    }
  }

  sanitizeWorkspaceState();
  const first = state.notes.find(n => !n.is_trashed) || state.notes[0];
  state.selectedNoteId = first ? first.id : null;
  await flushPersistNow();
  applyI18n();
}


function renderNotebookOptionsHtml(notebooks, excludedIds = null) {
  const { flat } = buildNotebookTree(notebooks, excludedIds);
  return flat.map(({ nb, depth }) => {
    const prefix = depth > 0 ? '　'.repeat(Math.min(depth, 4)) + '└ ' : '';
    return `<option value="${escapeHtml(nb.id)}">${prefix}${escapeHtml(nb.icon || '📁')} ${escapeHtml(nb.title)}</option>`;
  }).join('');
}

function sanitizeWorkspaceState() {
  const cleanNbs = [];
  const validNbIds = new Set();
  for (const nb of state.notebooks) {
    if (!nb || typeof nb.id !== 'string' || !nb.id.trim()) continue;
    if (validNbIds.has(nb.id)) continue;
    validNbIds.add(nb.id);
    cleanNbs.push({
      ...nb,
      title: (typeof nb.title === 'string' && nb.title.trim()) ? nb.title : t('untitled_nb'),
      icon: nb.icon || '📁',
      parent_id: nb.parent_id || null
    });
  }
  if (!cleanNbs.length) {
    const now = nowMs();
    cleanNbs.push({ id: 'nb-default', title: t('default_nb'), parent_id: null, icon: '📁', created_at: now, updated_at: now });
    validNbIds.add('nb-default');
  }
  const parentMap = new Map(cleanNbs.map(n => [n.id, n.parent_id]));
  for (const nb of cleanNbs) {
    if (!nb.parent_id || nb.parent_id === nb.id || !validNbIds.has(nb.parent_id)) {
      nb.parent_id = null;
      parentMap.set(nb.id, null);
      continue;
    }
    const seen = new Set([nb.id]);
    let cur = nb.parent_id;
    while (cur) {
      if (seen.has(cur)) { nb.parent_id = null; parentMap.set(nb.id, null); break; }
      seen.add(cur);
      cur = parentMap.get(cur) || null;
    }
  }
  state.notebooks = cleanNbs;
  for (const cid of Array.from(state.collapsedNotebooks)) {
    if (!validNbIds.has(cid)) state.collapsedNotebooks.delete(cid);
  }
  const fallbackNbId = cleanNbs[0].id;
  const now = nowMs();
  const seenNoteIds = new Set();
  const cleanNotes = [];
  for (const n of state.notes) {
    if (!n || typeof n.id !== 'string' || !n.id.trim() || seenNoteIds.has(n.id)) continue;
    seenNoteIds.add(n.id);
    const cleanTags = normalizeTags(n.tags);
    const createdAt = Number(n.created_at);
    const updatedAt = Number(n.updated_at);
    cleanNotes.push({
      ...n,
      notebook_id: validNbIds.has(n.notebook_id) ? n.notebook_id : fallbackNbId,
      title: typeof n.title === 'string' ? n.title : '',
      body: typeof n.body === 'string' ? n.body : '',
      is_todo: Boolean(n.is_todo),
      todo_completed: Boolean(n.todo_completed),
      is_pinned: Boolean(n.is_pinned),
      is_trashed: Boolean(n.is_trashed),
      tags: cleanTags,
      created_at: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : now,
      updated_at: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : now
    });
  }
  state.notes = cleanNotes;
  rebuildIndexes();
}

async function applyRestoredSnapshot(snap, options = {}) {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
  if (previewRaf) { cancelAnimationFrame(previewRaf); previewRaf = null; }
  pendingNotes.clear();
  if (options.replaceAll) {
    state.notebooks = Array.isArray(snap.notebooks) ? snap.notebooks : [];
    state.notes = Array.isArray(snap.notes) ? snap.notes : [];
  } else {
    const nbMap = new Map(state.notebooks.map(n => [n.id, n]));
    for (const nb of (snap.notebooks || [])) { if (nb && nb.id) nbMap.set(nb.id, nb); }
    state.notebooks = Array.from(nbMap.values());

    const noteMap = new Map(state.notes.map(n => [n.id, n]));
    for (const note of (snap.notes || [])) { if (note && note.id) noteMap.set(note.id, note); }
    state.notes = Array.from(noteMap.values());
  }
  sanitizeWorkspaceState();
  remoteSearchIds = null;
  remoteSearchQuery = '';
  lastRenderedNoteId = null;
  lpActiveIdx = -1;
  lpHeadingBlockIndices = null;
  lpHtmlCache.clear();
  collapsedOutlineIdxs.clear();
  lastOutlineSig = '';
  activeOutlineIdx = 0;
  editorLineMetrics.key = '';
  lastPreviewKey = { body: null, readOnly: null };
  lastWysiwygKey = { body: null, readOnly: null };
  if (typeof syncFindBarOnNoteChange === 'function') syncFindBarOnNoteChange(false);
  if (state.filterType === 'notebook' && !notebookById.has(state.filterValue)) {
    state.filterType = 'all';
    state.filterValue = null;
  }
  if (!noteById.has(state.selectedNoteId)) {
    const first = state.notes.find(n => !n.is_trashed) || state.notes[0];
    state.selectedNoteId = first ? first.id : null;
  }
  if (options.skipTauriImport) {
    await flushPersistNow();
  } else {
    await persistImmediate(() => tauriInvoke('import_snapshot', {
      snapshot: { version: APP_VERSION, exported_at: nowMs(), notebooks: state.notebooks, notes: state.notes }
    }));
  }
  refreshStorageBytes().then(() => {
    if (!$('modalZip').classList.contains('hidden')) updateZipStatsBox();
  });
  renderAll();
}


// --- Filtering & Rendering ---
const noteSearchCache = new WeakMap();
function getNoteSearchIndex(n) {
  const title = n.title || '';
  const body = n.body || '';
  const tagsJoined = (n.tags && n.tags.length) ? n.tags.join(' ') : '';
  let entry = noteSearchCache.get(n);
  if (!entry || entry.title !== title || entry.body !== body || entry.tagsJoined !== tagsJoined) {
    entry = {
      title,
      body,
      tagsJoined,
      titleL: title.toLowerCase(),
      tagsL: tagsJoined.toLowerCase(),
      bodyL: null
    };
    noteSearchCache.set(n, entry);
  }
  return entry;
}

function getFilteredNotes() {
  const trimmedQuery = state.searchQuery.trim();
  const tokens = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 16);
  const useRemoteIds = Boolean(
    IS_TAURI && state.filterType !== 'trash' && tokens.length && remoteSearchIds && remoteSearchQuery === trimmedQuery
  );
  const activeNotebookScope = (state.filterType === 'notebook' && state.filterValue && state.collapsedNotebooks.has(state.filterValue))
    ? getDescendantNotebookIds(state.filterValue)
    : null;
  const list = state.notes.filter(n => {
    if (state.filterType === 'trash') {
      if (!n.is_trashed) return false;
    } else {
      if (n.is_trashed) return false;
      if (state.filterType === 'todo' && !n.is_todo) return false;
      if (state.filterType === 'pinned' && !n.is_pinned) return false;
      if (state.filterType === 'notebook' && !(activeNotebookScope ? activeNotebookScope.has(n.notebook_id) : n.notebook_id === state.filterValue)) return false;
      if (state.filterType === 'tag' && !(n.tags || []).includes(state.filterValue)) return false;
    }
    if (tokens.length) {
      if (useRemoteIds && !pendingNotes.has(n.id)) {
        return remoteSearchIds.has(n.id);
      }
      const idx = getNoteSearchIndex(n);
      for (const tok of tokens) {
        if (idx.titleL.includes(tok) || idx.tagsL.includes(tok)) continue;
        if (idx.bodyL === null) {
          const rawBody = stripInlineDataImages(idx.body);
          idx.bodyL = rawBody.toLowerCase();
        }
        if (!idx.bodyL.includes(tok)) return false;
      }
    }
    return true;
  });

  const collator = state.sortBy === 'title' ? getCollator() : null;
  list.sort((a, b) => {
    if (a.is_pinned !== b.is_pinned) return a.is_pinned ? -1 : 1;
    if (collator) return collator.compare(a.title || '', b.title || '');
    if (state.sortBy === 'created') return (b.created_at || 0) - (a.created_at || 0);
    return (b.updated_at || 0) - (a.updated_at || 0);
  });
  return list;
}

const getSelectedNote = () => (state.selectedNoteId ? (noteById.get(state.selectedNoteId) || null) : null);

function getDescendantNotebookIds(rootId) {
  const childrenByParent = new Map();
  for (const nb of state.notebooks) {
    if (!nb.parent_id) continue;
    let list = childrenByParent.get(nb.parent_id);
    if (!list) { list = []; childrenByParent.set(nb.parent_id, list); }
    list.push(nb.id);
  }
  const result = new Set([rootId]);
  const queue = [rootId];
  for (let i = 0; i < queue.length; i++) {
    const kids = childrenByParent.get(queue[i]);
    if (!kids) continue;
    for (const kid of kids) {
      if (!result.has(kid)) {
        result.add(kid);
        queue.push(kid);
      }
    }
  }
  return result;
}

function sortNotebookSiblings(list) {
  const collator = getCollator();
  const mode = state.nbSortBy || 'title_asc';
  return list.sort((a, b) => {
    if (mode === 'title_desc') return collator.compare(b.title || '', a.title || '');
    if (mode === 'created') return (a.created_at || 0) - (b.created_at || 0);
    if (mode === 'updated') return (b.updated_at || 0) - (a.updated_at || 0);
    return collator.compare(a.title || '', b.title || '');
  });
}

function buildNotebookTree(notebooks, excludedIds = null, includeFlat = true) {
  const validIds = new Set(notebooks.map(nb => nb.id));
  const childrenMap = new Map();
  for (const nb of notebooks) {
    if (excludedIds && excludedIds.has(nb.id)) continue;
    const pid = (nb.parent_id && nb.parent_id !== nb.id && validIds.has(nb.parent_id) && !(excludedIds && excludedIds.has(nb.parent_id)))
      ? nb.parent_id
      : null;
    if (!childrenMap.has(pid)) childrenMap.set(pid, []);
    childrenMap.get(pid).push(nb);
  }
  for (const siblings of childrenMap.values()) sortNotebookSiblings(siblings);
  if (!includeFlat) return { childrenMap, flat: [] };
  const flat = [];
  const visited = new Set();
  const walk = (pid, depth) => {
    for (const nb of (childrenMap.get(pid) || [])) {
      if (visited.has(nb.id)) continue;
      visited.add(nb.id);
      const hasChildren = (childrenMap.get(nb.id) || []).length > 0;
      flat.push({ nb, depth, hasChildren });
      walk(nb.id, depth + 1);
    }
  };
  walk(null, 0);
  for (const nb of notebooks) {
    if (excludedIds && excludedIds.has(nb.id)) continue;
    if (!visited.has(nb.id)) {
      visited.add(nb.id);
      flat.push({ nb, depth: 0, hasChildren: (childrenMap.get(nb.id) || []).length > 0 });
    }
  }
  return { childrenMap, flat };
}

function renderSidebar() {
  const nbCounts = new Map();
  const tagCounts = new Map();
  let activeCount = 0;
  let todoOpen = 0;
  let pinnedCount = 0;
  let trashCount = 0;

  for (const n of state.notes) {
    if (n.is_trashed) { trashCount++; continue; }
    activeCount++;
    if (n.is_todo && !n.todo_completed) todoOpen++;
    if (n.is_pinned) pinnedCount++;
    nbCounts.set(n.notebook_id, (nbCounts.get(n.notebook_id) || 0) + 1);
    for (const t of (n.tags || [])) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
  }

  const quickItems = [
    { type: 'all', icon: 'layers', label: t('nav_all'), count: activeCount },
    { type: 'todo', icon: 'checkSquare', label: t('nav_todo'), count: todoOpen },
    { type: 'pinned', icon: 'star', label: t('nav_pinned'), count: pinnedCount },
    { type: 'trash', icon: 'trash', label: t('nav_trash'), count: trashCount }
  ];
  $('quickNavList').innerHTML = quickItems.map(it => `
    <div class="nav-item ${state.filterType === it.type ? 'active' : ''}" data-filter-type="${it.type}">
      <span class="nav-label">${svgIcon(it.icon, 'sm')}<span>${escapeHtml(it.label)}</span></span>
      <span class="badge-count">${it.count}</span>
    </div>
  `).join('');

  const { childrenMap } = buildNotebookTree(state.notebooks, null, false);
  const subtreeTotals = new Map();
  const calcSubtreeTotal = (id, seen = new Set()) => {
    if (subtreeTotals.has(id)) return subtreeTotals.get(id);
    if (seen.has(id)) return 0;
    seen.add(id);
    let sum = nbCounts.get(id) || 0;
    for (const child of (childrenMap.get(id) || [])) sum += calcSubtreeTotal(child.id, seen);
    subtreeTotals.set(id, sum);
    return sum;
  };
  for (const nb of state.notebooks) calcSubtreeTotal(nb.id);

  const visitedNb = new Set();
  const markSubtreeHidden = (pid) => {
    for (const child of (childrenMap.get(pid) || [])) {
      if (!visitedNb.has(child.id)) {
        visitedNb.add(child.id);
        markSubtreeHidden(child.id);
      }
    }
  };
  const renderBranch = (pid, depth) => {
    const siblings = (childrenMap.get(pid) || []).filter(nb => !visitedNb.has(nb.id));
    return siblings.map(nb => {
      if (visitedNb.has(nb.id)) return '';
      visitedNb.add(nb.id);
      const isActive = state.filterType === 'notebook' && state.filterValue === nb.id;
      const hasKids = (childrenMap.get(nb.id) || []).length > 0;
      const isCollapsed = hasKids && state.collapsedNotebooks.has(nb.id);
      if (isCollapsed) markSubtreeHidden(nb.id);
      const visDepth = Math.min(depth, 7);
      const displayCount = isCollapsed ? (subtreeTotals.get(nb.id) || 0) : (nbCounts.get(nb.id) || 0);
      const escId = escapeHtml(nb.id);
      const customIcon = (nb.icon && nb.icon !== '📁') ? `<span>${escapeHtml(nb.icon)}</span>` : '';
      const kidsHtml = (hasKids && !isCollapsed) ? `<div class="nb-children">${renderBranch(nb.id, depth + 1)}</div>` : '';
      return `
        <div class="nb-node">
          <div class="nav-item nb-tree-item ${isActive ? 'active' : ''}" data-depth="${visDepth}" data-nb-id="${escId}">
            <div class="nb-label-wrap">
              ${hasKids
                ? `<button type="button" class="nb-caret" data-toggle-nb="${escId}" title="${escapeHtml(isCollapsed ? t('tip_expand_nb') : t('tip_collapse_nb'))}" aria-label="${escapeHtml(isCollapsed ? t('tip_expand_nb') : t('tip_collapse_nb'))}">${svgIcon(isCollapsed ? 'chevronRight' : 'chevronDown', 'sm')}</button>`
                : '<span class="nb-caret-spacer" aria-hidden="true"></span>'}
              <span class="nav-label truncate">${customIcon}<span class="nb-title-text truncate">${escapeHtml(nb.title)}</span></span>
            </div>
            <div class="nb-actions">
              <span class="badge-count">${displayCount}</span>
            </div>
          </div>
          ${kidsHtml}
        </div>
      `;
    }).join('');
  };
  let nbHtml = renderBranch(null, 0);
  for (const nb of state.notebooks) {
    if (!visitedNb.has(nb.id)) nbHtml += renderBranch(nb.parent_id, 0);
  }
  $('notebookList').innerHTML = nbHtml;

  $('tagTotalCount').textContent = String(tagCounts.size);
  $('tagCloud').innerHTML = tagCounts.size
    ? Array.from(tagCounts.entries())
        .sort((a, b) => b[1] - a[1] || getCollator().compare(a[0], b[0]))
        .map(([tag, cnt]) => {
          const active = state.filterType === 'tag' && state.filterValue === tag;
          return `<button type="button" data-tag-filter="${escapeHtml(tag)}" class="tag-pill ${active ? 'active' : ''}">#${escapeHtml(tag)} <span style="opacity:0.75">${cnt}</span></button>`;
        }).join('')
    : `<span class="text-muted" style="font-size:12px;padding:0 4px">${escapeHtml(t('no_tags'))}</span>`;
}

function updateSidebarActiveState() {
  const qList = $('quickNavList');
  if (qList) {
    qList.querySelectorAll('.nav-item[data-filter-type]').forEach(el => {
      el.classList.toggle('active', state.filterType === el.dataset.filterType);
    });
  }
  const nbList = $('notebookList');
  if (nbList) {
    nbList.querySelectorAll('.nb-tree-item.active').forEach(el => el.classList.remove('active'));
    if (state.filterType === 'notebook' && state.filterValue) {
      const activeNb = nbList.querySelector(`[data-nb-id="${cssEsc(state.filterValue)}"]`);
      if (activeNb) activeNb.classList.add('active');
    }
  }
  const tCloud = $('tagCloud');
  if (tCloud) {
    tCloud.querySelectorAll('.tag-pill.active').forEach(el => el.classList.remove('active'));
    if (state.filterType === 'tag' && state.filterValue) {
      const activeTag = tCloud.querySelector(`[data-tag-filter="${cssEsc(state.filterValue)}"]`);
      if (activeTag) activeTag.classList.add('active');
    }
  }
}


const noteSnippetCache = new WeakMap();
function noteSnippet(noteOrBody) {
  if (noteOrBody && typeof noteOrBody === 'object') {
    const body = noteOrBody.body || '';
    const cached = noteSnippetCache.get(noteOrBody);
    if (cached && cached.body === body) return cached.raw || t('empty_snippet');
    const raw = extractCleanSnippet(body);
    noteSnippetCache.set(noteOrBody, { body, raw });
    return raw || t('empty_snippet');
  }
  return extractCleanSnippet(noteOrBody) || t('empty_snippet');
}

function renderNoteCardHtml(n, hlRegex) {
  const escId = escapeHtml(n.id);
  return `
    <div class="note-card ${n.id === state.selectedNoteId ? 'active' : ''}" data-note-id="${escId}" draggable="${n.is_trashed ? 'false' : 'true'}">
      <div class="note-card-row">
        ${n.is_todo ? `<input type="checkbox" data-list-todo="${escId}" ${n.todo_completed ? 'checked' : ''} ${n.is_trashed ? 'disabled' : ''} style="margin-top:3px;accent-color:var(--accent);cursor:${n.is_trashed ? 'not-allowed' : 'pointer'}" />` : ''}
        <div class="note-card-body">
          <div class="note-card-title truncate ${n.is_todo && n.todo_completed ? 'done' : ''}" data-card-title="${escId}">
            ${n.is_pinned ? '⭐ ' : ''}${highlightText(n.title || t('untitled_note'), hlRegex)}
          </div>
          <div class="note-card-snippet truncate" data-card-snippet="${escId}">${highlightText(noteSnippet(n), hlRegex)}</div>
          <div class="note-card-meta">
            <span data-card-time="${escId}">${fmtTime(n.updated_at)}</span>
            <div class="note-card-tags">
              ${(n.tags || []).slice(0, 2).map(tag => `<span class="mini-tag" data-card-tag="${escapeHtml(tag)}">#${escapeHtml(tag)}</span>`).join('')}
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}

function appendMoreNoteCards() {
  if (renderedListCount >= currentFilteredNotes.length) return;
  const container = $('noteListContainer');
  const hlRegex = compileHighlightRegex(state.searchQuery);
  const nextEnd = Math.min(renderedListCount + LIST_PAGE_SIZE, currentFilteredNotes.length);
  const chunk = [];
  for (let i = renderedListCount; i < nextEnd; i++) {
    chunk.push(renderNoteCardHtml(currentFilteredNotes[i], hlRegex));
  }
  container.insertAdjacentHTML('beforeend', chunk.join(''));
  renderedListCount = nextEnd;
}

let lastListContextKey = '';
function renderNoteList() {
  const headingMap = { all: t('head_all'), todo: t('head_todo'), pinned: t('head_pinned'), trash: t('head_trash') };
  let heading = headingMap[state.filterType] || t('head_all');
  if (state.filterType === 'notebook') {
    const nb = notebookById.get(state.filterValue);
    heading = nb ? `${nb.icon || '📁'} ${nb.title}` : t('head_notebook');
  } else if (state.filterType === 'tag') {
    heading = `#${state.filterValue}`;
  }
  const notes = getFilteredNotes();
  $('listHeading').textContent = state.searchQuery.trim() ? `${heading} (${notes.length})` : heading;
  currentFilteredNotes = notes;
  $('btnEmptyTrash').classList.toggle('hidden', state.filterType !== 'trash' || !notes.length);

  const container = $('noteListContainer');
  const listCtxKey = `${state.filterType}|${state.filterValue || ''}|${state.searchQuery.trim()}|${state.sortBy}`;
  if (listCtxKey !== lastListContextKey) {
    lastListContextKey = listCtxKey;
    container.scrollTop = 0;
  }
  if (!notes.length) {
    renderedListCount = 0;
    container.innerHTML = `<div class="note-list-empty">${svgIcon('fileText', 'lg')}<span>${escapeHtml(t('list_empty'))}</span></div>`;
    return;
  }
  const hlRegex = compileHighlightRegex(state.searchQuery);
  const initialCount = Math.min(notes.length, LIST_PAGE_SIZE);
  const selectedIdx = state.selectedNoteId ? notes.findIndex(n => n.id === state.selectedNoteId) : -1;
  const targetCount = selectedIdx >= initialCount ? Math.min(notes.length, selectedIdx + 20) : initialCount;
  const htmlParts = [];
  for (let i = 0; i < targetCount; i++) htmlParts.push(renderNoteCardHtml(notes[i], hlRegex));
  container.innerHTML = htmlParts.join('');
  renderedListCount = targetCount;
}

function selectNoteInPlace(nextId) {
  if (state.selectedNoteId === nextId) return;
  const container = $('noteListContainer');
  const prevEl = container.querySelector('.note-card.active');
  if (prevEl) prevEl.classList.remove('active');
  state.selectedNoteId = nextId;
  let nextEl = container.querySelector(`[data-note-id="${cssEsc(nextId)}"]`);
  if (!nextEl && renderedListCount < currentFilteredNotes.length) {
    const targetIdx = currentFilteredNotes.findIndex(n => n.id === nextId);
    while (targetIdx >= renderedListCount && renderedListCount < currentFilteredNotes.length) {
      appendMoreNoteCards();
    }
    nextEl = container.querySelector(`[data-note-id="${cssEsc(nextId)}"]`);
  }
  if (nextEl) {
    nextEl.classList.add('active');
    nextEl.scrollIntoView({ block: 'nearest' });
  }
}

function updateActiveCardInPlace(note) {
  const listEl = $('noteListContainer');
  if (!listEl) return;
  const safeId = cssEsc(note.id);
  const titleEl = listEl.querySelector(`[data-card-title="${safeId}"]`);
  if (titleEl) {
    const titleText = note.title || t('untitled_note');
    if (state.searchQuery.trim()) {
      titleEl.innerHTML = (note.is_pinned ? '⭐ ' : '') + highlightText(titleText, state.searchQuery);
    } else {
      titleEl.textContent = (note.is_pinned ? '⭐ ' : '') + titleText;
    }
  }
  const sn = listEl.querySelector(`[data-card-snippet="${safeId}"]`);
  if (sn) {
    const snip = noteSnippet(note);
    if (state.searchQuery.trim()) {
      sn.innerHTML = highlightText(snip, state.searchQuery);
    } else {
      sn.textContent = snip;
    }
  }
  const tm = listEl.querySelector(`[data-card-time="${safeId}"]`);
  if (tm) tm.textContent = fmtTime(note.updated_at);
}

function renderNoteTags(note) {
  const isTrashed = Boolean(note && note.is_trashed);
  $('noteTagsContainer').innerHTML = ((note && note.tags) || []).map(tag => `
    <span class="note-tag-chip">
      #${escapeHtml(tag)}
      ${isTrashed ? '' : `<button type="button" data-remove-tag="${escapeHtml(tag)}" title="${escapeHtml(t('tip_remove_tag'))}" aria-label="${escapeHtml(t('tip_remove_tag'))}">×</button>`}
    </span>
  `).join('');
}

function getNotebookPathString(nbId) {
  const parts = [];
  const seen = new Set();
  let cur = nbId ? notebookById.get(nbId) : null;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    parts.unshift(cur.title);
    cur = cur.parent_id ? notebookById.get(cur.parent_id) : null;
  }
  return parts.join(' / ');
}

function renderTitleDisplay(note) {
  const disp = $('noteTitleDisplay');
  if (!disp || !note) return;
  disp.classList.toggle('readonly', Boolean(note.is_trashed));
  const path = getNotebookPathString(note.notebook_id);
  const noteName = note.title || t('untitled_note');
  disp.innerHTML = path
    ? `<span class="title-nb-path">${escapeHtml(path)}</span><span class="title-path-sep">/</span><span class="title-note-name">${escapeHtml(noteName)}</span>`
    : `<span class="title-note-name">${escapeHtml(noteName)}</span>`;
}

let titleTagsBlurTimer = null;
function setTitleEditMode(editing, focusTarget = 'title') {
  if (titleTagsBlurTimer) { clearTimeout(titleTagsBlurTimer); titleTagsBlurTimer = null; }
  const disp = $('noteTitleDisplay');
  const inp = $('noteTitleInput');
  const tagsBar = $('tagsBar');
  if (!disp || !inp) return;
  const note = getSelectedNote();
  if (editing && note && !note.is_trashed) {
    disp.classList.add('hidden');
    inp.classList.remove('hidden');
    if (tagsBar) tagsBar.classList.remove('hidden');
    if (focusTarget === 'tag' && $('tagInput')) {
      $('tagInput').focus();
    } else {
      inp.focus();
      inp.select();
    }
  } else {
    inp.classList.add('hidden');
    disp.classList.remove('hidden');
    if (tagsBar) tagsBar.classList.add('hidden');
    if (note) renderTitleDisplay(note);
  }
}
function scheduleTitleTagsCloseCheck() {
  if (titleTagsBlurTimer) clearTimeout(titleTagsBlurTimer);
  titleTagsBlurTimer = setTimeout(() => {
    titleTagsBlurTimer = null;
    const active = document.activeElement;
    const inp = $('noteTitleInput');
    const tagsBar = $('tagsBar');
    if (active && (active === inp || (tagsBar && tagsBar.contains(active)))) return;
    setTitleEditMode(false);
  }, 60);
}

function renderEditor() {
  if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
  if (previewRaf) { cancelAnimationFrame(previewRaf); previewRaf = null; }
  if (gutterTimer) { clearTimeout(gutterTimer); gutterTimer = null; }
  const note = getSelectedNote();
  $('emptyEditorState').classList.toggle('hidden', Boolean(note));
  $('editorWorkspace').classList.toggle('hidden', !note);
  if (!note) {
    lastRenderedNoteId = null;
    lastPreviewKey = { body: null, readOnly: null };
    lastWysiwygKey = { body: null, readOnly: null };
    lpBlocks = [];
    lpActiveIdx = -1;
    if (typeof syncFindBarOnNoteChange === 'function') syncFindBarOnNoteChange(false);
    return;
  }

  if ($('noteTitleInput').value !== note.title) $('noteTitleInput').value = note.title;
  if ($('noteBodyInput').value !== note.body) $('noteBodyInput').value = note.body;
  renderTitleDisplay(note);
  const isTrashed = Boolean(note.is_trashed);
  const tagsBarEl = $('tagsBar');
  const editingTitleOrTags = !isTrashed && (
    document.activeElement === $('noteTitleInput') ||
    (tagsBarEl && tagsBarEl.contains(document.activeElement))
  );
  if (!editingTitleOrTags) {
    $('noteTitleInput').classList.add('hidden');
    $('noteTitleDisplay').classList.remove('hidden');
    if (tagsBarEl) tagsBarEl.classList.add('hidden');
  }

  $('trashBanner').classList.toggle('hidden', !isTrashed);
  $('noteTitleInput').readOnly = isTrashed;
  $('noteBodyInput').readOnly = isTrashed;
  $('tagInput').disabled = isTrashed;

  renderNoteTags(note);

  if (state.viewMode === 'preview') state.viewMode = 'wysiwyg';
  const isWysiwyg = state.viewMode === 'wysiwyg';
  $('editorPane').classList.toggle('hidden', isWysiwyg);
  $('previewPane').classList.toggle('hidden', state.viewMode !== 'split');
  $('wysiwygPane').classList.toggle('hidden', !isWysiwyg);
  syncOutlinePaneUI();
  const pinBtn = $('btnQuickPin');
  if (pinBtn) {
    pinBtn.classList.toggle('pinned', Boolean(note.is_pinned));
    pinBtn.disabled = isTrashed;
    const pinTip = t(note.is_pinned ? 'ctx_unpin' : 'ctx_pin');
    pinBtn.title = pinTip;
    pinBtn.setAttribute('aria-label', pinTip);
  }
  $('mdToolbar').classList.toggle('hidden', isTrashed);
  document.querySelectorAll('.view-mode-btn[data-mode]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.mode === state.viewMode);
  });

  if (lastRenderedNoteId !== note.id) {
    if (lpFocusOutTimer) { clearTimeout(lpFocusOutTimer); lpFocusOutTimer = null; }
    lastRenderedNoteId = note.id;
    lpBlocks = [];
    lpHeadingBlockIndices = null;
    lpActiveIdx = -1;
    lastWysiwygKey = { body: null, readOnly: null };
    activeEditorLineIdx = 0;
    activeOutlineIdx = 0;
    collapsedOutlineIdxs.clear();
    $('noteBodyInput').scrollTop = 0;
    $('previewPane').scrollTop = 0;
    $('wysiwygPane').scrollTop = 0;
  }

  renderPreviewAndStats(note);
  if (typeof updateEditorGutter === 'function') {
    const prevW = $('noteBodyInput') ? $('noteBodyInput').clientWidth : 0;
    updateEditorGutter(true);
    requestAnimationFrame(() => {
      const ta = $('noteBodyInput');
      if (ta && ta.clientWidth !== prevW) updateEditorGutter(true);
    });
  }
  if (typeof syncFindBarOnNoteChange === 'function') syncFindBarOnNoteChange(true);
}

const noteMetricsCache = new WeakMap();


let activeOutlineIdx = 0;
const collapsedOutlineIdxs = new Set();
function setActiveOutlineItem(idx) {
  activeOutlineIdx = idx;
  if (!state.showOutline) return;
  const list = $('outlineList');
  if (!list) return;
  const prev = list.querySelector('.outline-row.active');
  if (prev) prev.classList.remove('active');
  const next = list.querySelector(`[data-jump-heading="${idx}"]`);
  if (next) {
    next.classList.add('active');
    next.scrollIntoView({ block: 'nearest' });
  }
}

function syncOutlinePaneUI() {
  $('outlinePane').classList.toggle('hidden', !state.showOutline);
  $('btnToggleOutline').classList.toggle('active', Boolean(state.showOutline));
  $('btnToggleOutline').setAttribute('aria-pressed', String(Boolean(state.showOutline)));
}

function buildOutlineTree(headings) {
  const roots = [];
  const stack = [];
  for (const h of headings) {
    const node = { h, children: [] };
    while (stack.length && stack[stack.length - 1].h.level >= h.level) {
      stack.pop();
    }
    if (stack.length) stack[stack.length - 1].children.push(node);
    else roots.push(node);
    stack.push(node);
  }
  return roots;
}

let lastOutlineSig = '';
function renderOutline(headings, force = false) {
  currentHeadings = headings || [];
  const cntEl = $('outlineCount');
  if (cntEl) cntEl.textContent = String(currentHeadings.length);
  if (!state.showOutline) return;
  const list = $('outlineList');
  const collapseSig = collapsedOutlineIdxs.size ? Array.from(collapsedOutlineIdxs).sort((a, b) => a - b).join(',') : '';
  const sig = `${state.lang}|${collapseSig}|${currentHeadings.map(h => `${h.level}:${h.text}`).join('\u0001')}`;
  if (!force && sig === lastOutlineSig) {
    if (currentHeadings.length) {
      setActiveOutlineItem(activeOutlineIdx >= currentHeadings.length ? 0 : activeOutlineIdx);
    }
    return;
  }
  lastOutlineSig = sig;
  if (!currentHeadings.length) {
    list.innerHTML = `<div class="text-muted" style="padding:8px;font-size:12px">${escapeHtml(t('outline_empty'))}</div>`;
    return;
  }
  if (activeOutlineIdx >= currentHeadings.length) activeOutlineIdx = 0;
  const tree = buildOutlineTree(currentHeadings);
  const renderNodes = (nodes, depth) => nodes.map(node => {
    const h = node.h;
    const hasKids = node.children.length > 0;
    const isCollapsed = hasKids && collapsedOutlineIdxs.has(h.idx);
    const relDepth = Math.min(depth, 5);
    const activeCls = h.idx === activeOutlineIdx ? ' active' : '';
    const leadHtml = hasKids
      ? `<button type="button" class="outline-caret" data-toggle-outline="${h.idx}" aria-label="${escapeHtml(isCollapsed ? t('tip_expand_nb') : t('tip_collapse_nb'))}">${svgIcon(isCollapsed ? 'chevronRight' : 'chevronDown', 'sm')}</button>`
      : (relDepth >= 2
          ? '<span class="outline-diamond" aria-hidden="true"></span>'
          : '<span class="outline-caret-spacer" aria-hidden="true"></span>');
    const kidsHtml = (hasKids && !isCollapsed) ? `<div class="outline-children">${renderNodes(node.children, depth + 1)}</div>` : '';
    return `<div class="outline-node"><div class="outline-row${activeCls}" role="button" tabindex="0" data-rel-depth="${relDepth}" data-jump-heading="${h.idx}" title="H${h.level} · ${escapeHtml(h.text)}">${leadHtml}<span class="outline-text">${escapeHtml(h.text)}</span></div>${kidsHtml}</div>`;
  }).join('');
  list.innerHTML = renderNodes(tree, 0);
}

function getNoteMetrics(note) {
  const text = note.body || '';
  const cached = noteMetricsCache.get(note);
  if (cached && cached.body === text) return cached;
  const m = computeNoteMetrics(text);
  noteMetricsCache.set(note, m);
  return m;
}

function updateCharStat(note, metrics) {
  const m = metrics || getNoteMetrics(note);
  const activeEl = document.activeElement;
  const activeTa = (activeEl && (activeEl.id === 'noteBodyInput' || (activeEl.matches && activeEl.matches('textarea[data-lp-input]'))))
    ? activeEl
    : null;
  const selLen = activeTa ? Math.max(0, activeTa.selectionEnd - activeTa.selectionStart) : 0;
  const selSuffix = selLen > 0 ? t('stat_sel', { n: selLen }) : '';
  $('statChars').textContent = t('stat_chars', { len: m.charCount, sel: selSuffix, mins: m.readMins, tasks: m.taskSuffix });
}

// --- Editor Line Numbers & Active Line Highlight ---
let editorMirrorEl = null;
function getEditorMirror() {
  if (!editorMirrorEl) {
    editorMirrorEl = document.createElement('div');
    editorMirrorEl.setAttribute('aria-hidden', 'true');
    editorMirrorEl.style.cssText = 'position:fixed;top:-99999px;left:-99999px;visibility:hidden;pointer-events:none;white-space:pre-wrap;overflow-wrap:break-word;word-break:normal;font-variant-ligatures:none;box-sizing:border-box;';
    document.body.appendChild(editorMirrorEl);
  }
  return editorMirrorEl;
}

let cachedEditorStyleKey = '';
let cachedEditorStyle = null;
function getCachedEditorStyle(ta) {
  const sKey = `${ta.id || 'lp'}|${state.editorFontSize}|${state.editorLineHeight}|${ta.clientWidth}`;
  if (cachedEditorStyle && cachedEditorStyleKey === sKey) return cachedEditorStyle;
  const cs = getComputedStyle(ta);
  cachedEditorStyleKey = sKey;
  cachedEditorStyle = {
    padLeft: parseFloat(cs.paddingLeft) || 16,
    padRight: parseFloat(cs.paddingRight) || 20,
    padTop: parseFloat(cs.paddingTop) || 20,
    padBottom: parseFloat(cs.paddingBottom) || 20,
    fontFamily: cs.fontFamily,
    fontSize: cs.fontSize,
    letterSpacing: cs.letterSpacing
  };
  return cachedEditorStyle;
}



function measureWrappedLineHeights(ta, lines, baseLineH, padLeft, padRight, st) {
  const heights = new Array(lines.length);
  const contentW = Math.max(40, ta.clientWidth - padLeft - padRight);
  // Ultra-conservative lower bound: even all-wide CJK/emoji cannot wrap below this character count
  const minWrapChars = Math.max(6, Math.floor(contentW / (state.editorFontSize * 1.18)) - 2);
  const nonEmptyIdxs = [];
  for (let i = 0; i < lines.length; i++) {
    heights[i] = baseLineH;
    if (lines[i].length >= minWrapChars) nonEmptyIdxs.push(i);
  }
  if (!nonEmptyIdxs.length) return heights;
  const mirror = getEditorMirror();
  mirror.style.width = ta.clientWidth + 'px';
  mirror.style.padding = `0 ${padRight}px 0 ${padLeft}px`;
  mirror.style.fontFamily = st.fontFamily;
  mirror.style.fontSize = st.fontSize;
  mirror.style.lineHeight = baseLineH + 'px';
  mirror.style.letterSpacing = st.letterSpacing;
  mirror.style.tabSize = '2';
  const frag = document.createDocumentFragment();
  for (let k = 0; k < nonEmptyIdxs.length; k++) {
    const d = document.createElement('div');
    d.textContent = lines[nonEmptyIdxs[k]];
    frag.appendChild(d);
  }
  mirror.innerHTML = '';
  mirror.appendChild(frag);
  const children = mirror.children;
  for (let k = 0; k < nonEmptyIdxs.length; k++) {
    const rawH = children[k].getBoundingClientRect().height || baseLineH;
    const rows = Math.max(1, Math.round(rawH / baseLineH));
    heights[nonEmptyIdxs[k]] = rows * baseLineH;
  }
  mirror.innerHTML = '';
  return heights;
}

function computeEditorLineMetrics(ta) {
  const val = ta.value || '';
  const st = getCachedEditorStyle(ta);
  const { padLeft, padRight, padTop, padBottom } = st;
  const contentWidth = Math.max(40, ta.clientWidth - padLeft - padRight);
  const lines = val.split('\n');
  const baseLineH = getEditorLineHeightPx();
  const expectedUnwrappedH = padTop + padBottom + lines.length * baseLineH;
  const hasWrappedLines = ta.clientWidth > 0 && ta.scrollHeight > expectedUnwrappedH + 2;
  const wrapSig = hasWrappedLines ? `|w${val.length}:${fastTextHash(val)}` : '|u';
  const key = `${ta.clientWidth}|${ta.scrollHeight}|${state.editorFontSize}|${baseLineH}|${lines.length}${wrapSig}`;
  if (editorLineMetrics.key === key && editorLineMetrics.heights.length === lines.length) {
    return editorLineMetrics;
  }
  let heights;
  if (hasWrappedLines && lines.length <= 1500 && contentWidth > 40) {
    heights = measureWrappedLineHeights(ta, lines, baseLineH, padLeft, padRight, st);
  } else {
    heights = new Array(lines.length).fill(baseLineH);
  }
  const tops = new Array(lines.length);
  let curTop = padTop;
  for (let i = 0; i < lines.length; i++) {
    tops[i] = curTop;
    curTop += heights[i];
  }
  editorLineMetrics = { key, heights, tops, padTop };
  return editorLineMetrics;
}

function syncEditorScrollVisuals() {
  const ta = $('noteBodyInput');
  const gutter = $('editorGutter');
  const hl = $('editorActiveLine');
  if (!ta || !gutter || !hl || state.viewMode === 'wysiwyg') return;
  const m = editorLineMetrics;
  const baseLineH = getEditorLineHeightPx();
  const lineIdx = activeEditorLineIdx;
  const top = Math.round((m.tops[lineIdx] !== undefined ? m.tops[lineIdx] : ((m.padTop || 20) + lineIdx * baseLineH)) - ta.scrollTop);
  const height = m.heights[lineIdx] !== undefined ? m.heights[lineIdx] : baseLineH;
  hl.style.transform = `translateY(${top}px)`;
  hl.style.height = `${height}px`;
  if (gutter.scrollTop !== ta.scrollTop) gutter.scrollTop = ta.scrollTop;
}

function updateEditorActiveLinePosition() {
  const ta = $('noteBodyInput');
  const gutter = $('editorGutter');
  const hl = $('editorActiveLine');
  if (!ta || !gutter || !hl || state.viewMode === 'wysiwyg') return;
  const lineIdx = countNewlinesBefore(ta.value || '', ta.selectionStart || 0);
  if (editorLineMetrics.tops[lineIdx] === undefined) {
    updateEditorGutter(false);
    return;
  }
  const prevIdx = activeEditorLineIdx;
  activeEditorLineIdx = lineIdx;
  if (prevIdx !== lineIdx) {
    const prevEl = gutter.children[prevIdx];
    if (prevEl) prevEl.classList.remove('active');
    const nextEl = gutter.children[lineIdx];
    if (nextEl) nextEl.classList.add('active');
  } else if (gutter.children[lineIdx] && !gutter.children[lineIdx].classList.contains('active')) {
    gutter.children[lineIdx].classList.add('active');
  }
  syncEditorScrollVisuals();
}

let gutterRaf = null;
let gutterTimer = null;
function scheduleEditorGutterUpdate() {
  const ta = $('noteBodyInput');
  const curLines = ta ? countLines(ta.value) : 0;
  const sameLineCount = curLines === editorLineMetrics.heights.length;
  if (sameLineCount && editorLineMetrics.key.includes('|w')) {
    // Wrapped document with unchanged line count: coalesce rapid keystrokes smoothly
    if (gutterTimer) clearTimeout(gutterTimer);
    gutterTimer = setTimeout(() => {
      gutterTimer = null;
      updateEditorGutter(false);
    }, 90);
    return;
  }
  if (gutterTimer) { clearTimeout(gutterTimer); gutterTimer = null; }
  if (gutterRaf) return;
  gutterRaf = requestAnimationFrame(() => {
    gutterRaf = null;
    updateEditorGutter(false);
  });
}

function updateEditorGutter(force = false) {
  if (gutterTimer) { clearTimeout(gutterTimer); gutterTimer = null; }
  const ta = $('noteBodyInput');
  const gutter = $('editorGutter');
  if (!ta || !gutter || state.viewMode === 'wysiwyg') return;
  const prevKey = editorLineMetrics.key;
  const prevHeights = editorLineMetrics.heights;
  if (force) editorLineMetrics.key = '';
  const m = computeEditorLineMetrics(ta);
  gutter.style.paddingTop = (m.padTop || 20) + 'px';
  if (!state.showLineNumbers) {
    if (gutter.childElementCount > 0) gutter.innerHTML = '';
    updateEditorActiveLinePosition();
    return;
  }
  const lineCount = m.heights.length;
  if (!force && prevKey === m.key && gutter.childElementCount === lineCount) {
    updateEditorActiveLinePosition();
    return;
  }
  // Fast path: same line count -> patch only changed heights in-place without rebuilding DOM!
  if (gutter.childElementCount === lineCount) {
    const children = gutter.children;
    for (let i = 0; i < lineCount; i++) {
      if (prevHeights[i] !== m.heights[i]) {
        children[i].style.height = m.heights[i] + 'px';
      }
    }
    updateEditorActiveLinePosition();
    return;
  }
  const digits = String(lineCount).length;
  gutter.style.width = Math.max(44, 24 + digits * 8) + 'px';
  const curLine = countNewlinesBefore(ta.value || '', ta.selectionStart || 0);
  activeEditorLineIdx = curLine;
  const parts = new Array(lineCount);
  for (let i = 0; i < lineCount; i++) {
    parts[i] = `<div class="gutter-line${i === curLine ? ' active' : ''}" data-line-idx="${i}" style="height:${m.heights[i]}px">${i + 1}</div>`;
  }
  gutter.innerHTML = parts.join('');
  syncEditorScrollVisuals();
}


function computeLpBlockStartLines() {
  let curLine = 1;
  for (let i = 0; i < lpBlocks.length; i++) {
    lpBlocks[i].startLine = curLine;
    const cnt = countLines(lpBlocks[i].raw);
    curLine += cnt;
  }
}

function renderLpGutterHtml(startLine, lineCount, heights = null) {
  const nums = [];
  for (let k = 0; k < lineCount; k++) {
    const hStyle = heights && heights[k] ? ` style="height:${heights[k]}px"` : '';
    nums.push(`<div class="lp-gutter-line"${hStyle}>${startLine + k}</div>`);
  }
  return nums.join('');
}

function syncLpActiveGutter(ta, idx) {
  if (!ta || !lpBlocks[idx] || !state.showLineNumbers) return;
  const gEl = $('wysiwygPane') && $('wysiwygPane').querySelector(`[data-lp-gutter="${idx}"]`);
  if (!gEl) return;
  const lines = (ta.value || '').split('\n');
  const baseLineH = getEditorLineHeightPx();
  const startLine = lpBlocks[idx].startLine || 1;
  let heights = null;
  if (ta.clientWidth > 40 && ta.scrollHeight > lines.length * baseLineH + 2 && lines.length <= 500) {
    const st = getCachedEditorStyle(ta);
    heights = measureWrappedLineHeights(ta, lines, baseLineH, 0, 0, st);
  }
  gEl.innerHTML = renderLpGutterHtml(startLine, lines.length, heights);
}

function autoSizeLpTextarea(ta) {
  if (!ta) return;
  ta.style.height = 'auto';
  ta.style.height = Math.max(getEditorLineHeightPx(), ta.scrollHeight) + 'px';
}

function commitLpBlocksToNote(immediate = false, skipSchedule = false) {
  const note = getSelectedNote();
  if (!note || note.is_trashed || note.id !== lastRenderedNoteId) return;
  const nextBody = lpBlocks.map(b => b.raw).join('\n');
  if (nextBody === note.body) return;
  note.body = nextBody;
  note.updated_at = nowMs();
  lpHeadingBlockIndices = null;
  lastWysiwygKey = { body: nextBody, readOnly: false };
  $('noteBodyInput').value = nextBody;
  noteMetricsCache.delete(note);
  const m = getNoteMetrics(note);
  renderOutline(m.headings);
  updateCharStat(note, m);
  $('statLines').textContent = t('stat_lines', { n: m.lines });
  updateActiveCardInPlace(note);
  if (skipSchedule) {
    workspaceDirty = true;
    pendingNotes.set(note.id, note);
  } else if (immediate) {
    saveNoteImmediate(note);
  } else {
    schedulePersist(note);
  }
}

function renderCachedLpMarkdown(raw, readOnly) {
  if (raw.length > 8192) return renderMarkdown(raw, readOnly, t);
  const key = `${state.lang}\0${readOnly ? 1 : 0}\0${raw}`;
  let html = lpHtmlCache.get(key);
  if (html !== undefined) {
    lpHtmlCache.delete(key);
    lpHtmlCache.set(key, html);
    return html;
  }
  html = renderMarkdown(raw, readOnly, t);
  if (lpHtmlCache.size >= 400) {
    lpHtmlCache.delete(lpHtmlCache.keys().next().value);
  }
  lpHtmlCache.set(key, html);
  return html;
}

function buildLpBlockHtml(blk, idx, isActive, readOnly) {
  const startLine = blk.startLine || 1;
  const lineCnt = countLines(blk.raw);
  if (isActive && !readOnly) {
    return `<div class="lp-block editing" data-lp-idx="${idx}"><div class="lp-gutter" data-lp-gutter="${idx}" aria-hidden="true">${renderLpGutterHtml(startLine, lineCnt)}</div><div class="lp-content"><textarea class="lp-raw-input" data-lp-input="${idx}" rows="1" placeholder="${escapeHtml(t('lp_placeholder'))}">${escapeHtml(blk.raw)}</textarea></div></div>`;
  }
  if (!blk.raw.trim()) {
    const isOnlyEmpty = lpBlocks.length === 1 && !blk.raw;
    const emptyHtml = isOnlyEmpty
      ? `<p class="text-muted">${escapeHtml(t('lp_placeholder'))}</p>`
      : '<div class="lp-blank-line" aria-hidden="true">&nbsp;</div>';
    return `<div class="lp-block${isOnlyEmpty ? '' : ' lp-blank'}" data-lp-idx="${idx}"><div class="lp-gutter" data-lp-gutter="${idx}" aria-hidden="true">${renderLpGutterHtml(startLine, lineCnt)}</div><div class="lp-content">${emptyHtml}</div></div>`;
  }
  const html = renderCachedLpMarkdown(blk.raw, readOnly);
  return `<div class="lp-block" data-lp-idx="${idx}"><div class="lp-gutter" data-lp-gutter="${idx}" aria-hidden="true">${renderLpGutterHtml(startLine, lineCnt)}</div><div class="lp-content">${html}</div></div>`;
}

function focusLpActiveBlock(wy, idx, cursorPos) {
  const activeTa = wy.querySelector(`textarea[data-lp-input="${idx}"]`);
  if (!activeTa) return;
  autoSizeLpTextarea(activeTa);
  syncLpActiveGutter(activeTa, idx);
  try { activeTa.focus({ preventScroll: true }); } catch (_) { activeTa.focus(); }
  const pos = cursorPos === null ? activeTa.value.length : Math.max(0, Math.min(cursorPos, activeTa.value.length));
  activeTa.setSelectionRange(pos, pos);
}

function renderLivePreviewBlocks(note, focusIdx = lpActiveIdx, cursorPos = null, inPlaceSwitch = false) {
  if (lpFocusOutTimer) { clearTimeout(lpFocusOutTimer); lpFocusOutTimer = null; }
  const wy = $('wysiwygPane');
  if (!wy || !note) return;
  const readOnly = Boolean(note.is_trashed);
  if (readOnly) focusIdx = -1;
  const prevActiveIdx = lpActiveIdx;
  lpActiveIdx = focusIdx;
  if (lpBlocks.some(b => !b.startLine)) computeLpBlockStartLines();
  if (!inPlaceSwitch) lpHeadingBlockIndices = null;

  // Fast O(1) in-place patch when only switching active block on an already-rendered note
  if (inPlaceSwitch && !readOnly && wy.children.length === lpBlocks.length + 1) {
    const patchIdx = (idx, isActive) => {
      if (idx < 0 || idx >= lpBlocks.length) return;
      const el = wy.children[idx];
      if (!el || Number(el.dataset.lpIdx) !== idx) return;
      const tpl = document.createElement('template');
      tpl.innerHTML = buildLpBlockHtml(lpBlocks[idx], idx, isActive, false);
      el.replaceWith(tpl.content.firstElementChild);
    };
    if (prevActiveIdx !== lpActiveIdx) patchIdx(prevActiveIdx, false);
    patchIdx(lpActiveIdx, true);
    if (lpActiveIdx >= 0) focusLpActiveBlock(wy, lpActiveIdx, cursorPos);
    return;
  }

  const lastBlk = lpBlocks[lpBlocks.length - 1];
  const maxLine = lastBlk ? ((lastBlk.startLine || 1) + countLines(lastBlk.raw) - 1) : 1;
  const digits = String(Math.max(1, maxLine)).length;
  wy.style.setProperty('--lp-gutter-width', Math.max(42, 22 + digits * 8) + 'px');
  const parts = lpBlocks.map((blk, idx) => buildLpBlockHtml(blk, idx, idx === lpActiveIdx, readOnly));
  parts.push('<div class="lp-tail-pad" data-lp-tail="1"></div>');
  const prevScroll = wy.scrollTop;
  wy.innerHTML = parts.join('');
  wy.scrollTop = prevScroll;
  if (lpActiveIdx >= 0 && !readOnly) {
    focusLpActiveBlock(wy, lpActiveIdx, cursorPos);
  }
}

function renderPreviewAndStats(note) {
  const readOnly = Boolean(note.is_trashed);
  if (state.viewMode === 'wysiwyg') {
    if (lastWysiwygKey.body !== note.body || lastWysiwygKey.readOnly !== readOnly) {
      lpBlocks = splitMarkdownBlocks(note.body);
      if (lpActiveIdx >= lpBlocks.length) lpActiveIdx = -1;
      renderLivePreviewBlocks(note, lpActiveIdx);
      lastWysiwygKey = { body: note.body, readOnly };
    }
  } else if (state.viewMode !== 'edit') {
    if (lastPreviewKey.body !== note.body || lastPreviewKey.readOnly !== readOnly) {
      $('previewPane').innerHTML = renderMarkdown(note.body, readOnly, t);
      lastPreviewKey = { body: note.body, readOnly };
    }
  }
  const m = getNoteMetrics(note);
  renderOutline(m.headings);
  updateCharStat(note, m);
  $('statLines').textContent = t('stat_lines', { n: m.lines });
  $('statUpdated').textContent = pendingNotes.has(note.id) ? t('stat_saving') : t('stat_updated', { time: fmtTime(note.updated_at) });
}

function schedulePreviewUpdate(note) {
  if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
  if (previewRaf) { cancelAnimationFrame(previewRaf); previewRaf = null; }
  const bodyLen = (note.body || '').length;
  const delay = bodyLen >= 12000 ? 220 : (bodyLen >= 2000 ? 110 : 45);
  previewTimer = setTimeout(() => {
    previewTimer = null;
    previewRaf = requestAnimationFrame(() => {
      previewRaf = null;
      if (state.selectedNoteId !== note.id) return;
      renderPreviewAndStats(note);
      updateActiveCardInPlace(note);
      if (typeof syncFindBarOnNoteChange === 'function') syncFindBarOnNoteChange(true);
    });
  }, delay);
}

function renderAll() {
  renderSidebar();
  renderNoteList();
  renderEditor();
}

// --- Mutations ---
function createNewNote(isTodo) {
  if (typeof flushWysiwygPending === 'function') flushWysiwygPending();
  const prevSelected = getSelectedNote();
  const targetNb = (state.filterType === 'notebook' && state.filterValue && notebookById.has(state.filterValue))
    ? state.filterValue
    : (prevSelected && notebookById.has(prevSelected.notebook_id)
        ? prevSelected.notebook_id
        : (state.notebooks[0] ? state.notebooks[0].id : null));
  if (!targetNb) return;
  const now = nowMs();
  const note = {
    id: uid(),
    notebook_id: targetNb,
    title: '',
    body: isTodo ? '- [ ] ' : '',
    is_todo: Boolean(isTodo),
    todo_completed: false,
    is_pinned: state.filterType === 'pinned',
    is_trashed: false,
    tags: state.filterType === 'tag' && state.filterValue ? [state.filterValue] : [],
    created_at: now,
    updated_at: now
  };
  state.notes.unshift(note);
  noteById.set(note.id, note);
  if (state.searchQuery) resetSearchState();
  if (state.filterType === 'trash' || (state.filterType === 'todo' && !note.is_todo)) {
    state.filterType = 'all';
    state.filterValue = null;
  }
  state.selectedNoteId = note.id;
  lastRenderedNoteId = null;
  lpBlocks = [];
  lpActiveIdx = -1;
  lastPreviewKey = { body: null, readOnly: null };
  lastWysiwygKey = { body: null, readOnly: null };
  $('paneSidebar').classList.add('mobile-hidden');
  $('paneList').classList.add('mobile-hidden');
  saveNoteImmediate(note);
  renderAll();
  setTitleEditMode(true);
}

function replaceTextareaRange(ta, start, end, text, newSelStart, newSelEnd) {
  const normText = String(text).replace(/\r\n?/g, '\n');
  const beforeVal = ta.value;
  const expectedVal = beforeVal.slice(0, start) + normText + beforeVal.slice(end);
  ta.focus();
  ta.setSelectionRange(start, end);
  let ok = false;
  try {
    ok = normText === ''
      ? document.execCommand('delete', false)
      : document.execCommand('insertText', false, normText);
  } catch (_) { ok = false; }
  if (!ok || ta.value !== expectedVal) {
    if (ta.value !== beforeVal) ta.value = beforeVal;
    if (typeof ta.setRangeText === 'function') {
      ta.setRangeText(normText, start, end, 'end');
    } else {
      ta.value = expectedVal;
    }
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  const s = newSelStart !== undefined ? newSelStart : start + normText.length;
  const e = newSelEnd !== undefined ? newSelEnd : s;
  ta.setSelectionRange(s, e);
}

function insertWysiwygSnippet(action) {
  const note = getSelectedNote();
  if (!note || note.is_trashed) return;
  const wy = $('wysiwygPane');
  if (!wy) return;
  if (lpActiveIdx < 0 || lpActiveIdx >= lpBlocks.length) {
    if (!lpBlocks.length) lpBlocks = [{ raw: '' }];
    renderLivePreviewBlocks(note, lpBlocks.length - 1);
  }
  const activeTa = wy.querySelector(`textarea[data-lp-input="${lpActiveIdx}"]`);
  if (activeTa) insertMarkdownSnippet(action, activeTa);
}

function insertMarkdownSnippet(action, targetTa = null) {
  const note = getSelectedNote();
  if (!note || note.is_trashed) return;
  if (!targetTa && state.viewMode === 'wysiwyg') {
    insertWysiwygSnippet(action);
    return;
  }
  const ta = targetTa || $('noteBodyInput');
  if (!ta || ta.readOnly) return;
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  const hasSel = end > start;
  const sel = hasSel ? ta.value.slice(start, end) : t('snippet_placeholder');
  const wrapSpecs = {
    bold: ['**', '**'],
    italic: ['*', '*'],
    strike: ['~~', '~~'],
    highlight: ['==', '=='],
    h1: ['\n# ', '\n'],
    h2: ['\n## ', '\n'],
    h3: ['\n### ', '\n'],
    code: ['`', '`'],
    codeblock: ['\n```\n', '\n```\n'],
    quote: ['\n> ', '\n'],
    callout: ['\n> [!NOTE]\n> ', '\n'],
    ul: ['\n- ', '\n'],
    ol: ['\n1. ', '\n'],
    task: ['\n- [ ] ', '\n']
  };
  const atLineStart = start === 0 || ta.value.charCodeAt(start - 1) === 10;
  if (wrapSpecs[action]) {
    let [pre, post] = wrapSpecs[action];
    if (atLineStart && pre.startsWith('\n')) pre = pre.slice(1);
    const rep = pre + sel + post;
    const s = hasSel ? start + rep.length : start + pre.length;
    const e = hasSel ? s : s + sel.length;
    replaceTextareaRange(ta, start, end, rep, s, e);
    return;
  }
  if (action === 'link') {
    const rep = `[${sel}](https://example.com)`;
    const urlStart = start + sel.length + 3;
    replaceTextareaRange(ta, start, end, rep, hasSel ? urlStart : start + 1, hasSel ? urlStart + 19 : start + 1 + sel.length);
    return;
  }
  if (action === 'image') {
    const rep = `![${sel}](https://example.com/image.png)`;
    const urlStart = start + sel.length + 4;
    replaceTextareaRange(ta, start, end, rep, hasSel ? urlStart : start + 2, hasSel ? urlStart + 29 : start + 2 + sel.length);
    return;
  }
  if (action === 'datetime') {
    const stamp = fmtTime(nowMs());
    replaceTextareaRange(ta, start, end, stamp, start + stamp.length, start + stamp.length);
    return;
  }
  const rawMap = {
    table: t('snippet_table'),
    hr: `\n---\n`
  };
  let rep = rawMap[action] || sel;
  if (atLineStart && rep.startsWith('\n')) rep = rep.slice(1);
  replaceTextareaRange(ta, start, end, rep);
}

// --- Modals ---
function openModal(id) {
  if (!document.querySelector('.modal-backdrop:not(.hidden)')) {
    lastFocusedBeforeModal = document.activeElement;
  }
  const modal = $(id);
  modal.classList.remove('hidden');
  const firstFocusable = modal.querySelector('input:not([disabled]):not(.hidden), select:not([disabled]), button:not([disabled])');
  if (firstFocusable) firstFocusable.focus();
}
function restoreModalFocus() {
  if (!document.querySelector('.modal-backdrop:not(.hidden)') && lastFocusedBeforeModal && lastFocusedBeforeModal.isConnected) {
    try { lastFocusedBeforeModal.focus(); } catch (_) {}
    lastFocusedBeforeModal = null;
  }
}
function closeModal(id) {
  $(id).classList.add('hidden');
  if (id === 'modalConfirm') state.confirmCallback = null;
  restoreModalFocus();
}
function closeAllModals() {
  document.querySelectorAll('.modal-backdrop').forEach(m => m.classList.add('hidden'));
  state.confirmCallback = null;
  restoreModalFocus();
}

function openConfirm(title, message, onConfirm) {
  $('confirmTitle').textContent = title;
  $('confirmMessage').textContent = message;
  state.confirmCallback = onConfirm;
  openModal('modalConfirm');
  const cancelBtn = $('modalConfirm').querySelector('.modal-actions [data-close-modal]');
  if (cancelBtn) cancelBtn.focus();
}

function renderNbIconPicker() {
  $('nbIconPicker').innerHTML = NB_ICONS.map(ic => `
    <button type="button" data-nb-icon="${ic}" class="icon-opt ${state.selectedNbIcon === ic ? 'active' : ''}">${ic}</button>
  `).join('');
}

function openNotebookModal(editNbId = null) {
  state.editingNotebookId = editNbId;
  const existing = editNbId ? (notebookById.get(editNbId) || null) : null;
  $('nbModalTitle').textContent = existing ? t('modal_nb_edit') : t('modal_nb_new');
  $('newNbTitle').value = existing ? existing.title : '';
  state.selectedNbIcon = existing ? (existing.icon || '📁') : '📁';
  renderNbIconPicker();

  const excluded = existing ? getDescendantNotebookIds(existing.id) : new Set();
  const options = renderNotebookOptionsHtml(state.notebooks, excluded);
  const parentSel = $('newNbParent');
  parentSel.innerHTML = `<option value="">${escapeHtml(t('nb_parent_none'))}</option>` + options;
  parentSel.value = (existing && existing.parent_id && !excluded.has(existing.parent_id)) ? existing.parent_id : '';
  openModal('modalNotebook');
  $('newNbTitle').focus();
  if (existing) $('newNbTitle').select();
}

function updateZipStatsBox() {
  const active = state.notes.filter(n => !n.is_trashed).length;
  const dirLine = state.portableInfo && state.portableInfo.data_dir
    ? `<div class="truncate" title="${escapeHtml(state.portableInfo.data_dir)}">${state.portableInfo.is_portable ? t('zip_stat_dir_portable') : t('zip_stat_dir_system')}<code>${escapeHtml(state.portableInfo.data_dir)}</code></div>`
    : '';
  $('zipStatsBox').innerHTML = `
    <div>${t('zip_stat_nbs', { n: state.notebooks.length })}</div>
    <div>${t('zip_stat_notes', { total: state.notes.length, active })}</div>
    <div>${t('zip_stat_size', { size: fmtBytes(cachedWorkspaceBytes) })}</div>
    ${dirLine}
  `;
}

function openZipModal() {
  updateZipStatsBox();
  $('zipLog').classList.add('hidden');
  openModal('modalZip');
  refreshStorageBytes().then(() => {
    if (!$('modalZip').classList.contains('hidden')) updateZipStatsBox();
  });
}

function renderWebdavModal() {
  $('wdUrl').value = state.webdavConfig.url || '';
  $('wdUser').value = state.webdavConfig.username || '';
  $('wdPass').value = state.webdavConfig.password || '';
  $('wdDir').value = state.webdavConfig.remote_dir || '/KeloNoteBackups';
  $('wdPass').type = 'password';
  $('btnToggleWdPass').innerHTML = svgIcon('eye', 'sm');
  $('webdavModeNotice').innerHTML = IS_TAURI ? t('wd_notice_native') : t('wd_notice_preview');
  renderWebdavList();
  openModal('modalWebdav');
  $('wdUrl').focus();
}

function renderWebdavList() {
  const box = $('webdavBackupList');
  if (!state.webdavSnaps.length) {
    box.innerHTML = `<div class="text-muted" style="padding:8px 0">${escapeHtml(t('wd_snap_empty'))}</div>`;
    return;
  }
  box.innerHTML = state.webdavSnaps.map(s => {
    const escName = escapeHtml(s.filename);
    return `
      <div class="snap-item">
        <div style="min-width:0">
          <div class="truncate" style="font-weight:600">${escName}</div>
          <div class="text-muted" style="font-size:11px">${s.lastModified ? escapeHtml(s.lastModified) : fmtTime(s.createdAt)}${s.noteCount ? t('wd_snap_notes', { n: s.noteCount }) : ''}${s.sizeBytes > 0 ? ' · ' + fmtBytes(s.sizeBytes) : ''}</div>
        </div>
        <div style="display:flex;gap:4px;flex-shrink:0">
          <button type="button" data-wd-restore="${escName}" class="btn-secondary btn-sm">${escapeHtml(t('btn_restore'))}</button>
          <button type="button" data-wd-delete="${escName}" class="btn-secondary btn-sm" style="color:var(--danger)" title="${escapeHtml(t('tip_del_snap'))}" aria-label="${escapeHtml(t('tip_del_snap'))}">✕</button>
        </div>
      </div>
    `;
  }).join('');
}

// --- Event Bindings ---
function bindEvents() {
  syncRuntimeBadge();

  // Custom Frameless Window Titlebar Controls (Tauri 2 Desktop)
  const isAndroid = /Android/i.test(navigator.userAgent || '');
  if (isAndroid) document.body.classList.add('is-android');
  const getTauriWin = () => {
    try {
      if (window.__TAURI__ && window.__TAURI__.window && typeof window.__TAURI__.window.getCurrentWindow === 'function') {
        return window.__TAURI__.window.getCurrentWindow();
      }
    } catch (_) {}
    return null;
  };
  const tauriWin = IS_TAURI && !isAndroid ? getTauriWin() : null;
  let lastWinMaxState = null;
  let lastWinMaxLang = '';
  const syncWinMaxIcon = async () => {
    const btn = $('btnWinMax');
    if (!btn) return;
    let isMax = false;
    if (tauriWin && typeof tauriWin.isMaximized === 'function') {
      try { isMax = await tauriWin.isMaximized(); } catch (_) {}
    } else {
      isMax = Boolean(document.fullscreenElement);
    }
    if (isMax === lastWinMaxState && state.lang === lastWinMaxLang) return;
    lastWinMaxState = isMax;
    lastWinMaxLang = state.lang;
    const tip = t(isMax ? 'tip_win_restore' : 'tip_win_max');
    btn.title = tip;
    btn.setAttribute('aria-label', tip);
    btn.innerHTML = isMax
      ? '<svg viewBox="0 0 12 12"><rect x="3.5" y="1.5" width="7" height="7" rx="1"/><path d="M8.5 8.5v1.5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1H4"/></svg>'
      : '<svg viewBox="0 0 12 12"><rect x="2" y="2" width="8" height="8" rx="1"/></svg>';
  };
  const btnWinMin = $('btnWinMin');
  const btnWinMax = $('btnWinMax');
  const btnWinClose = $('btnWinClose');
  const dragRegions = [$('brandDragBar'), $('listDragBar'), $('editorDragRow')].filter(Boolean);
  if (btnWinMin) {
    btnWinMin.addEventListener('click', () => {
      if (tauriWin && typeof tauriWin.minimize === 'function') tauriWin.minimize().catch(() => {});
    });
  }
  if (btnWinMax) {
    btnWinMax.addEventListener('click', async () => {
      if (tauriWin && typeof tauriWin.toggleMaximize === 'function') {
        await tauriWin.toggleMaximize().catch(() => {});
        syncWinMaxIcon();
      } else if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      } else if (document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen().catch(() => {});
      }
    });
  }
  let closingWindow = false;
  if (btnWinClose) {
    btnWinClose.addEventListener('click', async () => {
      if (closingWindow) return;
      closingWindow = true;
      try {
        if (IS_TAURI) {
          const flushPromise = Promise.allSettled([
            flushPersistNow(),
            flushPortableSettingsNow()
          ]);
          await Promise.race([flushPromise, new Promise(r => setTimeout(r, 1200))]);
        } else {
          flushPersistOnUnload();
        }
        if (tauriWin && typeof tauriWin.close === 'function') await tauriWin.close().catch(() => {});
        else window.close();
      } finally {
        closingWindow = false;
      }
    });
  }
  dragRegions.forEach(reg => {
    reg.addEventListener('dblclick', e => {
      if (e.target.closest('button, input, select')) return;
      if (btnWinMax) btnWinMax.click();
    });
  });
  syncWinMaxIconRef = syncWinMaxIcon;
  if (tauriWin && typeof tauriWin.onResized === 'function') {
    let winResizeTimer = null;
    tauriWin.onResized(() => {
      if (winResizeTimer) clearTimeout(winResizeTimer);
      winResizeTimer = setTimeout(() => { winResizeTimer = null; syncWinMaxIcon(); }, 120);
    }).catch(() => {});
    syncWinMaxIcon();
  } else {
    document.addEventListener('fullscreenchange', syncWinMaxIcon);
  }

  // Theme toggle & Settings modal sync
  const syncThemeIcon = () => {
    const isDark = document.documentElement.classList.contains('dark');
    $('btnThemeToggle').innerHTML = isDark ? svgIcon('sun') : svgIcon('moon');
  };
  const syncSettingsModalState = () => {
    const curThemeMode = state.themeMode || (document.documentElement.classList.contains('dark') ? 'dark' : 'light');
    document.querySelectorAll('[data-set-theme]').forEach(b => b.classList.toggle('active', b.dataset.setTheme === curThemeMode));
    document.querySelectorAll('[data-set-lang]').forEach(b => b.classList.toggle('active', b.dataset.setLang === state.lang));
    document.querySelectorAll('[data-set-defaultmode]').forEach(b => b.classList.toggle('active', b.dataset.setDefaultmode === state.defaultViewMode));
    document.querySelectorAll('[data-set-fontsize]').forEach(b => b.classList.toggle('active', Number(b.dataset.setFontsize) === Number(state.editorFontSize)));
    document.querySelectorAll('[data-set-lineheight]').forEach(b => b.classList.toggle('active', Number(b.dataset.setLineheight) === Number(state.editorLineHeight)));
    document.querySelectorAll('[data-set-autosave]').forEach(b => b.classList.toggle('active', Number(b.dataset.setAutosave) === Number(state.autoSaveMs)));
    const lnToggle = $('toggleShowLineNumbers');
    if (lnToggle) lnToggle.checked = Boolean(state.showLineNumbers);
    const outToggle = $('toggleDefaultOutline');
    if (outToggle) outToggle.checked = Boolean(state.showOutline);
    const isDesktopTauri = IS_TAURI && !isAndroid;
    const trayRow = $('setCloseToTrayRow');
    if (trayRow) trayRow.classList.toggle('hidden', !isDesktopTauri);
    const trayToggle = $('toggleCloseToTray');
    if (trayToggle) trayToggle.checked = Boolean(state.closeToTray);
    const about = $('settingsAboutBox');
    if (about) {
      const modeLabel = IS_TAURI && state.portableInfo && state.portableInfo.data_dir
        ? (state.portableInfo.is_portable ? t('badge_portable') : t('badge_native'))
        : (IS_TAURI ? t('badge_native') : t('badge_preview'));
      const dirInfo = state.portableInfo && state.portableInfo.data_dir
        ? `<div class="truncate" title="${escapeHtml(state.portableInfo.data_dir)}">${escapeHtml(t('badge_data_dir_prefix'))}<code>${escapeHtml(state.portableInfo.data_dir)}</code></div>`
        : '';
      about.innerHTML = `<div><strong>KeloNote v${escapeHtml(APP_VERSION)}</strong> · ${escapeHtml(modeLabel)} · ${escapeHtml(t('stat_storage', { size: fmtBytes(cachedWorkspaceBytes) }))}</div>${dirInfo}<div style="margin-top:2px">MIT License · snhun@qq.com</div>`;
    }
  };
  const setThemeMode = (mode) => {
    applyThemeMode(mode);
    try { localStorage.setItem(THEME_KEY, state.themeMode); } catch (_) {}
    persistPortableSettings();
    syncThemeIcon();
    syncSettingsModalState();
  };
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onSysThemeChange = () => { if (state.themeMode === 'system') setThemeMode('system'); };
    if (mq.addEventListener) mq.addEventListener('change', onSysThemeChange);
  }
  const openSettingsModal = () => {
    syncSettingsModalState();
    openModal('modalSettings');
    refreshStorageBytes().then(() => {
      if (!$('modalSettings').classList.contains('hidden')) syncSettingsModalState();
    });
  };
  $('btnThemeToggle').addEventListener('click', () => {
    setThemeMode(document.documentElement.classList.contains('dark') ? 'light' : 'dark');
  });
  $('btnShortcuts').addEventListener('click', () => openModal('modalShortcuts'));
  $('btnSettings').addEventListener('click', openSettingsModal);
  $('btnMobileSettings').addEventListener('click', openSettingsModal);
  $('setThemeGroup').addEventListener('click', e => {
    const b = e.target.closest('[data-set-theme]');
    if (b) setThemeMode(b.dataset.setTheme);
  });
  $('setLangGroup').addEventListener('click', e => {
    const b = e.target.closest('[data-set-lang]');
    if (!b || b.dataset.setLang === state.lang) return;
    state.lang = b.dataset.setLang;
    try { localStorage.setItem(LANG_KEY, state.lang); } catch (_) {}
    persistPortableSettings();
    applyI18n();
    syncSettingsModalState();
    showToast(t('toast_lang_switched'), 'success');
  });
  $('setDefaultModeGroup').addEventListener('click', e => {
    const b = e.target.closest('[data-set-defaultmode]');
    if (!b) return;
    syncWysiwygToNote(false);
    state.defaultViewMode = b.dataset.setDefaultmode;
    state.viewMode = state.defaultViewMode;
    saveUiPrefs();
    syncSettingsModalState();
    renderEditor();
  });
  $('setFontSizeGroup').addEventListener('click', e => {
    const b = e.target.closest('[data-set-fontsize]');
    if (!b) return;
    state.editorFontSize = Number(b.dataset.setFontsize);
    applyTypographyPrefs();
    saveUiPrefs();
    syncSettingsModalState();
  });
  $('setLineHeightGroup').addEventListener('click', e => {
    const b = e.target.closest('[data-set-lineheight]');
    if (!b) return;
    state.editorLineHeight = Number(b.dataset.setLineheight);
    applyTypographyPrefs();
    saveUiPrefs();
    syncSettingsModalState();
  });
  $('toggleCloseToTray').addEventListener('change', e => {
    state.closeToTray = Boolean(e.target.checked);
    saveUiPrefs();
    if (IS_TAURI) {
      tauriInvoke('set_close_to_tray', { enabled: state.closeToTray }).catch(() => {});
    }
    persistPortableSettings(true);
  });
  $('toggleShowLineNumbers').addEventListener('change', e => {
    state.showLineNumbers = Boolean(e.target.checked);
    applyTypographyPrefs();
    saveUiPrefs();
  });
  $('toggleDefaultOutline').addEventListener('change', e => {
    const want = Boolean(e.target.checked);
    if (want !== state.showOutline) toggleOutline();
  });
  $('setAutoSaveGroup').addEventListener('click', e => {
    const b = e.target.closest('[data-set-autosave]');
    if (!b) return;
    state.autoSaveMs = Number(b.dataset.setAutosave);
    saveUiPrefs();
    syncSettingsModalState();
  });
  $('btnSettingsZip').addEventListener('click', () => { closeModal('modalSettings'); openZipModal(); });
  $('btnSettingsWebdav').addEventListener('click', () => {
    closeModal('modalSettings');
    renderWebdavModal();
    if (IS_TAURI && !state.webdavSnaps.length && state.webdavConfig.url && state.webdavConfig.username) {
      const cfg = readWebdavForm();
      if (validateWebdavUrl(cfg)) syncRemoteWebdavList(cfg).catch(() => {});
    }
  });
  $('btnApplySettings').addEventListener('click', () => {
    saveUiPrefs();
    persistPortableSettings(true);
    closeModal('modalSettings');
    showToast(t('toast_settings_applied'), 'success');
  });
  syncThemeIcon();

  // Mobile drawers
  const paneSidebar = $('paneSidebar');
  const paneList = $('paneList');
  $('btnToggleSidebar').addEventListener('click', () => {
    paneSidebar.classList.toggle('mobile-hidden');
    paneList.classList.add('mobile-hidden');
  });
  $('btnToggleList').addEventListener('click', () => {
    paneList.classList.toggle('mobile-hidden');
    paneSidebar.classList.add('mobile-hidden');
  });
  const editorMainEl = document.querySelector('.pane-editor');
  if (editorMainEl) {
    editorMainEl.addEventListener('click', () => {
      if (window.innerWidth <= 1024) {
        paneSidebar.classList.add('mobile-hidden');
        paneList.classList.add('mobile-hidden');
      }
    });
  }

  // Quick nav (no need to re-render editor when selected note didn't change)
  $('quickNavList').addEventListener('click', e => {
    const item = e.target.closest('[data-filter-type]');
    if (!item) return;
    state.filterType = item.dataset.filterType;
    state.filterValue = null;
    paneSidebar.classList.add('mobile-hidden');
    updateSidebarActiveState();
    renderNoteList();
  });

  const deleteNotebookById = (id) => {
    if (state.notebooks.length <= 1) return;
    const nb = notebookById.get(id);
    openConfirm(t('confirm_del_nb_title'), t('confirm_del_nb_msg', { title: nb ? nb.title : '' }), () => {
      const parentOfDeleted = nb && nb.parent_id && nb.parent_id !== id && notebookById.has(nb.parent_id) ? nb.parent_id : null;
      const fallback = parentOfDeleted || state.notebooks.find(n => n.id !== id).id;
      state.notes.forEach(n => { if (n.notebook_id === id) n.notebook_id = fallback; });
      if (state.collapsedNotebooks.delete(id)) saveUiPrefs();
      state.notebooks = state.notebooks.filter(n => n.id !== id);
      state.notebooks.forEach(n => { if (n.parent_id === id) n.parent_id = parentOfDeleted; });
      rebuildIndexes();
      if (state.filterType === 'notebook' && state.filterValue === id) {
        state.filterType = 'all'; state.filterValue = null;
      }
      persistImmediate(() => tauriInvoke('delete_notebook', { id, fallbackNotebookId: fallback }));
      renderAll();
      showToast(t('toast_nb_deleted'));
    });
  };

  // Notebooks: collapse/expand & select (edit/delete via right-click / long-press context menu)
  $('notebookList').addEventListener('click', e => {
    const toggleBtn = e.target.closest('[data-toggle-nb]');
    if (toggleBtn) {
      e.stopPropagation();
      const id = toggleBtn.dataset.toggleNb;
      if (state.collapsedNotebooks.has(id)) state.collapsedNotebooks.delete(id);
      else state.collapsedNotebooks.add(id);
      saveUiPrefs();
      renderSidebar();
      if (state.filterType === 'notebook' && state.filterValue === id) renderNoteList();
      return;
    }
    const item = e.target.closest('[data-nb-id]');
    if (!item) return;
    state.filterType = 'notebook';
    state.filterValue = item.dataset.nbId;
    paneSidebar.classList.add('mobile-hidden');
    updateSidebarActiveState();
    renderNoteList();
  });

  // Drag-and-drop note cards onto notebooks to move notes effortlessly
  let draggedNoteId = null;
  $('notebookList').addEventListener('dragover', e => {
    if (!draggedNoteId) return;
    const item = e.target.closest('.nb-tree-item[data-nb-id]');
    if (!item) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (!item.classList.contains('drop-target')) {
      $('notebookList').querySelectorAll('.nb-tree-item.drop-target').forEach(el => el.classList.remove('drop-target'));
      item.classList.add('drop-target');
    }
  });
  $('notebookList').addEventListener('dragleave', e => {
    const item = e.target.closest('.nb-tree-item[data-nb-id]');
    if (item && !item.contains(e.relatedTarget)) item.classList.remove('drop-target');
  });
  $('notebookList').addEventListener('drop', e => {
    const item = e.target.closest('.nb-tree-item[data-nb-id]');
    $('notebookList').querySelectorAll('.nb-tree-item.drop-target').forEach(el => el.classList.remove('drop-target'));
    if (!item || !draggedNoteId) return;
    e.preventDefault();
    e.stopPropagation();
    const noteId = draggedNoteId;
    draggedNoteId = null;
    const targetNbId = item.dataset.nbId;
    const note = noteById.get(noteId);
    if (!note || note.is_trashed || !targetNbId || note.notebook_id === targetNbId) return;
    note.notebook_id = targetNbId;
    note.updated_at = nowMs();
    saveNoteImmediate(note);
    if (state.selectedNoteId === note.id) renderTitleDisplay(note);
    renderSidebar();
    renderNoteList();
    const nb = notebookById.get(targetNbId);
    showToast(t('toast_note_moved', { title: nb ? nb.title : '' }), 'success');
  });

  // Tags cloud
  $('tagCloud').addEventListener('click', e => {
    const btn = e.target.closest('[data-tag-filter]');
    if (!btn) return;
    const tag = btn.dataset.tagFilter;
    if (state.filterType === 'tag' && state.filterValue === tag) {
      state.filterType = 'all'; state.filterValue = null;
    } else {
      state.filterType = 'tag'; state.filterValue = tag;
    }
    paneSidebar.classList.add('mobile-hidden');
    updateSidebarActiveState();
    renderNoteList();
  });

  // Progressive scroll loading for large note lists
  const noteListEl = $('noteListContainer');
  noteListEl.addEventListener('scroll', () => {
    if (renderedListCount < currentFilteredNotes.length && noteListEl.scrollTop + noteListEl.clientHeight >= noteListEl.scrollHeight - 240) {
      appendMoreNoteCards();
    }
  }, { passive: true });

  // Drag note card to notebook
  noteListEl.addEventListener('dragstart', e => {
    const card = e.target.closest('.note-card[data-note-id]');
    if (!card || card.getAttribute('draggable') !== 'true') return;
    draggedNoteId = card.dataset.noteId;
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('application/x-kelonote-note-id', draggedNoteId);
    }
  });
  noteListEl.addEventListener('dragend', () => {
    draggedNoteId = null;
    $('notebookList').querySelectorAll('.nb-tree-item.drop-target').forEach(el => el.classList.remove('drop-target'));
  });

  // Note list clicks, mini-tag filter & inline todo checkbox
  noteListEl.addEventListener('click', e => {
    const tagEl = e.target.closest('[data-card-tag]');
    if (tagEl) {
      e.stopPropagation();
      const tag = tagEl.dataset.cardTag;
      state.filterType = 'tag';
      state.filterValue = tag;
      updateSidebarActiveState();
      renderNoteList();
      return;
    }
    const cb = e.target.closest('[data-list-todo]');
    if (cb) {
      e.stopPropagation();
      const n = noteById.get(cb.dataset.listTodo);
      if (n && !n.is_trashed) {
        n.todo_completed = cb.checked;
        n.updated_at = nowMs();
        saveNoteImmediate(n);
        if (state.selectedNoteId === n.id && $('statUpdated')) {
          $('statUpdated').textContent = t('stat_updated', { time: fmtTime(n.updated_at) });
        }
        renderSidebar();
        renderNoteList();
      }
      return;
    }
    const card = e.target.closest('[data-note-id]');
    if (!card) return;
    if (state.selectedNoteId === card.dataset.noteId) {
      paneList.classList.add('mobile-hidden');
      return;
    }
    syncWysiwygToNote(false);
    flushPersistNow();
    selectNoteInPlace(card.dataset.noteId);
    paneList.classList.add('mobile-hidden');
    renderEditor();
  });

  // Empty Trash
  $('btnEmptyTrash').addEventListener('click', () => {
    openConfirm(t('confirm_empty_trash_title'), t('confirm_empty_trash_msg'), () => {
      for (const n of state.notes) { if (n.is_trashed) pendingNotes.delete(n.id); }
      state.notes = state.notes.filter(n => !n.is_trashed);
      rebuildIndexes();
      if (!noteById.has(state.selectedNoteId)) {
        const nextVisible = getFilteredNotes()[0];
        state.selectedNoteId = nextVisible ? nextVisible.id : null;
      }
      persistImmediate(() => tauriInvoke('empty_trash'));
      renderAll();
      showToast(t('toast_trash_emptied'));
    });
  });

  // Debounced local multi-keyword search & sort
  const searchInput = $('searchInput');
  const btnClearSearch = $('btnClearSearch');
  searchInput.addEventListener('input', () => {
    state.searchQuery = searchInput.value;
    btnClearSearch.classList.toggle('hidden', !state.searchQuery);
    if (searchTimer) clearTimeout(searchTimer);
    const q = state.searchQuery.trim();
    if (!q) {
      searchReqSeq++;
      remoteSearchIds = null;
      remoteSearchQuery = '';
    }
    searchTimer = setTimeout(async () => {
      searchTimer = null;
      if (IS_TAURI && state.notes.length >= 200 && state.filterType !== 'trash' && q) {
        const reqSeq = ++searchReqSeq;
        try {
          const ids = await tauriInvoke('search_note_ids', { query: q });
          if (reqSeq !== searchReqSeq || state.searchQuery.trim() !== q) return;
          remoteSearchIds = new Set(Array.isArray(ids) ? ids : []);
          remoteSearchQuery = q;
        } catch (_) {
          if (reqSeq !== searchReqSeq) return;
          remoteSearchIds = null;
          remoteSearchQuery = '';
        }
      } else {
        remoteSearchIds = null;
        remoteSearchQuery = '';
      }
      renderNoteList();
    }, 90);
  });
  const clearSearch = () => {
    resetSearchState();
    renderNoteList();
  };
  btnClearSearch.addEventListener('click', clearSearch);
  searchInput.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape' && state.searchQuery) {
      e.preventDefault();
      e.stopPropagation();
      clearSearch();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const filtered = getFilteredNotes();
      if (!filtered.length) return;
      e.preventDefault();
      const curIdx = filtered.findIndex(n => n.id === state.selectedNoteId);
      const nextIdx = e.key === 'ArrowDown'
        ? Math.min(filtered.length - 1, curIdx + 1)
        : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
      syncWysiwygToNote(false);
      flushPersistNow();
      selectNoteInPlace(filtered[nextIdx].id);
      renderEditor();
    }
  });
  $('sortSelect').addEventListener('change', e => {
    state.sortBy = e.target.value;
    saveUiPrefs();
    renderNoteList();
  });
  $('nbSortSelect').addEventListener('change', e => {
    state.nbSortBy = e.target.value;
    saveUiPrefs();
    renderSidebar();
  });

  // Create Note / Todo
  $('btnNewNote').addEventListener('click', () => createNewNote(false));
  $('btnNewTodo').addEventListener('click', () => createNewNote(true));
  $('btnEmptyNewNote').addEventListener('click', () => createNewNote(false));

  // Debounced editor inputs
  $('noteTitleInput').addEventListener('input', e => {
    const note = getSelectedNote();
    if (!note || note.is_trashed) return;
    note.title = e.target.value;
    note.updated_at = nowMs();
    schedulePersist(note);
    updateActiveCardInPlace(note);
  });
  $('noteTitleDisplay').addEventListener('click', () => {
    const note = getSelectedNote();
    if (note && !note.is_trashed) setTitleEditMode(true);
  });
  $('noteTitleInput').addEventListener('blur', scheduleTitleTagsCloseCheck);
  $('tagsBar').addEventListener('focusout', scheduleTitleTagsCloseCheck);
  $('tagsBar').addEventListener('mousedown', e => {
    if (titleTagsBlurTimer) { clearTimeout(titleTagsBlurTimer); titleTagsBlurTimer = null; }
    if (!e.target.closest('input, button')) {
      e.preventDefault();
      $('tagInput').focus();
    }
  });
  $('noteTitleInput').addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setTitleEditMode(false);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      setTitleEditMode(false);
      const note = getSelectedNote();
      if (state.viewMode === 'wysiwyg' && note && !note.is_trashed) {
        if (!lpBlocks.length) lpBlocks = [{ raw: '', startLine: 1 }];
        renderLivePreviewBlocks(note, 0, lpBlocks[0].raw.length);
      } else {
        const ta = $('noteBodyInput');
        ta.focus();
        if (ta.value === '- [ ] ') ta.setSelectionRange(ta.value.length, ta.value.length);
      }
    }
  });

  const bodyInput = $('noteBodyInput');
  $('editorGutter').addEventListener('click', e => {
    const lineEl = e.target.closest('.gutter-line[data-line-idx]');
    if (!lineEl) return;
    const targetLine = Number(lineEl.dataset.lineIdx);
    const val = bodyInput.value || '';
    let pos = 0;
    let cur = 0;
    while (cur < targetLine && pos < val.length) {
      const nl = val.indexOf('\n', pos);
      if (nl === -1) { pos = val.length; break; }
      pos = nl + 1;
      cur++;
    }
    bodyInput.focus();
    bodyInput.setSelectionRange(pos, pos);
    updateEditorActiveLinePosition();
  });
  if (typeof ResizeObserver !== 'undefined') {
    let gutterResizeRaf = null;
    new ResizeObserver(() => {
      if (gutterResizeRaf) return;
      gutterResizeRaf = requestAnimationFrame(() => {
        gutterResizeRaf = null;
        updateEditorGutter(true);
      });
    }).observe(bodyInput);
  }
  bodyInput.addEventListener('input', e => {
    const note = getSelectedNote();
    if (!note || note.is_trashed) return;
    note.body = e.target.value;
    note.updated_at = nowMs();
    scheduleEditorGutterUpdate();
    schedulePersist(note);
    schedulePreviewUpdate(note);
  });
  const updateSelectionStat = () => {
    const note = getSelectedNote();
    if (note) updateCharStat(note);
    updateEditorActiveLinePosition();
  };
  bodyInput.addEventListener('click', updateEditorActiveLinePosition);
  bodyInput.addEventListener('focus', updateEditorActiveLinePosition);
  bodyInput.addEventListener('mouseup', updateSelectionStat);
  bodyInput.addEventListener('keyup', e => {
    updateEditorActiveLinePosition();
    if (e.shiftKey || e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a')) {
      updateSelectionStat();
    }
  });
  const previewPaneEl = $('previewPane');
  let editOutlineSpyRaf = null;
  bodyInput.addEventListener('scroll', () => {
    syncEditorScrollVisuals();
    if (state.viewMode === 'edit' && state.showOutline && currentHeadings.length && !editOutlineSpyRaf) {
      editOutlineSpyRaf = requestAnimationFrame(() => {
        editOutlineSpyRaf = null;
        const baseLineH = getEditorLineHeightPx();
        const targetY = bodyInput.scrollTop + 48;
        let bestIdx = 0;
        for (let hi = 0; hi < currentHeadings.length; hi++) {
          const ln = currentHeadings[hi].lineIdx !== undefined ? currentHeadings[hi].lineIdx : 0;
          const top = editorLineMetrics.tops[ln] !== undefined
            ? editorLineMetrics.tops[ln]
            : ((editorLineMetrics.padTop || 20) + ln * baseLineH);
          if (top <= targetY) bestIdx = hi;
          else break;
        }
        if (bestIdx !== activeOutlineIdx) setActiveOutlineItem(bestIdx);
      });
    }
    if (state.viewMode !== 'split' || scrollRaf || performance.now() < suppressScrollSyncUntil) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = null;
      if (performance.now() < suppressScrollSyncUntil) return;
      const maxEd = bodyInput.scrollHeight - bodyInput.clientHeight;
      const maxPv = previewPaneEl.scrollHeight - previewPaneEl.clientHeight;
      if (maxEd > 0 && maxPv > 0) previewPaneEl.scrollTop = (bodyInput.scrollTop / maxEd) * maxPv;
    });
  }, { passive: true });
  const handleMarkdownTab = (ta, e) => {
    e.preventDefault();
    const s = ta.selectionStart;
    const end = ta.selectionEnd;
    const val = ta.value;
    if (e.shiftKey || s !== end) {
      const blockStart = val.lastIndexOf('\n', s - 1) + 1;
      const blockEndIdx = val.indexOf('\n', end > s && val[end - 1] === '\n' ? end - 1 : end);
      const blockEnd = blockEndIdx === -1 ? val.length : blockEndIdx;
      const block = val.slice(blockStart, blockEnd);
      const lines = block.split('\n');
      if (e.shiftKey) {
        let firstDelta = 0;
        let totalDelta = 0;
        const nextLines = lines.map((ln, idx) => {
          const removed = ln.startsWith('  ') ? 2 : (ln.startsWith('\t') || ln.startsWith(' ') ? 1 : 0);
          if (idx === 0) firstDelta = removed;
          totalDelta += removed;
          return ln.slice(removed);
        });
        if (totalDelta > 0) {
          replaceTextareaRange(
            ta,
            blockStart,
            blockEnd,
            nextLines.join('\n'),
            Math.max(blockStart, s - firstDelta),
            Math.max(blockStart, end - totalDelta)
          );
        }
      } else {
        const nextLines = lines.map(ln => '  ' + ln);
        replaceTextareaRange(
          ta,
          blockStart,
          blockEnd,
          nextLines.join('\n'),
          s + 2,
          end + lines.length * 2
        );
      }
    } else {
      replaceTextareaRange(ta, s, end, '  ', s + 2, s + 2);
    }
  };

  const handleMarkdownEnter = (ta, e) => {
    const s = ta.selectionStart;
    if (s !== ta.selectionEnd) return false;
    const val = ta.value;
    const lineStart = val.lastIndexOf('\n', s - 1) + 1;
    const nextNl = val.indexOf('\n', s);
    const trailingText = val.slice(s, nextNl === -1 ? val.length : nextNl);
    const currentLine = val.slice(lineStart, s);
    const taskMatch = currentLine.match(/^(\s*[-*+]\s+\[[ xX]\]\s+)(.*)$/);
    const ulMatch = !taskMatch && currentLine.match(/^(\s*[-*+]\s+)(.*)$/);
    const olMatch = !taskMatch && !ulMatch && currentLine.match(/^(\s*)(\d+)\.\s+(.*)$/);
    const bqMatch = !taskMatch && !ulMatch && !olMatch && currentLine.match(/^(\s*>\s+)(.*)$/);
    const m = taskMatch || ulMatch || olMatch || bqMatch;
    if (!m) return false;
    e.preventDefault();
    const prefixContent = olMatch ? m[3] : m[2];
    const isEmptyItem = prefixContent.trim() === '' && trailingText.trim() === '';
    if (isEmptyItem) {
      replaceTextareaRange(ta, lineStart, s, '', lineStart, lineStart);
    } else {
      const nextPrefix = taskMatch
        ? m[1].replace(/\[[ xX]\]/, '[ ]')
        : (ulMatch || bqMatch)
          ? m[1]
          : `${m[1]}${Number(m[2]) + 1}. `;
      replaceTextareaRange(ta, s, s, '\n' + nextPrefix, s + 1 + nextPrefix.length, s + 1 + nextPrefix.length);
    }
    return true;
  };



  const handleSmartPaste = (ta, e) => {
    if (!ta || ta.readOnly || !e.clipboardData) return;
    const items = Array.from(e.clipboardData.items || []);
    const imgItem = items.find(it => it.kind === 'file' && /^image\//i.test(it.type));
    if (imgItem) {
      const file = imgItem.getAsFile();
      if (!file) return;
      e.preventDefault();
      const originNoteId = state.selectedNoteId;
      const s = ta.selectionStart;
      const end = ta.selectionEnd;
      compressImageToDataUrl(file, t('err_img_too_big'))
        .then(dataUrl => {
          if (!ta.isConnected || state.selectedNoteId !== originNoteId) return;
          const alt = (file.name || 'image').replace(/\.[^.]+$/, '').replace(/[\[\]]/g, '') || 'image';
          const md = `![${alt}](${dataUrl})`;
          replaceTextareaRange(ta, s, end, md, s + md.length, s + md.length);
          showToast(t('toast_img_pasted'), 'success');
        })
        .catch(err => {
          showToast(err && err.message ? err.message : t('err_img_too_big'), 'error');
        });
      return;
    }
    const s = ta.selectionStart;
    const end = ta.selectionEnd;
    if (end > s) {
      const pasted = (e.clipboardData.getData('text/plain') || '').trim();
      if (/^https?:\/\/\S+$/i.test(pasted)) {
        const selText = ta.value.slice(s, end);
        if (selText && !selText.includes('\n') && !/^https?:\/\//i.test(selText.trim())) {
          e.preventDefault();
          const linked = `[${selText}](${pasted})`;
          replaceTextareaRange(ta, s, end, linked, s + linked.length, s + linked.length);
        }
      }
    }
  };
  bodyInput.addEventListener('paste', e => handleSmartPaste(bodyInput, e));

  const WRAP_PAIRS = { '`': '`', '*': '*', '_': '_', '~': '~', '(': ')', '[': ']', '"': '"' };
  const handleSelectionWrap = (ta, e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    const close = WRAP_PAIRS[e.key];
    if (!close || ta.selectionEnd <= ta.selectionStart) return false;
    e.preventDefault();
    const s = ta.selectionStart;
    const end = ta.selectionEnd;
    const sel = ta.value.slice(s, end);
    replaceTextareaRange(ta, s, end, e.key + sel + close, s + 1, end + 1);
    return true;
  };

  bodyInput.addEventListener('keydown', e => {
    if (bodyInput.readOnly || e.isComposing || e.keyCode === 229) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'b') { e.preventDefault(); insertMarkdownSnippet('bold'); return; }
      if (k === 'i') { e.preventDefault(); insertMarkdownSnippet('italic'); return; }
    }
    if (handleSelectionWrap(bodyInput, e)) return;
    if (e.key === 'Tab') {
      handleMarkdownTab(bodyInput, e);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      handleMarkdownEnter(bodyInput, e);
    }
  });

  // Preview interactions: task checkbox toggle (skips fenced code blocks) + code block copy
  $('previewPane').addEventListener('change', e => {
    const cb = e.target.closest('input[data-task-idx]');
    if (!cb) return;
    const note = getSelectedNote();
    if (!note || note.is_trashed) { cb.checked = !cb.checked; return; }
    const targetIdx = Number(cb.dataset.taskIdx);
    note.body = toggleTaskCheckboxInMarkdown(note.body, targetIdx, cb.checked);
    note.updated_at = nowMs();
    lastPreviewKey = { body: note.body, readOnly: Boolean(note.is_trashed) };
    $('noteBodyInput').value = note.body;
    if (cb.nextElementSibling) cb.nextElementSibling.classList.toggle('task-done', cb.checked);
    noteMetricsCache.delete(note);
    const m = getNoteMetrics(note);
    updateCharStat(note, m);
    $('statLines').textContent = t('stat_lines', { n: m.lines });
    updateActiveCardInPlace(note);
    saveNoteImmediate(note);
  });

  const handleCodeCopyClick = e => {
    const copyBtn = e.target.closest('[data-copy-code]');
    if (!copyBtn) return false;
    const codeEl = copyBtn.parentElement && copyBtn.parentElement.querySelector('code');
    if (!codeEl) return true;
    const text = codeEl.textContent || '';
    copyTextToClipboard(text, () => {
      copyBtn.textContent = t('code_copied');
      setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = t('code_copy'); }, 1400);
    });
    return true;
  };
  $('previewPane').addEventListener('click', handleCodeCopyClick);

  // Note metadata action helpers (accessible via More menu & context menu)
  const toggleTodoSelectedNote = () => {
    const note = getSelectedNote();
    if (!note || note.is_trashed) return;
    if (!note.is_todo) { note.is_todo = true; note.todo_completed = false; }
    else if (!note.todo_completed) { note.todo_completed = true; }
    else { note.is_todo = false; note.todo_completed = false; }
    note.updated_at = nowMs();
    saveNoteImmediate(note);
    renderSidebar();
    renderNoteList();
  };
  const togglePinSelectedNote = () => {
    const note = getSelectedNote();
    if (!note || note.is_trashed) return;
    note.is_pinned = !note.is_pinned;
    note.updated_at = nowMs();
    saveNoteImmediate(note);
    renderSidebar();
    renderNoteList();
    renderEditor();
  };
  $('btnQuickPin').addEventListener('click', togglePinSelectedNote);
  $('btnQuickFind').addEventListener('click', () => openFindBar(false));
  const openMoveNoteModal = () => {
    const note = getSelectedNote();
    if (!note || note.is_trashed || state.notebooks.length < 2) return;
    const sel = $('moveNoteTargetSelect');
    sel.innerHTML = renderNotebookOptionsHtml(state.notebooks);
    sel.value = note.notebook_id;
    openModal('modalMoveNote');
    sel.focus();
  };
  $('moveNoteTargetSelect').addEventListener('keydown', e => {
    if (!e.isComposing && e.keyCode !== 229 && e.key === 'Enter') {
      e.preventDefault();
      $('btnConfirmMoveNote').click();
    }
  });
  $('btnConfirmMoveNote').addEventListener('click', () => {
    const note = getSelectedNote();
    const targetId = $('moveNoteTargetSelect').value;
    closeModal('modalMoveNote');
    if (!note || note.is_trashed || !targetId || targetId === note.notebook_id) return;
    note.notebook_id = targetId;
    note.updated_at = nowMs();
    saveNoteImmediate(note);
    renderTitleDisplay(note);
    renderSidebar();
    renderNoteList();
    const nb = notebookById.get(targetId);
    showToast(t('toast_note_moved', { title: nb ? nb.title : '' }), 'success');
  });
  const duplicateSelectedNote = () => {
    if (typeof flushWysiwygPending === 'function') flushWysiwygPending();
    const src = getSelectedNote();
    if (!src) return;
    const now = nowMs();
    const copy = {
      ...src,
      id: uid(),
      title: (src.title || t('untitled_note')) + t('dup_suffix'),
      tags: [...(src.tags || [])],
      is_trashed: false,
      created_at: now,
      updated_at: now
    };
    state.notes.unshift(copy);
    noteById.set(copy.id, copy);
    remoteSearchIds = null;
    remoteSearchQuery = '';
    if (state.filterType === 'trash') {
      state.filterType = 'all';
      state.filterValue = null;
    }
    state.selectedNoteId = copy.id;
    saveNoteImmediate(copy);
    renderAll();
    showToast(t('toast_duplicated'), 'success');
  };
  const exportSelectedNoteMd = () => {
    if (typeof flushWysiwygPending === 'function') flushWysiwygPending();
    const note = getSelectedNote();
    if (!note) return;
    const fname = `${sanitizeFilename(note.title)}.md`;
    triggerDownload(new Blob([formatNoteMarkdown(note)], { type: 'text/markdown;charset=utf-8' }), fname);
    showToast(t('toast_exported_md', { name: fname }), 'success');
  };
  const exportSelectedNoteHtml = () => {
    if (typeof flushWysiwygPending === 'function') flushWysiwygPending();
    const note = getSelectedNote();
    if (!note) return;
    const htmlDoc = buildExportHtmlDocument({ title: note.title, body: note.body, lang: state.lang, t });
    const fname = `${sanitizeFilename(note.title)}.html`;
    triggerDownload(new Blob([htmlDoc], { type: 'text/html;charset=utf-8' }), fname);
    showToast(t('toast_exported_html', { name: fname }), 'success');
  };
  const wyPaneEl = $('wysiwygPane');
  const syncWysiwygToNote = (immediate = false, skipSchedule = false) => {
    if (wysiwygSyncTimer) { clearTimeout(wysiwygSyncTimer); wysiwygSyncTimer = null; }
    if (state.viewMode !== 'wysiwyg') return;
    const note = getSelectedNote();
    if (!note || note.is_trashed || note.id !== lastRenderedNoteId) return;
    const activeTa = wyPaneEl.querySelector('textarea[data-lp-input]');
    if (activeTa) {
      const idx = Number(activeTa.dataset.lpInput);
      if (lpBlocks[idx]) lpBlocks[idx].raw = activeTa.value;
    }
    commitLpBlocksToNote(immediate, skipSchedule);
  };
  flushWysiwygPending = () => syncWysiwygToNote(false, true);

  // Single-click activation & block switching on mousedown (prevents focusout DOM teardown from swallowing the click)
  wyPaneEl.addEventListener('mousedown', e => {
    if (e.button !== 0) return;
    if (lpFocusOutTimer) { clearTimeout(lpFocusOutTimer); lpFocusOutTimer = null; }
    const note = getSelectedNote();
    if (!note || note.is_trashed) return;
    if (e.target.closest('textarea[data-lp-input]')) return;
    if (e.target.closest('input[type="checkbox"], [data-copy-code]')) return;
    const clickedLink = e.target.closest('a[href]');
    if (clickedLink && (e.ctrlKey || e.metaKey)) return;
    const blkEl = e.target.closest('.lp-block[data-lp-idx]');
    if (blkEl) {
      const idx = Number(blkEl.dataset.lpIdx);
      if (idx !== lpActiveIdx) {
        e.preventDefault();
        syncWysiwygToNote(false);
        renderLivePreviewBlocks(note, idx, null, true);
      }
      return;
    }
    if (e.target.closest('[data-lp-tail]') || e.target === wyPaneEl) {
      e.preventDefault();
      syncWysiwygToNote(false);
      if (!lpBlocks.length || lpBlocks[lpBlocks.length - 1].raw.trim() !== '') {
        lpBlocks.push({ raw: '' });
      }
      renderLivePreviewBlocks(note, lpBlocks.length - 1, 0);
    }
  });

  wyPaneEl.addEventListener('click', e => {
    const note = getSelectedNote();
    if (!note) return;
    if (e.target.closest('input[type="checkbox"]')) return;
    if (handleCodeCopyClick(e)) return;
    const clickedLink = e.target.closest('a[href]');
    if (clickedLink) {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey || note.is_trashed) {
        window.open(clickedLink.href, '_blank', 'noopener,noreferrer');
      }
    }
  });

  wyPaneEl.addEventListener('focusout', e => {
    const ta = e.target.closest('textarea[data-lp-input]');
    if (!ta) return;
    const originNoteId = lastRenderedNoteId;
    if (lpFocusOutTimer) clearTimeout(lpFocusOutTimer);
    lpFocusOutTimer = setTimeout(() => {
      lpFocusOutTimer = null;
      if (state.viewMode !== 'wysiwyg' || lastRenderedNoteId !== originNoteId) return;
      const active = document.activeElement;
      if (active && (active.closest('#wysiwygPane') || active.closest('#mdToolbar') || active.closest('#contextMenu'))) return;
      const note = getSelectedNote();
      if (!note || note.id !== originNoteId) return;
      syncWysiwygToNote(false);
      lpBlocks = splitMarkdownBlocks(note.body);
      renderLivePreviewBlocks(note, -1);
    }, 80);
  });

  const showEditorContextMenu = (e, targetTa, isWysiwyg) => {
    const note = getSelectedNote();
    if (!note) return;
    e.preventDefault();
    const hasTa = Boolean(targetTa);
    const selText = hasTa
      ? targetTa.value.slice(targetTa.selectionStart, targetTa.selectionEnd)
      : (window.getSelection() ? window.getSelection().toString() : '');
    const readOnly = Boolean(note.is_trashed);
    const insertFn = action => isWysiwyg ? insertWysiwygSnippet(action) : insertMarkdownSnippet(action);
    const items = [
      { icon: 'copy', label: t('ctx_copy'), disabled: !selText, onClick: () => copyTextToClipboard(selText) },
      {
        icon: 'scissors',
        label: t('ctx_cut'),
        disabled: !selText || readOnly || !hasTa,
        onClick: () => {
          if (!targetTa) return;
          copyTextToClipboard(selText);
          replaceTextareaRange(targetTa, targetTa.selectionStart, targetTa.selectionEnd, '');
        }
      },
      {
        icon: 'clipboard',
        label: t('ctx_paste'),
        disabled: readOnly || !hasTa,
        onClick: async () => {
          if (targetTa && navigator.clipboard && navigator.clipboard.readText) {
            const originNoteId = note.id;
            const selStart = targetTa.selectionStart;
            const selEnd = targetTa.selectionEnd;
            try {
              const clip = await navigator.clipboard.readText();
              if (clip && targetTa.isConnected && !targetTa.readOnly && state.selectedNoteId === originNoteId) {
                replaceTextareaRange(targetTa, selStart, selEnd, clip);
              }
            } catch (_) {}
          }
        }
      },
      {
        icon: 'checkAll',
        label: t('ctx_select_all'),
        disabled: !hasTa,
        onClick: () => { if (targetTa) { targetTa.focus(); targetTa.select(); } }
      }
    ];
    if (!readOnly) {
      items.push(
        { sep: true },
        { icon: 'bold', label: t('md_bold'), onClick: () => insertFn('bold') },
        { icon: 'italic', label: t('md_italic'), onClick: () => insertFn('italic') },
        { icon: 'code', label: t('md_codeblock'), onClick: () => insertFn('codeblock') },
        { icon: 'checkSquare', label: t('md_task_tip'), onClick: () => insertFn('task') }
      );
    }
    items.push(
      { sep: true },
      { icon: 'search', label: t('ctx_find_replace'), onClick: () => openFindBar(true) }
    );
    showContextMenu(e.clientX, e.clientY, items);
  };

  wyPaneEl.addEventListener('contextmenu', e => {
    showEditorContextMenu(e, wyPaneEl.querySelector('textarea[data-lp-input]'), true);
  });

  const updateWySelectionStat = e => {
    if (!e.target || !e.target.matches('textarea[data-lp-input]')) return;
    const note = getSelectedNote();
    if (note) updateCharStat(note);
  };
  wyPaneEl.addEventListener('mouseup', updateWySelectionStat);
  wyPaneEl.addEventListener('keyup', updateWySelectionStat);
  let wyResizeRaf = null;
  const handleWysiwygResize = () => {
    if (state.viewMode !== 'wysiwyg' || wyResizeRaf) return;
    wyResizeRaf = requestAnimationFrame(() => {
      wyResizeRaf = null;
      const activeTa = wyPaneEl.querySelector('textarea[data-lp-input]');
      if (activeTa) {
        autoSizeLpTextarea(activeTa);
        syncLpActiveGutter(activeTa, Number(activeTa.dataset.lpInput));
      }
    });
  };
  wyPaneEl.addEventListener('paste', e => {
    const ta = e.target.closest('textarea[data-lp-input]');
    if (ta) handleSmartPaste(ta, e);
  });
  wyPaneEl.addEventListener('compositionstart', () => { wysiwygComposing = true; });
  wyPaneEl.addEventListener('compositionend', () => {
    wysiwygComposing = false;
    syncWysiwygToNote(false);
  });

  wyPaneEl.addEventListener('input', e => {
    const ta = e.target.closest('textarea[data-lp-input]');
    if (!ta) return;
    const idx = Number(ta.dataset.lpInput);
    const prevTaH = ta.style.height;
    autoSizeLpTextarea(ta);
    const taHeightChanged = ta.style.height !== prevTaH;
    if (lpBlocks[idx]) {
      const prevLines = countLines(lpBlocks[idx].raw);
      lpBlocks[idx].raw = ta.value;
      const nextLines = countLines(ta.value);
      if (nextLines !== prevLines) {
        computeLpBlockStartLines();
        const lastBlk = lpBlocks[lpBlocks.length - 1];
        const maxLine = lastBlk ? ((lastBlk.startLine || 1) + countLines(lastBlk.raw) - 1) : 1;
        const digits = String(Math.max(1, maxLine)).length;
        wyPaneEl.style.setProperty('--lp-gutter-width', Math.max(42, 22 + digits * 8) + 'px');
        for (let j = idx + 1; j < lpBlocks.length; j++) {
          const subGutter = wyPaneEl.querySelector(`[data-lp-gutter="${j}"]`);
          if (subGutter) {
            const subCnt = countLines(lpBlocks[j].raw);
            subGutter.innerHTML = renderLpGutterHtml(lpBlocks[j].startLine || 1, subCnt);
          }
        }
      }
      if (nextLines !== prevLines || taHeightChanged) {
        syncLpActiveGutter(ta, idx);
      }
    }
    if (wysiwygComposing) return;
    if (wysiwygSyncTimer) clearTimeout(wysiwygSyncTimer);
    wysiwygSyncTimer = setTimeout(() => syncWysiwygToNote(false), 120);
  });

  wyPaneEl.addEventListener('change', e => {
    const cb = e.target.closest('input[type="checkbox"][data-task-idx]');
    if (!cb) return;
    const blkEl = cb.closest('.lp-block[data-lp-idx]');
    const note = getSelectedNote();
    if (!blkEl || !note || note.is_trashed) { cb.checked = !cb.checked; return; }
    const blkIdx = Number(blkEl.dataset.lpIdx);
    const targetIdx = Number(cb.dataset.taskIdx);
    if (!lpBlocks[blkIdx]) return;
    lpBlocks[blkIdx].raw = toggleTaskCheckboxInMarkdown(lpBlocks[blkIdx].raw, targetIdx, cb.checked);
    if (cb.nextElementSibling) cb.nextElementSibling.classList.toggle('task-done', cb.checked);
    commitLpBlocksToNote(true);
  });

  wyPaneEl.addEventListener('keydown', e => {
    const ta = e.target.closest('textarea[data-lp-input]');
    if (!ta || e.isComposing || e.keyCode === 229) return;
    const idx = Number(ta.dataset.lpInput);
    const note = getSelectedNote();
    if (!note || note.is_trashed) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'b') { e.preventDefault(); insertMarkdownSnippet('bold', ta); return; }
      if (k === 'i') { e.preventDefault(); insertMarkdownSnippet('italic', ta); return; }
    }
    if (handleSelectionWrap(ta, e)) return;
    if (e.key === 'Tab') {
      handleMarkdownTab(ta, e);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      syncWysiwygToNote(false);
      lpBlocks = splitMarkdownBlocks(note.body);
      renderLivePreviewBlocks(note, -1);
      return;
    }
    if (e.key === 'ArrowUp' && ta.selectionStart === 0 && ta.selectionEnd === 0 && idx > 0) {
      e.preventDefault();
      syncWysiwygToNote(false);
      renderLivePreviewBlocks(note, idx - 1, lpBlocks[idx - 1].raw.length, true);
      return;
    }
    if (e.key === 'ArrowDown' && ta.selectionStart === ta.value.length && ta.selectionEnd === ta.value.length && idx + 1 < lpBlocks.length) {
      e.preventDefault();
      syncWysiwygToNote(false);
      renderLivePreviewBlocks(note, idx + 1, 0, true);
      return;
    }
    if (e.key === 'Backspace' && ta.value === '' && lpBlocks.length > 1) {
      e.preventDefault();
      lpBlocks.splice(idx, 1);
      computeLpBlockStartLines();
      const nextIdx = Math.max(0, idx - 1);
      commitLpBlocksToNote(false);
      renderLivePreviewBlocks(note, nextIdx, lpBlocks[nextIdx].raw.length);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      const val = ta.value;
      const s = ta.selectionStart;
      const endSel = ta.selectionEnd;
      const isFence = /^(`{3,}|~{3,})/.test(val.trim());
      const isHeading = /^(#{1,6})\s+/.test(val.trim()) && !val.includes('\n');
      if (!isFence && val === '') {
        e.preventDefault();
        lpBlocks.splice(idx + 1, 0, { raw: '' });
        computeLpBlockStartLines();
        commitLpBlocksToNote(false);
        renderLivePreviewBlocks(note, idx + 1, 0);
        return;
      }
      if (!isFence && isHeading) {
        e.preventDefault();
        const nextRaw = endSel < val.length ? val.slice(endSel).trimStart() : '';
        lpBlocks[idx].raw = s < val.length ? val.slice(0, s).trimEnd() : val;
        lpBlocks.splice(idx + 1, 0, { raw: nextRaw });
        computeLpBlockStartLines();
        commitLpBlocksToNote(false);
        renderLivePreviewBlocks(note, idx + 1, 0);
        return;
      }
      if (!isFence && s === val.length && endSel === val.length && val.endsWith('\n')) {
        e.preventDefault();
        lpBlocks[idx].raw = val.replace(/\n+$/, '');
        lpBlocks.splice(idx + 1, 0, { raw: '' }, { raw: '' });
        computeLpBlockStartLines();
        commitLpBlocksToNote(false);
        renderLivePreviewBlocks(note, idx + 2, 0);
        return;
      }
      if (!isFence) handleMarkdownEnter(ta, e);
    }
  });
  let wySpyRaf = null;
  const getWysiwygHeadingBlocks = () => {
    if (lpHeadingBlockIndices === null) {
      lpHeadingBlockIndices = [];
      for (let bi = 0; bi < lpBlocks.length; bi++) {
        const raw = lpBlocks[bi].raw || '';
        if (!raw.includes('#')) continue;
        const lines = raw.replace(/\r\n?/g, '\n').split('\n');
        let activeFence = null;
        for (const line of lines) {
          if (!activeFence) {
            const fm = matchFenceStart(line);
            if (fm) { activeFence = fm; continue; }
            if (/^(#{1,6})\s+/.test(line)) lpHeadingBlockIndices.push(bi);
          } else if (isFenceClose(line, activeFence)) {
            activeFence = null;
          }
        }
      }
    }
    const res = [];
    const children = wyPaneEl.children;
    for (let k = 0; k < lpHeadingBlockIndices.length; k++) {
      const el = children[lpHeadingBlockIndices[k]];
      if (el) res.push(el);
    }
    return res;
  };
  wyPaneEl.addEventListener('scroll', () => {
    if (state.viewMode !== 'wysiwyg' || !state.showOutline || !currentHeadings.length || wySpyRaf) return;
    wySpyRaf = requestAnimationFrame(() => {
      wySpyRaf = null;
      const headingEls = getWysiwygHeadingBlocks();
      if (!headingEls.length) return;
      const top = wyPaneEl.getBoundingClientRect().top + 36;
      let bestIdx = 0;
      for (let idx = 0; idx < headingEls.length; idx++) {
        if (headingEls[idx].getBoundingClientRect().top <= top) bestIdx = idx;
        else break;
      }
      if (bestIdx !== activeOutlineIdx) setActiveOutlineItem(bestIdx);
    });
  }, { passive: true });

  const printSelectedNote = () => {
    const note = getSelectedNote();
    if (!note) return;
    syncWysiwygToNote(false);
    const pv = $('previewPane');
    const rendered = renderMarkdown(note.body, true, t);
    const hasLeadingH1 = /^\s*<h1[\s>]/i.test(rendered);
    const titlePrefix = (!hasLeadingH1 && note.title && note.title.trim())
      ? `<h1 class="print-only-title">${escapeHtml(note.title.trim())}</h1>`
      : '';
    pv.innerHTML = titlePrefix + rendered;
    lastPreviewKey = { body: null, readOnly: null };
    window.print();
  };
  const toggleOutline = () => {
    state.showOutline = !state.showOutline;
    saveUiPrefs();
    syncOutlinePaneUI();
    const note = getSelectedNote();
    if (state.showOutline && note) renderOutline(getNoteMetrics(note).headings, true);
  };
  $('btnToggleOutline').addEventListener('click', toggleOutline);
  $('btnCloseOutline').addEventListener('click', () => { if (state.showOutline) toggleOutline(); });
  let outlineSpyRaf = null;
  $('previewPane').addEventListener('scroll', () => {
    if (!state.showOutline || !currentHeadings.length || outlineSpyRaf) return;
    outlineSpyRaf = requestAnimationFrame(() => {
      outlineSpyRaf = null;
      const pv = $('previewPane');
      const headingEls = pv.querySelectorAll('[data-heading-idx]');
      if (!headingEls.length) return;
      const pvTop = pv.getBoundingClientRect().top + 36;
      let bestIdx = 0;
      for (const el of headingEls) {
        if (el.getBoundingClientRect().top <= pvTop) bestIdx = Number(el.dataset.headingIdx);
        else break;
      }
      if (bestIdx !== activeOutlineIdx) setActiveOutlineItem(bestIdx);
    });
  }, { passive: true });

  $('outlineList').addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.outline-row[data-jump-heading]');
    if (row && !e.target.closest('[data-toggle-outline]')) {
      e.preventDefault();
      row.click();
    }
  });
  $('outlineList').addEventListener('click', e => {
    const toggleBtn = e.target.closest('[data-toggle-outline]');
    if (toggleBtn) {
      e.stopPropagation();
      const hIdx = Number(toggleBtn.dataset.toggleOutline);
      if (collapsedOutlineIdxs.has(hIdx)) collapsedOutlineIdxs.delete(hIdx);
      else collapsedOutlineIdxs.add(hIdx);
      renderOutline(currentHeadings, true);
      return;
    }
    const btn = e.target.closest('[data-jump-heading]');
    if (!btn) return;
    const idx = Number(btn.dataset.jumpHeading);
    const h = currentHeadings[idx];
    if (!h) return;
    setActiveOutlineItem(idx);
    if (state.viewMode === 'wysiwyg') {
      const wyHeads = getWysiwygHeadingBlocks();
      if (wyHeads[idx]) wyHeads[idx].scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (state.viewMode !== 'edit') {
      const target = $('previewPane').querySelector(`[data-heading-idx="${idx}"]`);
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    {
      suppressScrollSyncUntil = performance.now() + 260;
      const ta = $('noteBodyInput');
      ta.focus();
      ta.setSelectionRange(h.offset, h.offset);
      const approxLines = h.lineIdx !== undefined ? h.lineIdx : countNewlinesBefore(ta.value, h.offset);
      const lineTop = editorLineMetrics.tops[approxLines] !== undefined
        ? editorLineMetrics.tops[approxLines]
        : approxLines * getEditorLineHeightPx();
      ta.scrollTop = Math.max(0, lineTop - 40);
      updateEditorActiveLinePosition();
    }
  });

  const trashSelectedNote = () => {
    if (typeof flushWysiwygPending === 'function') flushWysiwygPending();
    const note = getSelectedNote();
    if (!note || note.is_trashed) return;
    note.is_trashed = true;
    note.updated_at = nowMs();
    const nextVisible = getFilteredNotes()[0];
    state.selectedNoteId = nextVisible ? nextVisible.id : null;
    saveNoteImmediate(note);
    renderAll();
    showToast(t('toast_trashed'), 'info', {
      label: t('toast_undo'),
      onClick: () => {
        if (!state.notes.includes(note) || !note.is_trashed) return;
        note.is_trashed = false;
        note.updated_at = nowMs();
        state.selectedNoteId = note.id;
        saveNoteImmediate(note);
        renderAll();
        showToast(t('toast_undo_trashed'), 'success');
      }
    });
  };
  $('btnRestoreNote').addEventListener('click', () => {
    const note = getSelectedNote();
    if (!note) return;
    note.is_trashed = false;
    note.updated_at = nowMs();
    remoteSearchIds = null;
    remoteSearchQuery = '';
    if (state.filterType === 'trash') {
      const remainingTrash = getFilteredNotes();
      if (remainingTrash.length) {
        state.selectedNoteId = remainingTrash[0].id;
      } else {
        state.filterType = 'all';
        state.filterValue = null;
        state.selectedNoteId = note.id;
      }
    }
    saveNoteImmediate(note);
    renderAll();
    showToast(t('toast_restored'), 'success');
  });
  $('btnPurgeNote').addEventListener('click', () => {
    const note = getSelectedNote();
    if (!note) return;
    openConfirm(t('confirm_purge_title'), t('confirm_purge_msg', { title: note.title || t('untitled_note') }), () => {
      const delId = note.id;
      if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
      if (previewRaf) { cancelAnimationFrame(previewRaf); previewRaf = null; }
      pendingNotes.delete(delId);
      state.notes = state.notes.filter(n => n.id !== delId);
      noteById.delete(delId);
      const nextVisible = getFilteredNotes()[0];
      state.selectedNoteId = nextVisible ? nextVisible.id : null;
      persistImmediate(() => tauriInvoke('delete_note_permanently', { id: delId }));
      renderAll();
      showToast(t('toast_purged'));
    });
  });

  // View mode switcher
  document.querySelectorAll('.view-mode-btn[data-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      findCtrl.clearReturnViewMode();
      syncWysiwygToNote(false);
      state.viewMode = btn.dataset.mode;
      saveUiPrefs();
      renderEditor();
    });
  });

  // Tags add / remove
  $('tagInput').addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setTitleEditMode(false);
      return;
    }
    if (e.key !== 'Enter' && e.key !== ',' && e.key !== '，') return;
    e.preventDefault();
    const note = getSelectedNote();
    const parts = e.target.value.split(/[,，]/).map(v => v.trim().replace(/^#+/, '').trim()).filter(Boolean);
    if (!note || note.is_trashed || !parts.length) return;
    if (!Array.isArray(note.tags)) note.tags = [];
    let added = false;
    for (const val of parts) {
      if (!note.tags.includes(val)) { note.tags.push(val); added = true; }
    }
    if (added) {
      note.updated_at = nowMs();
      saveNoteImmediate(note);
      renderNoteTags(note);
      renderSidebar();
      renderNoteList();
    }
    e.target.value = '';
  });
  $('noteTagsContainer').addEventListener('click', e => {
    const btn = e.target.closest('[data-remove-tag]');
    if (!btn) return;
    const note = getSelectedNote();
    if (!note || note.is_trashed) return;
    if (titleTagsBlurTimer) { clearTimeout(titleTagsBlurTimer); titleTagsBlurTimer = null; }
    note.tags = (note.tags || []).filter(tag => tag !== btn.dataset.removeTag);
    note.updated_at = nowMs();
    saveNoteImmediate(note);
    renderNoteTags(note);
    renderSidebar();
    renderNoteList();
    if (!$('tagsBar').classList.contains('hidden') && $('tagInput')) $('tagInput').focus();
  });

  // Markdown toolbar (mousedown preventDefault preserves editor/WYSIWYG focus & selection)
  $('mdToolbar').addEventListener('mousedown', e => {
    if (e.target.closest('[data-md]')) e.preventDefault();
  });
  $('mdToolbar').addEventListener('click', e => {
    const btn = e.target.closest('[data-md]');
    if (!btn) return;
    if (state.viewMode === 'wysiwyg') insertWysiwygSnippet(btn.dataset.md);
    else insertMarkdownSnippet(btn.dataset.md);
  });

  // Modal close buttons & backdrop click
  document.querySelectorAll('[data-close-modal]').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll('.modal-backdrop').forEach(bd => {
    bd.addEventListener('click', e => { if (e.target === bd) closeModal(bd.id); });
  });

  // Confirm modal action
  $('btnConfirmOk').addEventListener('click', () => {
    const cb = state.confirmCallback;
    state.confirmCallback = null;
    closeModal('modalConfirm');
    if (typeof cb === 'function') cb();
  });

  // Notebook modal
  $('btnNewNotebook').addEventListener('click', () => openNotebookModal(null));
  $('nbIconPicker').addEventListener('click', e => {
    const btn = e.target.closest('[data-nb-icon]');
    if (!btn) return;
    state.selectedNbIcon = btn.dataset.nbIcon;
    renderNbIconPicker();
  });
  $('newNbTitle').addEventListener('keydown', e => { if (!e.isComposing && e.keyCode !== 229 && e.key === 'Enter') { e.preventDefault(); $('btnConfirmNewNb').click(); } });
  $('btnConfirmNewNb').addEventListener('click', () => {
    const title = $('newNbTitle').value.trim();
    if (!title) { showToast(t('toast_nb_need_title'), 'error'); return; }
    const now = nowMs();
    const parentId = $('newNbParent').value || null;
    if (state.editingNotebookId) {
      const nb = notebookById.get(state.editingNotebookId);
      if (nb) {
        const excluded = getDescendantNotebookIds(nb.id);
        nb.title = title;
        nb.icon = state.selectedNbIcon || nb.icon || '📁';
        nb.parent_id = (parentId && !excluded.has(parentId)) ? parentId : null;
        nb.updated_at = now;
        if (nb.parent_id && state.collapsedNotebooks.delete(nb.parent_id)) saveUiPrefs();
        persistImmediate(() => tauriInvoke('save_notebook', { notebook: nb }));
        showToast(t('toast_nb_updated', { title }), 'success');
      }
    } else {
      const nb = {
        id: uid(),
        title,
        parent_id: parentId,
        icon: state.selectedNbIcon || (parentId ? '📂' : '📁'),
        created_at: now,
        updated_at: now
      };
      state.notebooks.push(nb);
      notebookById.set(nb.id, nb);
      if (parentId && state.collapsedNotebooks.delete(parentId)) saveUiPrefs();
      state.filterType = 'notebook';
      state.filterValue = nb.id;
      persistImmediate(() => tauriInvoke('save_notebook', { notebook: nb }));
      showToast(t('toast_nb_created', { title }), 'success');
    }
    closeModal('modalNotebook');
    renderAll();
  });

  // ZIP backup & restore

  $('btnExportZip').addEventListener('click', () => withBusy($('btnExportZip'), t('busy_packing'), async () => {
    try {
      let zipBytes;
      let rawBytes = estimateWorkspaceBytes();
      if (IS_TAURI) {
        await flushPersistNow();
        const buf = await tauriInvoke('export_zip_archive');
        zipBytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      } else {
        await flushPersistNow();
        const built = await KN.zip.buildWorkspaceZipUint8({ version: APP_VERSION, exported_at: nowMs(), notebooks: state.notebooks, notes: state.notes }, t);
        zipBytes = built.zipBytes;
        rawBytes = built.rawBytes;
      }
      const fname = `kelonote-backup-${formatTimestampTag()}.zip`;
      triggerDownload(new Blob([zipBytes], { type: 'application/zip' }), fname);
      const ratio = rawBytes > 0 ? Math.max(0, Math.round((1 - zipBytes.length / rawBytes) * 100)) : 0;
      const log = $('zipLog');
      log.classList.remove('hidden');
      log.textContent = t('zip_log_exported', { name: fname, size: fmtBytes(zipBytes.length), ratio });
      showToast(t('toast_zip_exported'), 'success');
    } catch (err) {
      showToast(t('err_zip_export', { err: err && err.message ? err.message : err }), 'error');
    }
  }));


  const buildNoteFromMarkdownFile = async (file, targetNb) => {
    if (file.size > 16 * 1024 * 1024) {
      showToast(t('err_md_too_big', { name: file.name }), 'error');
      return null;
    }
    const raw = await file.text();
    return parseMarkdownFileToNote({
      raw,
      filename: file.name,
      lastModified: file.lastModified,
      targetNb,
      uidFn: uid,
      nowMsFn: nowMs,
      t
    });
  };

  const importMarkdownFiles = async files => {
    if (!files.length) return;
    syncWysiwygToNote(false);
    const targetNb = state.filterType === 'notebook' && state.filterValue && notebookById.has(state.filterValue)
      ? state.filterValue : (state.notebooks[0] ? state.notebooks[0].id : null);
    if (!targetNb) return;
    const importedNotes = [];
    for (const file of files) {
      const note = await buildNoteFromMarkdownFile(file, targetNb);
      if (!note) continue;
      noteById.set(note.id, note);
      importedNotes.push(note);
      state.selectedNoteId = note.id;
    }
    if (!importedNotes.length) return;
    state.notes = [...importedNotes.slice().reverse(), ...state.notes];
    remoteSearchIds = null;
    remoteSearchQuery = '';
    if (state.filterType !== 'all' && !(state.filterType === 'notebook' && state.filterValue === targetNb)) {
      state.filterType = 'notebook';
      state.filterValue = targetNb;
    }
    await persistImmediate(() => tauriInvoke('save_notes_batch', { notes: importedNotes }));
    renderAll();
    updateZipStatsBox();
    const log = $('zipLog');
    log.classList.remove('hidden');
    log.textContent = t('zip_log_md_imported', { n: importedNotes.length });
    showToast(t('toast_md_imported', { n: importedNotes.length }), 'success');
  };

  // Import folder & multi-level subfolders recursively, building nested notebooks matching the directory tree
  const IGNORED_IMPORT_DIRS = new Set(['.git', '.obsidian', '.vscode', '.idea', 'node_modules', '__MACOSX', '.Trash']);
  const isIgnoredRelPath = (rel) => rel.split('/').some(seg => seg.startsWith('.') || IGNORED_IMPORT_DIRS.has(seg));

  const importMarkdownFolderItems = async (items, rootParentId = null) => {
    syncWysiwygToNote(false);
    const collator = getCollator();
    const mdItems = items
      .map(it => {
        if (!it || !it.file) return null;
        const rel = (it.relPath || it.file.webkitRelativePath || it.file.name).replace(/\\/g, '/').replace(/^\/+/, '');
        return { file: it.file, rel };
      })
      .filter(it => it && /\.(md|markdown|txt)$/i.test(it.file.name) && !isIgnoredRelPath(it.rel))
      .sort((a, b) => collator.compare(a.rel, b.rel));

    if (!mdItems.length) {
      showToast(t('err_folder_empty'), 'error');
      return;
    }
    const baseParentId = rootParentId !== null
      ? (notebookById.has(rootParentId) ? rootParentId : null)
      : (state.filterType === 'notebook' && state.filterValue && notebookById.has(state.filterValue) ? state.filterValue : null);
    if (baseParentId) state.collapsedNotebooks.delete(baseParentId);

    // Index existing notebooks by (parent_id + title) for O(1) multi-level lookup
    const dirLookup = new Map();
    for (const nb of state.notebooks) {
      dirLookup.set(`${nb.parent_id || ''}::${nb.title}`, nb);
    }

    let seqTime = nowMs();
    const ensureFolderNotebook = (parentId, dirTitle) => {
      const key = `${parentId || ''}::${dirTitle}`;
      const existing = dirLookup.get(key);
      if (existing) {
        state.collapsedNotebooks.delete(existing.id);
        return { nb: existing, created: false };
      }
      seqTime += 1;
      const nb = {
        id: uid(),
        title: dirTitle,
        parent_id: parentId || null,
        icon: '📁',
        created_at: seqTime,
        updated_at: seqTime
      };
      state.notebooks.push(nb);
      notebookById.set(nb.id, nb);
      dirLookup.set(key, nb);
      return { nb, created: true };
    };

    const createdNotebooks = [];
    const importedNotes = [];
    const directCountByNb = new Map();
    let firstRootNbId = null;
    let firstNoteNbId = null;

    for (const item of mdItems) {
      const segs = item.rel.split('/').filter(Boolean);
      const dirSegs = segs.slice(0, -1);
      let parentId = baseParentId;
      for (const dirName of dirSegs) {
        const res = ensureFolderNotebook(parentId, dirName);
        if (res.created) createdNotebooks.push(res.nb);
        parentId = res.nb.id;
        if (!firstRootNbId) firstRootNbId = res.nb.id;
      }
      const targetNbId = parentId || (state.notebooks[0] ? state.notebooks[0].id : null);
      if (!targetNbId) continue;
      const note = await buildNoteFromMarkdownFile(item.file, targetNbId);
      if (!note) continue;
      noteById.set(note.id, note);
      importedNotes.push(note);
      directCountByNb.set(targetNbId, (directCountByNb.get(targetNbId) || 0) + 1);
      if (!firstNoteNbId) firstNoteNbId = targetNbId;
      state.selectedNoteId = note.id;
    }

    if (!importedNotes.length) return;
    state.notes = [...importedNotes.slice().reverse(), ...state.notes];
    remoteSearchIds = null;
    remoteSearchQuery = '';
    // Select root folder if it contains direct notes; otherwise jump to first subfolder with notes so list isn't empty
    const focusNbId = (firstRootNbId && directCountByNb.get(firstRootNbId)) ? firstRootNbId : (firstNoteNbId || firstRootNbId);
    if (focusNbId) {
      state.filterType = 'notebook';
      state.filterValue = focusNbId;
      const firstInFocus = importedNotes.find(n => n.notebook_id === focusNbId);
      if (firstInFocus) state.selectedNoteId = firstInFocus.id;
    } else if (state.filterType === 'trash') {
      state.filterType = 'all';
      state.filterValue = null;
    }
    saveUiPrefs();

    await persistImmediate(async () => {
      if (createdNotebooks.length) {
        await tauriInvoke('save_notebooks_batch', { notebooks: createdNotebooks });
      }
      await tauriInvoke('save_notes_batch', { notes: importedNotes });
    });

    renderAll();
    updateZipStatsBox();
    const log = $('zipLog');
    log.classList.remove('hidden');
    log.textContent = t('zip_log_folder_imported', { nbs: createdNotebooks.length, n: importedNotes.length });
    showToast(t('toast_folder_imported', { nbs: createdNotebooks.length, n: importedNotes.length }), 'success');
  };

  let backupRestoreBusy = false;
  const importZipFile = async file => {
    if (!file || backupRestoreBusy) return;
    if (file.size > 80 * 1024 * 1024) throw new Error(t('err_zip_file_big'));
    backupRestoreBusy = true;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let snap;
      if (IS_TAURI) {
        await flushPersistNow();
        snap = await tauriInvoke('import_zip_archive', bytes);
        await applyRestoredSnapshot(snap, { skipTauriImport: true, replaceAll: true });
      } else {
        snap = await KN.zip.parseWorkspaceZipUint8(bytes, t);
        await applyRestoredSnapshot(snap);
      }
      updateZipStatsBox();
      const log = $('zipLog');
      log.classList.remove('hidden');
      log.textContent = t('zip_log_restored', { name: file.name, nbs: snap.notebooks.length, notes: snap.notes.length });
      showToast(t('toast_zip_restored'), 'success');
    } finally {
      backupRestoreBusy = false;
    }
  };

  $('btnImportMdUnified').addEventListener('click', e => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom + 4, [
      { icon: 'fileText', label: t('pick_md_files'), onClick: () => $('inputImportMd').click() },
      { icon: 'folder', label: t('pick_md_folder'), onClick: () => $('inputImportFolder').click() }
    ], e.currentTarget);
  });

  $('inputImportMd').addEventListener('change', async e => {
    try { await importMarkdownFiles(Array.from(e.target.files || [])); }
    catch (err) { showToast(t('err_md_import', { err: err && err.message ? err.message : err }), 'error'); }
    finally { e.target.value = ''; }
  });

  $('inputImportFolder').addEventListener('change', async e => {
    try {
      const files = Array.from(e.target.files || []);
      if (files.length) {
        await importMarkdownFolderItems(files.map(file => ({ file, relPath: file.webkitRelativePath || file.name })));
      }
    } catch (err) {
      showToast(t('err_md_import', { err: err && err.message ? err.message : err }), 'error');
    } finally {
      e.target.value = '';
    }
  });

  $('inputImportZip').addEventListener('change', async e => {
    try { await importZipFile(e.target.files && e.target.files[0]); }
    catch (err) { showToast(t('err_zip_restore', { err: err && err.message ? err.message : err }), 'error'); }
    finally { e.target.value = ''; }
  });

  // Drag & drop .md / .zip import
  let dragDepth = 0;
  const dropOverlay = $('dropOverlay');
  window.addEventListener('dragenter', e => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    dragDepth++;
    dropOverlay.classList.remove('hidden');
  });
  window.addEventListener('dragover', e => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
  });
  const resetDragOverlay = () => {
    dragDepth = 0;
    dropOverlay.classList.add('hidden');
  };
  window.addEventListener('dragleave', () => {
    if (dragDepth > 0) dragDepth--;
    if (dragDepth === 0) dropOverlay.classList.add('hidden');
  });
  window.addEventListener('dragend', resetDragOverlay);
  const MAX_DROP_DEPTH = 20;
  const MAX_DROP_FILES = 5000;
  const readEntryRecursive = (entry, prefix = '', depth = 0, counter = { count: 0 }) => new Promise(resolve => {
    if (!entry || depth > MAX_DROP_DEPTH || counter.count >= MAX_DROP_FILES) { resolve([]); return; }
    if (entry.isFile) {
      counter.count++;
      entry.file(
        file => resolve([{ file, relPath: prefix ? `${prefix}/${file.name}` : file.name }]),
        () => resolve([])
      );
      return;
    }
    if (entry.isDirectory) {
      if (entry.name.startsWith('.') || IGNORED_IMPORT_DIRS.has(entry.name)) { resolve([]); return; }
      const reader = entry.createReader();
      const allEntries = [];
      const finalizeEntries = async () => {
        const nested = [];
        const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
        for (const child of allEntries) {
          if (counter.count >= MAX_DROP_FILES) break;
          const res = await readEntryRecursive(child, nextPrefix, depth + 1, counter);
          for (const item of res) nested.push(item);
        }
        resolve(nested);
      };
      const readBatch = () => {
        reader.readEntries(batch => {
          if (!batch.length) { finalizeEntries(); return; }
          for (const b of batch) allEntries.push(b);
          readBatch();
        }, () => finalizeEntries());
      };
      readBatch();
      return;
    }
    resolve([]);
  });

  window.addEventListener('drop', async e => {
    dragDepth = 0;
    dropOverlay.classList.add('hidden');
    if (draggedNoteId) { draggedNoteId = null; return; }
    const dt = e.dataTransfer;
    if (!dt) return;
    e.preventDefault();
    try {
      const dtItems = Array.from(dt.items || []);
      const entries = dtItems.map(it => typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null).filter(Boolean);
      const hasDir = entries.some(ent => ent.isDirectory);
      if (hasDir) {
        const collected = [];
        const dropCounter = { count: 0 };
        for (const ent of entries) {
          const res = await readEntryRecursive(ent, '', 0, dropCounter);
          for (const item of res) collected.push(item);
        }
        const zipItem = collected.find(it => /\.zip$/i.test(it.file.name));
        const folderMdItems = collected.filter(it => /\.(md|markdown|txt)$/i.test(it.file.name));
        if (zipItem) await importZipFile(zipItem.file);
        if (folderMdItems.length) await importMarkdownFolderItems(folderMdItems);
        if (!zipItem && !folderMdItems.length) showToast(t('err_drop_type'), 'error');
        return;
      }
      const files = Array.from(dt.files || []);
      if (!files.length) return;
      const zipFile = files.find(f => /\.zip$/i.test(f.name));
      const mdFiles = files.filter(f => /\.(md|markdown|txt)$/i.test(f.name));
      if (zipFile) await importZipFile(zipFile);
      if (mdFiles.length) await importMarkdownFiles(mdFiles);
      if (!zipFile && !mdFiles.length) showToast(t('err_drop_type'), 'error');
    } catch (err) {
      showToast(t('err_drop_failed', { err: err && err.message ? err.message : err }), 'error');
    }
  });

  // WebDAV modal

  $('btnToggleWdPass').addEventListener('click', () => {
    const input = $('wdPass');
    const showing = input.type === 'password';
    input.type = showing ? 'text' : 'password';
    $('btnToggleWdPass').innerHTML = svgIcon(showing ? 'eyeOff' : 'eye', 'sm');
  });
  document.querySelectorAll('[data-preset]').forEach(btn => {
    btn.addEventListener('click', () => {
      const map = {
        nutstore: { url: 'https://dav.jianguoyun.com/dav/', dir: '/KeloNoteBackups' },
        nextcloud: { url: 'https://cloud.example.com/remote.php/dav/files/username/', dir: '/KeloNoteBackups' },
        alist: { url: 'https://alist.example.com/dav/', dir: '/KeloNoteBackups' }
      };
      $('wdUrl').value = map[btn.dataset.preset].url;
      $('wdDir').value = map[btn.dataset.preset].dir;
    });
  });

  const readWebdavForm = () => ({
    url: $('wdUrl').value.trim(),
    username: $('wdUser').value.trim(),
    password: $('wdPass').value,
    remote_dir: $('wdDir').value.trim() || '/KeloNoteBackups'
  });

  const syncRemoteWebdavList = async cfg => {
    const list = await tauriInvoke('webdav_list_backups', { config: cfg });
    state.webdavSnaps = list.map(x => ({
      filename: x.name, createdAt: nowMs(), lastModified: x.last_modified || '', noteCount: 0, sizeBytes: x.size_bytes || 0, remote: true
    }));
    renderWebdavList();
    return list;
  };

  const validateWebdavUrl = cfg => {
    const errKey = validateWebdavConfig(cfg);
    if (errKey) {
      showToast(t(errKey), 'error');
      return false;
    }
    return true;
  };

  const persistWebdavConfig = (cfg, immediate = false) => {
    state.webdavConfig = cfg;
    if (!IS_TAURI) { try { localStorage.setItem(WEBDAV_KEY, JSON.stringify(cfg)); } catch (_) {} }
    persistPortableSettings(immediate);
  };

  $('btnWebdavSave').addEventListener('click', () => {
    const cfg = readWebdavForm();
    if (!validateWebdavUrl(cfg)) return;
    persistWebdavConfig(cfg, true);
    showToast(t('toast_wd_saved'), 'success');
  });

  $('btnWebdavTest').addEventListener('click', () => withBusy($('btnWebdavTest'), t('busy_testing'), async () => {
    const cfg = readWebdavForm();
    if (!validateWebdavUrl(cfg)) return;
    if (IS_TAURI) {
      try { showToast(await tauriInvoke('test_webdav', { config: cfg }), 'success'); }
      catch (err) { showToast(String(err), 'error'); }
    } else {
      showToast(t('toast_wd_preview_ok', { url: cfg.url }), 'success');
    }
  }));

  $('btnWebdavBackup').addEventListener('click', () => withBusy($('btnWebdavBackup'), t('busy_backing_up'), async () => {
    const cfg = readWebdavForm();
    if (!validateWebdavUrl(cfg)) return;
    persistWebdavConfig(cfg, false);
    await flushPersistNow();

    if (IS_TAURI) {
      try {
        const res = await tauriInvoke('webdav_backup_now', { config: cfg });
        showToast(t('toast_wd_uploaded', { name: res.filename, size: fmtBytes(res.compressed_bytes) }), 'success');
        try { await syncRemoteWebdavList(cfg); } catch (_) {}
      } catch (err) { showToast(t('err_wd_backup', { err }), 'error'); }
    } else {
      const { zipBytes, snapshot } = await KN.zip.buildWorkspaceZipUint8({ version: APP_VERSION, exported_at: nowMs(), notebooks: state.notebooks, notes: state.notes }, t);
      const filename = `kelonote-webdav-${formatTimestampTag()}.zip`;
      state.webdavSnaps.unshift({ filename, createdAt: nowMs(), noteCount: snapshot.notes.length, sizeBytes: zipBytes.length, snapshot });
      state.webdavSnaps = state.webdavSnaps.slice(0, 8);
      try { localStorage.setItem(WEBDAV_SIM_KEY, JSON.stringify(state.webdavSnaps)); } catch (_) {}
      renderWebdavList();
      showToast(t('toast_wd_sim_created', { name: filename, size: fmtBytes(zipBytes.length) }), 'success');
    }
  }));

  $('btnWebdavRefresh').addEventListener('click', () => withBusy($('btnWebdavRefresh'), t('busy_refreshing'), async () => {
    if (IS_TAURI) {
      const cfg = readWebdavForm();
      if (!validateWebdavUrl(cfg)) return;
      try {
        const list = await syncRemoteWebdavList(cfg);
        showToast(t('toast_wd_refreshed', { n: list.length }), 'success');
      } catch (err) { showToast(String(err), 'error'); }
    } else {
      renderWebdavList();
      showToast(t('toast_wd_sim_refreshed'));
    }
  }));

  $('webdavBackupList').addEventListener('click', async e => {
    const delBtn = e.target.closest('[data-wd-delete]');
    if (delBtn) {
      const filename = delBtn.dataset.wdDelete;
      const entry = state.webdavSnaps.find(s => s.filename === filename);
      if (!entry) return;
      openConfirm(t('confirm_del_snap_title'), t('confirm_del_snap_msg', { name: entry.filename }), () => {
        withBusy(delBtn, '...', async () => {
          if (IS_TAURI && entry.remote) {
            const cfg = readWebdavForm();
            if (!validateWebdavUrl(cfg)) return;
            try {
              await tauriInvoke('webdav_delete_backup', { config: cfg, filename: entry.filename });
            } catch (err) { showToast(t('err_wd_delete', { err }), 'error'); return; }
          }
          state.webdavSnaps = state.webdavSnaps.filter(s => s.filename !== filename);
          if (!IS_TAURI) {
            try { localStorage.setItem(WEBDAV_SIM_KEY, JSON.stringify(state.webdavSnaps)); } catch (_) {}
          }
          renderWebdavList();
          showToast(t('toast_wd_deleted', { name: entry.filename }));
        });
      });
      return;
    }
    const btn = e.target.closest('[data-wd-restore]');
    if (!btn) return;
    const filename = btn.dataset.wdRestore;
    const entry = state.webdavSnaps.find(s => s.filename === filename);
    if (!entry) return;
    openConfirm(t('confirm_restore_snap_title'), t('confirm_restore_snap_msg', { name: entry.filename }), () => {
      if (backupRestoreBusy) return;
      withBusy(btn, t('busy_restoring'), async () => {
        backupRestoreBusy = true;
        try {
          await flushPersistNow();
          if (IS_TAURI && entry.remote) {
            const cfg = readWebdavForm();
            if (!validateWebdavUrl(cfg)) return;
            try {
              const snap = await tauriInvoke('webdav_restore_backup', { config: cfg, filename: entry.filename });
              await applyRestoredSnapshot(snap, { skipTauriImport: true, replaceAll: true });
              closeModal('modalWebdav');
              showToast(t('toast_wd_restored_remote', { name: entry.filename }), 'success');
            } catch (err) { showToast(t('err_wd_restore', { err }), 'error'); }
          } else if (entry.snapshot) {
            await applyRestoredSnapshot(entry.snapshot);
            closeModal('modalWebdav');
            showToast(t('toast_wd_restored_local', { name: entry.filename }), 'success');
          }
        } finally {
          backupRestoreBusy = false;
        }
      });
    });
  });

  // In-note Find & Replace Bar (Ctrl/Cmd+F, Ctrl/Cmd+H)
  const findCtrl = createFindReplaceController({
    $,
    state,
    t,
    getSelectedNote,
    getEditorLineMetrics: () => editorLineMetrics,
    getEditorLineHeightPx,
    updateEditorActiveLinePosition,
    syncWysiwygToNote,
    renderEditor,
    replaceTextareaRange,
    showToast
  });
  const openFindBar = (focusReplace = false) => findCtrl.open(focusReplace);
  const closeFindBar = (focusEditor = false) => findCtrl.close(focusEditor);
  syncFindBarOnNoteChange = (hasNote) => findCtrl.syncOnNoteChange(hasNote);

  // Custom Right-Click Context Menu (Note Cards, Notebooks, Editor)
  const ctxCtrl = createContextMenuController({ ctxMenu: $('contextMenu') });
  const closeContextMenu = ctxCtrl.close;
  const showContextMenu = ctxCtrl.show;

  window.addEventListener('resize', () => {
    closeContextMenu();
    handleWysiwygResize();
  });
  noteListEl.addEventListener('scroll', closeContextMenu, { passive: true });
  const sidebarScrollEl = document.querySelector('.sidebar-scroll');
  if (sidebarScrollEl) sidebarScrollEl.addEventListener('scroll', closeContextMenu, { passive: true });

  // Helper: open notebook modal pre-filled with a parent notebook
  const openSubNotebookModal = (parentId) => {
    openNotebookModal(null);
    $('newNbParent').value = parentId || '';
  };

  // Android / touch long-press (~520ms) triggers the same context menu as right-click
  ctxCtrl.bindLongPress(noteListEl, '[data-note-id]');
  ctxCtrl.bindLongPress($('notebookList'), '[data-nb-id]');

  const copySelectedNoteSource = (plain = false) => {
    if (typeof flushWysiwygPending === 'function') flushWysiwygPending();
    const note = getSelectedNote();
    if (!note) return;
    const text = plain ? stripMarkdownToPlainText(note.body) : (note.body || '');
    copyTextToClipboard(text, () => showToast(t(plain ? 'toast_copied_plain' : 'toast_copied_md'), 'success'));
  };

  const buildNoteMenuItems = (note) => note.is_trashed
    ? [
        { icon: 'rotateCcw', label: t('btn_restore'), onClick: () => $('btnRestoreNote').click() },
        { sep: true },
        { icon: 'trash', label: t('btn_purge'), danger: true, onClick: () => $('btnPurgeNote').click() }
      ]
    : [
        { icon: 'edit', label: t('ctx_edit_title_tags'), onClick: () => setTitleEditMode(true, 'title') },
        { icon: 'star', label: note.is_pinned ? t('ctx_unpin') : t('ctx_pin'), onClick: togglePinSelectedNote },
        { icon: 'checkSquare', label: !note.is_todo ? t('ctx_todo_set') : (!note.todo_completed ? t('ctx_todo_done') : t('ctx_todo_clear')), onClick: toggleTodoSelectedNote },
        ...(state.notebooks.length > 1 ? [{ icon: 'folder', label: t('ctx_move_nb'), onClick: openMoveNoteModal }] : []),
        { sep: true },
        { icon: 'copy', label: t('ctx_copy_md'), onClick: () => copySelectedNoteSource(false) },
        { icon: 'fileText', label: t('ctx_copy_plain'), onClick: () => copySelectedNoteSource(true) },
        { icon: 'plus', label: t('tip_duplicate'), onClick: duplicateSelectedNote },
        { sep: true },
        { icon: 'download', label: t('ctx_export_md'), onClick: exportSelectedNoteMd },
        { icon: 'fileText', label: t('ctx_export_html'), onClick: exportSelectedNoteHtml },
        { icon: 'printer', label: t('tip_print'), onClick: printSelectedNote },
        { sep: true },
        { icon: 'trash', label: t('ctx_move_trash'), danger: true, onClick: trashSelectedNote }
      ];

  $('btnNoteMore').addEventListener('click', e => {
    e.stopPropagation();
    const note = getSelectedNote();
    if (!note) return;
    const rect = e.currentTarget.getBoundingClientRect();
    showContextMenu(rect.right - 184, rect.bottom + 4, buildNoteMenuItems(note), e.currentTarget);
  });

  // Right-click on Note Cards
  noteListEl.addEventListener('contextmenu', e => {
    const card = e.target.closest('[data-note-id]');
    if (!card) return;
    e.preventDefault();
    const noteId = card.dataset.noteId;
    const note = noteById.get(noteId);
    if (!note) return;
    if (state.selectedNoteId !== noteId) {
      syncWysiwygToNote(false);
      flushPersistNow();
      selectNoteInPlace(noteId);
      renderEditor();
    }
    showContextMenu(e.clientX, e.clientY, buildNoteMenuItems(note));
  });

  // Right-click on Notebooks
  $('notebookList').addEventListener('contextmenu', e => {
    const item = e.target.closest('[data-nb-id]');
    if (!item) return;
    e.preventDefault();
    const nbId = item.dataset.nbId;
    const nb = notebookById.get(nbId);
    if (!nb) return;
    const items = [
      {
        icon: 'plus',
        label: t('ctx_new_note_here'),
        onClick: () => {
          state.filterType = 'notebook';
          state.filterValue = nbId;
          createNewNote(false);
        }
      },
      { icon: 'folderPlus', label: t('ctx_new_sub_nb'), onClick: () => openSubNotebookModal(nbId) },
      { icon: 'edit', label: t('tip_edit_nb'), onClick: () => openNotebookModal(nbId) }
    ];
    const toggleCaret = item.querySelector('[data-toggle-nb]');
    if (toggleCaret) {
      const isCollapsed = state.collapsedNotebooks.has(nbId);
      items.push({
        icon: 'chevronDown',
        label: isCollapsed ? t('tip_expand_nb') : t('tip_collapse_nb'),
        onClick: () => toggleCaret.click()
      });
    }
    if (state.notebooks.length > 1) {
      items.push({ sep: true });
      items.push({
        icon: 'trash',
        label: t('tip_del_nb'),
        danger: true,
        onClick: () => deleteNotebookById(nbId)
      });
    }
    showContextMenu(e.clientX, e.clientY, items);
  });

  // Right-click inside Markdown Editor
  bodyInput.addEventListener('contextmenu', e => {
    showEditorContextMenu(e, bodyInput, false);
  });

  // Global keyboard shortcuts & flush before unload
  const hasOpenModal = () => Boolean(document.querySelector('.modal-backdrop:not(.hidden)'));
  document.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      if (ctxCtrl.isOpen()) { closeContextMenu(); return; }
      if (hasOpenModal()) { closeAllModals(); return; }
      if (findCtrl.isOpen()) { closeFindBar(true); return; }
      return;
    }
    if (e.key === 'Tab' && hasOpenModal()) {
      const openModals = Array.from(document.querySelectorAll('.modal-backdrop:not(.hidden)'));
      const topModal = openModals[openModals.length - 1];
      if (topModal) {
        const focusables = Array.from(topModal.querySelectorAll('button:not([disabled]), input:not([disabled]):not(.hidden), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
          .filter(el => el.offsetParent !== null);
        if (focusables.length) {
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (e.shiftKey) {
            if (document.activeElement === first || !topModal.contains(document.activeElement)) {
              e.preventDefault();
              last.focus();
            }
          } else if (document.activeElement === last || !topModal.contains(document.activeElement)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
      return;
    }
    if (e.key === 'Enter' && !$('modalConfirm').classList.contains('hidden')) {
      const active = document.activeElement;
      if (active && active.hasAttribute && active.hasAttribute('data-close-modal')) return;
      e.preventDefault();
      $('btnConfirmOk').click();
      return;
    }
    if (hasOpenModal() || !(e.ctrlKey || e.metaKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 's') { e.preventDefault(); flushPersistNow(); showToast(t('toast_saved'), 'success'); }
    else if (k === 'k' || (k === 'f' && e.shiftKey)) {
      e.preventDefault();
      if (window.innerWidth <= 1024) {
        paneList.classList.remove('mobile-hidden');
        paneSidebar.classList.add('mobile-hidden');
      }
      searchInput.focus();
      searchInput.select();
    }
    else if (k === 'f' && !e.shiftKey) { e.preventDefault(); openFindBar(false); }
    else if (k === 'h' && !e.shiftKey) { e.preventDefault(); openFindBar(true); }
    else if (k === 'n') { e.preventDefault(); createNewNote(Boolean(e.shiftKey)); }
    else if (k === 'e') {
      e.preventDefault();
      findCtrl.clearReturnViewMode();
      syncWysiwygToNote(false);
      const order = ['edit', 'split', 'wysiwyg'];
      state.viewMode = order[(order.indexOf(state.viewMode) + 1) % order.length];
      saveUiPrefs();
      renderEditor();
    }
    else if (e.shiftKey && k === 'o') {
      e.preventDefault();
      toggleOutline();
    }
    else if (k === ',') {
      e.preventDefault();
      openSettingsModal();
    }
    else if (k === '/') {
      e.preventDefault();
      openModal('modalShortcuts');
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPersistOnUnload();
  });
  window.addEventListener('blur', () => {
    resetDragOverlay();
    closeContextMenu();
    if (pendingNotes.size || settingsDirty || workspaceDirty || state.viewMode === 'wysiwyg') {
      flushPersistOnUnload();
    }
  });
  window.addEventListener('pagehide', flushPersistOnUnload);
  window.addEventListener('beforeunload', flushPersistOnUnload);
}

bindEvents();
initWorkspace();

})();
