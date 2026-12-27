(function (global) {
  'use strict';
  const KN = global.KeloNote || (global.KeloNote = {});
  const { escapeRegex } = KN.markdown;
  const { countNewlinesBefore } = KN.utils;

  function createFindReplaceController(ctx) {
    const {
      $,
      state,
      t,
      getSelectedNote,
      getEditorLineMetrics,
      getEditorLineHeightPx,
      updateEditorActiveLinePosition,
      syncWysiwygToNote,
      renderEditor,
      replaceTextareaRange,
      showToast
    } = ctx;

    const findBar = $('findBar');
    const findInput = $('findInput');
    const replaceInput = $('replaceInput');
    const btnFindCase = $('btnFindCase');
    const findReplaceGroup = $('findReplaceGroup');
    const findCount = $('findCount');
    const wyPaneEl = $('wysiwygPane');
    const MAX_FIND_MATCHES = 5000;

    let findMatches = [];
    let findMatchesCapped = false;
    let findCursor = -1;
    let findCaseSensitive = false;
    let findReturnViewMode = null;

    const formatFindCount = () => {
      if (!findMatches.length) return '0 / 0';
      return `${findCursor + 1} / ${findMatches.length}${findMatchesCapped ? '+' : ''}`;
    };

    const syncFindReplaceState = () => {
      const note = getSelectedNote();
      const readOnly = !note || Boolean(note.is_trashed);
      findReplaceGroup.classList.toggle('hidden', readOnly);
    };

    const ensureEditorVisibleForReplace = () => {
      if (state.viewMode === 'wysiwyg') {
        syncWysiwygToNote(false);
        findReturnViewMode = 'wysiwyg';
        state.viewMode = 'split';
        renderEditor();
      }
    };

    const computeFindMatches = () => {
      const q = findInput.value;
      findMatches = [];
      findMatchesCapped = false;
      if (!q) { findCursor = -1; findCount.textContent = '0 / 0'; return; }
      const rawText = $('noteBodyInput').value || '';
      const rx = new RegExp(escapeRegex(q), findCaseSensitive ? 'g' : 'gi');
      let m;
      while ((m = rx.exec(rawText)) !== null) {
        if (findMatches.length >= MAX_FIND_MATCHES) {
          findMatchesCapped = true;
          break;
        }
        findMatches.push({ start: m.index, end: m.index + m[0].length });
        if (m[0].length === 0) rx.lastIndex++;
      }
      if (!findMatches.length) {
        findCursor = -1;
        findCount.textContent = '0 / 0';
      } else {
        if (findCursor < 0 || findCursor >= findMatches.length) findCursor = 0;
        findCount.textContent = formatFindCount();
      }
    };

    const jumpToFindMatch = (delta = 0, focusEditor = false) => {
      if (state.viewMode === 'wysiwyg') {
        ensureEditorVisibleForReplace();
      }
      if (!findMatches.length) computeFindMatches();
      if (!findMatches.length) return;
      if (delta !== 0) findCursor = (findCursor + delta + findMatches.length) % findMatches.length;
      const m = findMatches[findCursor];
      if (!m) return;
      findCount.textContent = formatFindCount();
      const ta = $('noteBodyInput');
      ta.setSelectionRange(m.start, m.end);
      const approxLines = countNewlinesBefore(ta.value, m.start);
      const metrics = getEditorLineMetrics();
      const lineTop = metrics.tops[approxLines] !== undefined
        ? metrics.tops[approxLines]
        : approxLines * getEditorLineHeightPx();
      ta.scrollTop = Math.max(0, lineTop - 60);
      updateEditorActiveLinePosition();
      if (focusEditor) ta.focus();
      else findInput.focus();
    };

    const open = (focusReplace = false) => {
      const note = getSelectedNote();
      if (!note) return;
      syncWysiwygToNote(false);
      findBar.classList.remove('hidden');
      syncFindReplaceState();
      const ta = $('noteBodyInput');
      if (state.viewMode === 'wysiwyg') {
        const activeLpTa = wyPaneEl.querySelector('textarea[data-lp-input]');
        let selText = '';
        if (activeLpTa && activeLpTa.selectionEnd > activeLpTa.selectionStart) {
          selText = activeLpTa.value.slice(activeLpTa.selectionStart, activeLpTa.selectionEnd);
        } else {
          const sel = window.getSelection();
          selText = sel && !sel.isCollapsed ? sel.toString() : '';
        }
        if (selText && selText.length <= 80 && !selText.includes('\n')) findInput.value = selText;
      } else if (ta && ta.selectionEnd > ta.selectionStart && ta.selectionEnd - ta.selectionStart <= 80) {
        const selText = ta.value.slice(ta.selectionStart, ta.selectionEnd);
        if (!selText.includes('\n')) findInput.value = selText;
      }
      findCursor = 0;
      computeFindMatches();
      if (focusReplace && !note.is_trashed && findInput.value) {
        replaceInput.focus();
        replaceInput.select();
      } else {
        findInput.focus();
        findInput.select();
      }
    };

    const close = (focusEditor = false) => {
      findBar.classList.add('hidden');
      findMatches = [];
      findMatchesCapped = false;
      findCursor = -1;
      if (findReturnViewMode) {
        const restoreMode = findReturnViewMode;
        findReturnViewMode = null;
        if (state.viewMode !== restoreMode) {
          state.viewMode = restoreMode;
          renderEditor();
        }
      }
      if (focusEditor) {
        if (state.viewMode === 'wysiwyg') {
          const activeTa = wyPaneEl.querySelector('textarea[data-lp-input]');
          if (activeTa) activeTa.focus();
        } else {
          $('noteBodyInput').focus();
        }
      }
    };

    const syncOnNoteChange = (hasNote) => {
      if (findBar.classList.contains('hidden')) return;
      if (!hasNote) { close(false); return; }
      syncFindReplaceState();
      computeFindMatches();
    };

    const replaceCurrentMatch = () => {
      const note = getSelectedNote();
      if (!note || note.is_trashed) return;
      ensureEditorVisibleForReplace();
      if (!findMatches.length) computeFindMatches();
      if (!findMatches.length) return;
      const m = findMatches[findCursor >= 0 && findCursor < findMatches.length ? findCursor : 0];
      if (!m) return;
      const rep = replaceInput.value;
      const ta = $('noteBodyInput');
      const afterPos = m.start + rep.length;
      replaceTextareaRange(ta, m.start, m.end, rep, m.start, afterPos);
      computeFindMatches();
      if (findMatches.length) {
        const nextIdx = findMatches.findIndex(x => x.start >= afterPos);
        findCursor = nextIdx >= 0 ? nextIdx : 0;
        jumpToFindMatch(0, false);
      } else {
        replaceInput.focus();
      }
    };

    const replaceAllMatches = () => {
      const note = getSelectedNote();
      const q = findInput.value;
      if (!note || note.is_trashed || !q) return;
      ensureEditorVisibleForReplace();
      const rep = replaceInput.value;
      const ta = $('noteBodyInput');
      const srcText = ta.value || '';
      const rx = new RegExp(escapeRegex(q), findCaseSensitive ? 'g' : 'gi');
      let count = 0;
      const nextText = srcText.replace(rx, () => { count++; return rep; });
      if (!count) return;
      replaceTextareaRange(ta, 0, srcText.length, nextText, 0, 0);
      computeFindMatches();
      showToast(t('toast_replaced_all', { n: count }), 'success');
      findInput.focus();
    };

    btnFindCase.addEventListener('click', () => {
      findCaseSensitive = !findCaseSensitive;
      btnFindCase.classList.toggle('active', findCaseSensitive);
      btnFindCase.setAttribute('aria-pressed', String(findCaseSensitive));
      findCursor = 0;
      computeFindMatches();
      if (findMatches.length) jumpToFindMatch(0, false);
    });

    findInput.addEventListener('input', () => {
      findCursor = 0;
      computeFindMatches();
      if (findMatches.length) jumpToFindMatch(0, false);
    });
    findInput.addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); jumpToFindMatch(e.shiftKey ? -1 : 1, false); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
    });
    replaceInput.addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); replaceCurrentMatch(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
    });
    $('btnReplaceOne').addEventListener('click', replaceCurrentMatch);
    $('btnReplaceAll').addEventListener('click', replaceAllMatches);
    $('btnFindNext').addEventListener('click', () => jumpToFindMatch(1, false));
    $('btnFindPrev').addEventListener('click', () => jumpToFindMatch(-1, false));
    $('btnCloseFind').addEventListener('click', () => close(true));

    return {
      open,
      close,
      syncOnNoteChange,
      clearReturnViewMode: () => { findReturnViewMode = null; },
      isOpen: () => !findBar.classList.contains('hidden')
    };
  }

  KN.createFindReplaceController = createFindReplaceController;
})(typeof window !== 'undefined' ? window : globalThis);
