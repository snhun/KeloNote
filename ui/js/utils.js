(function (global) {
  'use strict';
  const KN = global.KeloNote || (global.KeloNote = {});
  const {
    escapeHtml,
    escapeRegex,
    stripInlineDataImages,
    unescapeYamlStr,
    parseFrontmatter,
    normalizeTags,
    renderMarkdown
  } = KN.markdown;

  function fmtTime(ms) {
    const d = new Date(ms || 0);
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function formatTimestampTag(date = new Date()) {
    const p = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
  }

  let cachedHlQuery = '';
  let cachedHlRegex = null;
  function compileHighlightRegex(query) {
    const q = (query || '').trim();
    if (!q) return null;
    if (q === cachedHlQuery && cachedHlRegex) return cachedHlRegex;
    const tokens = Array.from(new Set(q.split(/\s+/).filter(Boolean).slice(0, 16)))
      .sort((a, b) => b.length - a.length);
    if (!tokens.length) return null;
    const escapedPattern = tokens.map(escapeRegex).join('|');
    cachedHlQuery = q;
    cachedHlRegex = new RegExp(`(${escapedPattern})`, 'gi');
    return cachedHlRegex;
  }

  function highlightText(raw, queryOrRegex) {
    const text = String(raw || '');
    const rx = queryOrRegex instanceof RegExp ? queryOrRegex : compileHighlightRegex(queryOrRegex);
    if (!rx) return escapeHtml(text);
    rx.lastIndex = 0;
    let out = '';
    let last = 0;
    let m;
    while ((m = rx.exec(text)) !== null) {
      if (m.index > last) out += escapeHtml(text.slice(last, m.index));
      out += `<mark class="hl">${escapeHtml(m[0])}</mark>`;
      last = m.index + m[0].length;
      if (m[0].length === 0) rx.lastIndex++;
    }
    if (last < text.length) out += escapeHtml(text.slice(last));
    return out;
  }

  function copyTextToClipboard(text, onSuccess) {
    const fallbackCopy = () => {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;';
      document.body.appendChild(ta);
      ta.select();
      try { if (document.execCommand('copy') && onSuccess) onSuccess(); } catch (_) {}
      ta.remove();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => { if (onSuccess) onSuccess(); }).catch(fallbackCopy);
    } else {
      fallbackCopy();
    }
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function countNewlinesBefore(str, pos) {
    let n = 0;
    const limit = Math.min(pos, str.length);
    for (let i = 0; i < limit; i++) {
      if (str.charCodeAt(i) === 10) n++;
    }
    return n;
  }

  function fastTextHash(str) {
    let h = 2166136261;
    const step = str.length > 4096 ? Math.floor(str.length / 1024) : 1;
    for (let i = 0; i < str.length; i += step) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function cssEsc(v) {
    return (typeof CSS !== 'undefined' && CSS.escape)
      ? CSS.escape(String(v))
      : String(v).replace(/["\\]/g, '\\$&');
  }

  function compressImageToDataUrl(file, errTooBigMsg) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('read failed'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => { img.src = ''; reject(new Error('decode failed')); };
        img.onload = () => {
          const maxSide = 1600;
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (!w || !h) { img.src = ''; reject(new Error('invalid image')); return; }
          if (w > maxSide || h > maxSide) {
            const scale = Math.min(maxSide / w, maxSide / h);
            w = Math.max(1, Math.round(w * scale));
            h = Math.max(1, Math.round(h * scale));
          }
          const canvas = document.createElement('canvas');
          try {
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            if (!ctx) { reject(new Error('canvas unavailable')); return; }
            ctx.drawImage(img, 0, 0, w, h);
            let dataUrl = '';
            try { dataUrl = canvas.toDataURL('image/webp', 0.82); } catch (_) {}
            if (!dataUrl || !dataUrl.startsWith('data:image/webp')) {
              dataUrl = canvas.toDataURL(file.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.84);
            }
            if (dataUrl.length > 2 * 1024 * 1024) {
              dataUrl = canvas.toDataURL('image/jpeg', 0.72);
            }
            if (dataUrl.length > 2 * 1024 * 1024) {
              reject(new Error(errTooBigMsg || 'Image exceeds 2 MB limit'));
              return;
            }
            resolve(dataUrl);
          } finally {
            // Release GPU/RAM backing store immediately instead of waiting for GC
            canvas.width = 0;
            canvas.height = 0;
            img.src = '';
          }
        };
        img.src = String(reader.result || '');
      };
      reader.readAsDataURL(file);
    });
  }

  function validateWebdavConfig(cfg) {
    const u = (cfg && cfg.url) || '';
    if (!/^https?:\/\//i.test(u) || /[?#\x00-\x1f]/.test(u)) {
      return 'err_wd_url';
    }
    const rest = u.replace(/^https?:\/\//i, '');
    const host = rest.split('/')[0].trim();
    if (!host || /\s/.test(host)) {
      return 'err_wd_host';
    }
    if (((cfg && cfg.remote_dir) || '').split('/').some(seg => seg.trim() === '..' || seg.includes('\\') || /[\x00-\x1f]/.test(seg))) {
      return 'err_wd_dir';
    }
    return null;
  }

  function stripMarkdownToPlainText(body) {
    return stripInlineDataImages(String(body || ''))
      .replace(/(```|~~~)[\s\S]*?\1/g, m => m.replace(/^(?:```|~~~)[^\n]*\n?|\n?(?:```|~~~)$/g, ''))
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^\s*>\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/gim, '')
      .replace(/^[#>\-*+\s]+/gm, '')
      .replace(/[*_`~=]/g, '')
      .trim();
  }

  function buildExportHtmlDocument({ title, body, lang, t }) {
    const safeTitle = escapeHtml(title || t('untitled_note'));
    const rawRendered = renderMarkdown(body, true, t).replace(/<button[^>]*data-copy-code="1"[^>]*>.*?<\/button>/g, '');
    const rendered = (/^\s*<h1[\s>]/i.test(rawRendered) || !title || !title.trim())
      ? rawRendered
      : `<h1>${safeTitle}</h1>${rawRendered}`;
    return `<!DOCTYPE html><html lang="${lang === 'en' ? 'en' : 'zh-CN'}"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${safeTitle}</title><style>body{max-width:820px;margin:32px auto;padding:0 20px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;line-height:1.75;color:#0f172a;background:#fff}h1,h2{border-bottom:1px solid #e2e8f0;padding-bottom:.25em}pre{background:#f3f5fa;padding:14px 16px;border-radius:8px;overflow-x:auto;border:1px solid #e2e8f0}code{background:#f3f5fa;padding:2px 5px;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9em}pre code{background:transparent;padding:0}blockquote,.md-callout{border-left:4px solid #2563eb;background:#f8fafc;padding:10px 14px;margin:1em 0;border-radius:0 8px 8px 0}.md-callout-title{font-size:12px;font-weight:700;text-transform:uppercase;margin-bottom:4px;color:#2563eb}.md-callout.tip{border-left-color:#0284c7}.md-callout.tip .md-callout-title{color:#0284c7}.md-callout.important{border-left-color:#0f766e}.md-callout.important .md-callout-title{color:#0f766e}.md-callout.warning{border-left-color:#d97706}.md-callout.warning .md-callout-title{color:#d97706}.md-callout.caution{border-left-color:#dc2626}.md-callout.caution .md-callout-title{color:#dc2626}.code-block-wrap{position:relative}.code-lang-badge{position:absolute;top:8px;right:10px;font-size:11px;color:#64748b;text-transform:lowercase}table{border-collapse:collapse;width:100%;margin:1em 0}th,td{border:1px solid #e2e8f0;padding:8px 12px;text-align:left}th{background:#f3f5fa}img{max-width:100%;height:auto;border-radius:8px}mark.hl{background:#fef08a;padding:0 2px;border-radius:3px}.task-item{list-style:none}.task-done{text-decoration:line-through;color:#64748b}a{color:#2563eb}</style></head><body>${rendered}</body></html>`;
  }

  function parseMarkdownFileToNote({ raw, filename, lastModified, targetNb, uidFn, nowMsFn, t }) {
    const { meta, listTags, body } = parseFrontmatter(raw);
    const fallbackTitle = String(filename || '').replace(/\.(md|markdown|txt)$/i, '') || t('imported_note_fallback');
    const title = meta.title || fallbackTitle;
    let tags = [t('imported_tag')];
    if (listTags !== null) {
      tags = listTags;
    } else if (typeof meta.tags === 'string' && meta.tags.startsWith('[') && meta.tags.endsWith(']')) {
      let parsed = [];
      try {
        const j = JSON.parse(meta.tags);
        if (Array.isArray(j)) parsed = j.map(x => String(x).trim()).filter(Boolean);
      } catch (_) {
        parsed = meta.tags.slice(1, -1).split(',')
          .map(x => {
            const item = x.trim();
            if ((item.startsWith('"') && item.endsWith('"')) || (item.startsWith("'") && item.endsWith("'"))) {
              return unescapeYamlStr(item.slice(1, -1));
            }
            return item;
          })
          .filter(Boolean);
      }
      tags = parsed;
    }
    tags = normalizeTags(tags.map(x => String(x)));
    const parseFmTime = (val, fallback) => {
      if (val === undefined || val === null || val === '') return fallback;
      const num = Number(val);
      if (Number.isFinite(num) && num > 0) return num;
      const parsed = Date.parse(String(val));
      return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    };
    const now = nowMsFn();
    const fileTs = (typeof lastModified === 'number' && lastModified > 0) ? lastModified : now;
    const createdAt = parseFmTime(meta.created_at || meta.created || meta.date, fileTs);
    const updatedAt = parseFmTime(meta.updated_at || meta.updated || meta.lastmod, fileTs);
    return {
      id: uidFn(),
      notebook_id: targetNb,
      title,
      body,
      is_todo: meta.is_todo === 'true',
      todo_completed: meta.todo_completed === 'true',
      is_pinned: meta.is_pinned === 'true',
      is_trashed: false,
      tags,
      created_at: createdAt,
      updated_at: updatedAt
    };
  }

  KN.utils = {
    fmtTime,
    fmtBytes,
    formatTimestampTag,
    compileHighlightRegex,
    highlightText,
    copyTextToClipboard,
    triggerDownload,
    countNewlinesBefore,
    fastTextHash,
    cssEsc,
    compressImageToDataUrl,
    validateWebdavConfig,
    stripMarkdownToPlainText,
    buildExportHtmlDocument,
    parseMarkdownFileToNote
  };
})(typeof window !== 'undefined' ? window : globalThis);
