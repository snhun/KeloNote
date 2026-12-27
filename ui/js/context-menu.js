(function (global) {
  'use strict';
  const KN = global.KeloNote || (global.KeloNote = {});
  const { escapeHtml } = KN.markdown;
  const { svgIcon } = KN;

  function createContextMenuController({ ctxMenu }) {
    let ctxActions = [];
    let ctxTriggerEl = null;
    let lastClosedTriggerEl = null;
    let lastClosedAt = 0;
    let suppressCtxCloseUntil = 0;

    const close = () => {
      if (!ctxMenu.classList.contains('hidden')) {
        ctxMenu.classList.add('hidden');
        ctxMenu.innerHTML = '';
        ctxActions = [];
        lastClosedTriggerEl = ctxTriggerEl;
        lastClosedAt = performance.now();
        ctxTriggerEl = null;
      }
    };

    const show = (x, y, items, triggerEl = null) => {
      if (triggerEl && triggerEl === lastClosedTriggerEl && performance.now() - lastClosedAt < 120) {
        lastClosedTriggerEl = null;
        return;
      }
      ctxTriggerEl = triggerEl;
      ctxActions = [];
      const parts = [];
      for (const item of items) {
        if (item.sep) {
          parts.push('<div class="ctx-sep" role="separator"></div>');
          continue;
        }
        const idx = ctxActions.length;
        ctxActions.push(item.onClick);
        const cls = item.danger ? 'ctx-item danger' : 'ctx-item';
        parts.push(`<button type="button" class="${cls}" role="menuitem" data-ctx-idx="${idx}" ${item.disabled ? 'disabled' : ''}>${item.icon ? svgIcon(item.icon, 'sm') : ''}<span>${escapeHtml(item.label)}</span></button>`);
      }
      ctxMenu.innerHTML = parts.join('');
      ctxMenu.classList.remove('hidden');
      const rect = ctxMenu.getBoundingClientRect();
      const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
      const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
      ctxMenu.style.left = left + 'px';
      ctxMenu.style.top = top + 'px';
      const firstItem = ctxMenu.querySelector('.ctx-item:not(:disabled)');
      if (firstItem) firstItem.focus();
    };

    const bindLongPress = (container, selector) => {
      let lpTimer = null;
      let startX = 0;
      let startY = 0;
      const cancel = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } };
      container.addEventListener('touchstart', e => {
        if (!e.touches || e.touches.length !== 1) return;
        const target = e.target.closest(selector);
        if (!target) return;
        const touch = e.touches[0];
        startX = touch.clientX;
        startY = touch.clientY;
        cancel();
        lpTimer = setTimeout(() => {
          lpTimer = null;
          suppressCtxCloseUntil = performance.now() + 450;
          target.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true, cancelable: true, clientX: startX, clientY: startY
          }));
        }, 520);
      }, { passive: true });
      container.addEventListener('touchmove', e => {
        if (!lpTimer || !e.touches || !e.touches.length) return;
        if (Math.hypot(e.touches[0].clientX - startX, e.touches[0].clientY - startY) > 10) cancel();
      }, { passive: true });
      container.addEventListener('touchend', cancel, { passive: true });
      container.addEventListener('touchcancel', cancel, { passive: true });
    };

    ctxMenu.addEventListener('click', e => {
      const btn = e.target.closest('[data-ctx-idx]');
      if (!btn || btn.disabled) return;
      const fn = ctxActions[Number(btn.dataset.ctxIdx)];
      close();
      if (typeof fn === 'function') fn();
    });

    ctxMenu.addEventListener('keydown', e => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const items = Array.from(ctxMenu.querySelectorAll('.ctx-item:not(:disabled)'));
      if (!items.length) return;
      e.preventDefault();
      const idx = items.indexOf(document.activeElement);
      const next = e.key === 'ArrowDown'
        ? (idx + 1) % items.length
        : (idx <= 0 ? items.length - 1 : idx - 1);
      items[next].focus();
    });

    ctxMenu.addEventListener('contextmenu', e => e.preventDefault());

    document.addEventListener('click', e => {
      if (performance.now() < suppressCtxCloseUntil && !ctxMenu.contains(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (!ctxMenu.contains(e.target)) close();
    }, true);

    return {
      show,
      close,
      bindLongPress,
      isOpen: () => !ctxMenu.classList.contains('hidden')
    };
  }

  KN.createContextMenuController = createContextMenuController;
})(typeof window !== 'undefined' ? window : globalThis);
