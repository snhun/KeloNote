(function (root) {
  'use strict';
  const KN = (root.KeloNote = root.KeloNote || {});

  const TASK_LINE_RE = /^(\s*[-*+]\s+)\[([ xX])\](?:\s+(.*)|\s*)$/;
  const DATA_IMAGE_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g;

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  const escapeRegex = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  function stripInlineDataImages(text) {
    const s = String(text || '');
    if (!s.includes('data:image/')) return s;
    return s.replace(DATA_IMAGE_RE, '');
  }

  function sanitizeFilename(name) {
    const cleaned = (name || 'untitled')
      .replace(/[\x00-\x1f\\/:*?"<>|\r\n]/g, '_')
      .trim()
      .replace(/[. ]+$/, '')
      .slice(0, 48);
    if (!cleaned) return 'untitled';
    const stem = cleaned.split('.')[0].trimEnd();
    if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(stem)) return '_' + cleaned;
    return cleaned;
  }

  function escapeYamlStr(s) {
    return String(s)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t');
  }

  function unescapeYamlStr(s) {
    return String(s).replace(/\\([\\nrt"])/g, (_, ch) => {
      if (ch === 'n') return '\n';
      if (ch === 'r') return '\r';
      if (ch === 't') return '\t';
      return ch;
    });
  }

  function formatNoteMarkdown(note) {
    const tags = (note.tags || []).map(tag => `"${escapeYamlStr(tag)}"`).join(', ');
    return `---\nid: "${escapeYamlStr(note.id)}"\nnotebook_id: "${escapeYamlStr(note.notebook_id)}"\ntitle: "${escapeYamlStr(note.title)}"\nis_todo: ${Boolean(note.is_todo)}\ntodo_completed: ${Boolean(note.todo_completed)}\nis_pinned: ${Boolean(note.is_pinned)}\nis_trashed: ${Boolean(note.is_trashed)}\ntags: [${tags}]\ncreated_at: ${note.created_at}\nupdated_at: ${note.updated_at}\n---\n\n${String(note.body || '').replace(/[\r\n]+$/, '')}\n`;
  }

  function parseFrontmatter(raw) {
    const norm = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const m = norm.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
    if (!m) return { meta: {}, listTags: null, body: norm };
    const meta = {};
    let listTags = null;
    let inTagsList = false;
    let parsedKeys = 0;
    for (const line of m[1].split('\n')) {
      if (inTagsList) {
        const li = line.match(/^\s*-\s+(.*)$/);
        if (li) {
          const rawItem = li[1].trim();
          const val = (rawItem.startsWith('"') && rawItem.endsWith('"')) || (rawItem.startsWith("'") && rawItem.endsWith("'"))
            ? unescapeYamlStr(rawItem.slice(1, -1))
            : rawItem;
          if (val) listTags.push(val);
          continue;
        }
        inTagsList = false;
      }
      const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
      if (kv) {
        parsedKeys++;
        const key = kv[1];
        const rawVal = kv[2].trim();
        if (key === 'tags' && rawVal === '') {
          listTags = [];
          inTagsList = true;
        } else {
          meta[key] = (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))
            ? unescapeYamlStr(rawVal.slice(1, -1))
            : rawVal;
        }
      }
    }
    if (parsedKeys === 0) return { meta: {}, listTags: null, body: norm };
    return { meta, listTags, body: m[2].replace(/^\n+/, '') };
  }

  function normalizeTags(rawTags) {
    if (!Array.isArray(rawTags) || !rawTags.length) return [];
    const seen = new Set();
    const cleaned = [];
    for (const rawTag of rawTags) {
      if (typeof rawTag !== 'string') continue;
      const tag = rawTag.trim().replace(/^#+/, '').trim();
      if (tag && !seen.has(tag)) {
        seen.add(tag);
        cleaned.push(tag);
      }
    }
    return cleaned;
  }

  function splitTableRow(rowStr) {
    let trimmed = rowStr.trim();
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|')) {
      let bs = 0;
      for (let k = trimmed.length - 2; k >= 0 && trimmed[k] === '\\'; k--) bs++;
      if (bs % 2 === 0) trimmed = trimmed.slice(0, -1);
    }
    const cells = [];
    let cur = '';
    let inCode = false;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === '\\' && !inCode && trimmed[i + 1] === '|') {
        cur += '|';
        i++;
        continue;
      }
      if (ch === '`') inCode = !inCode;
      if (ch === '|' && !inCode) {
        cells.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  function isTableStart(lines, idx) {
    return idx + 1 < lines.length
      && lines[idx].includes('|')
      && /^\s*\|?(?:\s*:?-+:?\s*\|)+(?:\s*:?-+:?\s*)?$/.test(lines[idx + 1]);
  }

  function isHrLine(line) {
    return /^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line);
  }

  function matchFenceStart(line) {
    const m = line.trim().match(/^(`{3,}|~{3,})(.*)$/);
    return m ? { char: m[1][0], len: m[1].length, lang: m[2].trim() } : null;
  }

  function isFenceClose(line, fence) {
    const trimmed = line.trim();
    return trimmed.length >= fence.len && trimmed.split('').every(ch => ch === fence.char);
  }

  function renderInline(text) {
    const tokens = [];
    const stash = html => {
      const id = `\x00TOK${tokens.length}\x00`;
      tokens.push(html);
      return id;
    };

    let s = escapeHtml(String(text || '').replace(/\x00/g, ''))
      .replace(/``([\s\S]+?)``|`([^`]+)`|\\([\\`*_{}[\]()#+\-.!~=])/g, (_, dbl, sgl, esc) => {
        if (esc !== undefined) return stash(esc);
        return stash(`<code>${dbl !== undefined ? dbl.trim() : sgl}</code>`);
      });
    s = s.replace(
      /!\[([^\]]*)\]\(((?:https?:\/\/|data:image\/(?:png|jpeg|jpg|webp|gif);base64,)(?:[^\s()]|\([^\s()]*\))+)\)/g,
      (_, alt, src) => stash(`<img src="${src}" alt="${alt}" loading="lazy" />`)
    );
    s = s.replace(
      /\[([^\]]+)\]\(((?:https?:\/\/|mailto:)(?:[^\s()]|\([^\s()]*\))+)\)/g,
      (_, label, href) => {
        const hrefTok = stash(href);
        return `<a href="${hrefTok}" target="_blank" rel="noopener noreferrer">${label}</a>`;
      }
    );
    s = s.replace(
      /&lt;((?:https?:\/\/|mailto:)(?:[^\s&<>]|&amp;)+)&gt;/g,
      (_, href) => stash(`<a href="${href}" target="_blank" rel="noopener noreferrer">${href}</a>`)
    );
    s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
    s = s.replace(/\*\*((?:(?!\*\*).)+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[\s(])__([^_\s][^_]*?)__(?=[\s).,!?;:]|$)/g, '$1<strong>$2</strong>');
    s = s.replace(/==([^\s=](?:[^=]*?[^\s=])?)==/g, '<mark class="hl">$1</mark>');
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    // Avoid turning arithmetic expressions like 2*3*4 into 2<em>3</em>4 while preserving *italic* and CJK *斜体*
    s = s.replace(/(^|[^a-zA-Z0-9])\*(\S(?:[^*]*?\S)?)\*(?![a-zA-Z0-9])/g, '$1<em>$2</em>');
    s = s.replace(/(^|[\s(])_([^_\s][^_]*?)_(?=[\s).,!?;:]|$)/g, '$1<em>$2</em>');
    for (let pass = 0; pass < 4 && s.includes('\x00TOK'); pass++) {
      s = s.replace(/\x00TOK(\d+)\x00/g, (_, idx) => tokens[Number(idx)] ?? '');
    }
    return s;
  }

  function renderMarkdown(md, readOnly = false, translateFn = null) {
    const tr = typeof translateFn === 'function' ? translateFn : (k => (k === 'code_copy' ? 'Copy' : ''));
    const lines = (md || '').replace(/\r\n?/g, '\n').split('\n');
    const parts = [];
    let i = 0;
    let taskIdx = 0;
    let headingIdx = 0;

    while (i < lines.length) {
      const line = lines[i];

      const fence = matchFenceStart(line);
      if (fence) {
        const langToken = (fence.lang.split(/\s+/)[0] || '').replace(/[^a-zA-Z0-9_+#.-]/g, '');
        const lang = escapeHtml(langToken);
        const langBadge = lang ? `<span class="code-lang-badge">${lang}</span>` : '';
        const codeLines = [];
        i++;
        while (i < lines.length && !isFenceClose(lines[i], fence)) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        parts.push(`<div class="code-block-wrap">${langBadge}<button type="button" class="code-copy-btn" data-copy-code="1">${escapeHtml(tr('code_copy'))}</button><pre><code class="lang-${lang}">${escapeHtml(codeLines.join('\n'))}</code></pre></div>`);
        continue;
      }

      if (isTableStart(lines, i)) {
        const headers = splitTableRow(line);
        const aligns = splitTableRow(lines[i + 1]).map(cell => {
          const l = cell.startsWith(':');
          const r = cell.endsWith(':');
          if (l && r) return ' style="text-align:center"';
          if (r) return ' style="text-align:right"';
          return '';
        });
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        parts.push('<div class="md-table-wrap"><table><thead><tr>' + headers.map((h, idx) => `<th${aligns[idx] || ''}>${renderInline(h)}</th>`).join('') + '</tr></thead><tbody>');
        for (const r of rows) {
          parts.push('<tr>' + headers.map((_, idx) => `<td${aligns[idx] || ''}>${renderInline(r[idx] || '')}</td>`).join('') + '</tr>');
        }
        parts.push('</tbody></table></div>');
        continue;
      }

      const hMatch = line.match(/^(#{1,6})\s+(.*)$/);
      if (hMatch) {
        const hIdx = headingIdx++;
        const headingContent = hMatch[2].replace(/\s+#+\s*$/, '');
        parts.push(`<h${hMatch[1].length} data-heading-idx="${hIdx}">${renderInline(headingContent)}</h${hMatch[1].length}>`);
        i++;
        continue;
      }

      if (isHrLine(line)) {
        parts.push('<hr />');
        i++;
        continue;
      }

      if (line.trim().startsWith('>')) {
        const qLines = [];
        while (i < lines.length && lines[i].trim().startsWith('>')) {
          qLines.push(lines[i].trim().replace(/^>\s?/, ''));
          i++;
        }
        const calloutMatch = qLines.length && qLines[0].match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
        if (calloutMatch) {
          const kind = calloutMatch[1].toLowerCase();
          const label = calloutMatch[2] ? renderInline(calloutMatch[2]) : calloutMatch[1].toUpperCase();
          const bodyLines = qLines.slice(1);
          parts.push(`<div class="md-callout ${kind}"><div class="md-callout-title">${label}</div>${bodyLines.length ? `<div>${bodyLines.map(renderInline).join('<br />')}</div>` : ''}</div>`);
        } else {
          parts.push(`<blockquote>${qLines.map(renderInline).join('<br />')}</blockquote>`);
        }
        continue;
      }

      if (/^\s*[-*+]\s+/.test(line)) {
        parts.push('<ul>');
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          const leadSpaces = lines[i].match(/^\s*/)[0].replace(/\t/g, '  ').length;
          const level = Math.min(Math.floor(leadSpaces / 2), 4);
          const tMatch = lines[i].match(TASK_LINE_RE);
          if (tMatch) {
            const checked = tMatch[2].toLowerCase() === 'x';
            const idx = taskIdx++;
            const styleAttr = level > 0 ? ` style="margin-left:${(level * 1.25 - 0.5).toFixed(2)}em"` : '';
            parts.push(`<li class="task-item"${styleAttr}><input type="checkbox" data-task-idx="${idx}" ${checked ? 'checked' : ''} ${readOnly ? 'disabled' : ''} /><span class="${checked ? 'task-done' : ''}">${renderInline(tMatch[3] || '')}</span></li>`);
          } else {
            const content = lines[i].replace(/^\s*[-*+]\s+/, '');
            const styleAttr = level > 0 ? ` style="margin-left:${(level * 1.25).toFixed(2)}em"` : '';
            parts.push(`<li${styleAttr}>${renderInline(content)}</li>`);
          }
          i++;
        }
        parts.push('</ul>');
        continue;
      }

      if (/^\s*\d+\.\s+/.test(line)) {
        const firstNum = Number(line.match(/^\s*(\d+)\./)[1]);
        parts.push(firstNum !== 1 ? `<ol start="${firstNum}">` : '<ol>');
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          const leadSpaces = lines[i].match(/^\s*/)[0].replace(/\t/g, '  ').length;
          const level = Math.min(Math.floor(leadSpaces / 2), 4);
          const styleAttr = level > 0 ? ` style="margin-left:${(level * 1.25).toFixed(2)}em"` : '';
          parts.push(`<li${styleAttr}>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
          i++;
        }
        parts.push('</ol>');
        continue;
      }

      if (line.trim() === '') { i++; continue; }

      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() !== '' &&
        !isHrLine(lines[i]) &&
        !isTableStart(lines, i) &&
        !/^(#{1,6}\s|```|~~~|>|[-*+]\s|\d+\.\s)/.test(lines[i].trim())
      ) {
        pLines.push(lines[i]);
        i++;
      }
      if (pLines.length === 0) {
        pLines.push(lines[i]);
        i++;
      }
      parts.push(`<p>${pLines.map(renderInline).join('<br />')}</p>`);
    }
    return parts.length ? parts.join('') : `<p class="text-muted">${escapeHtml(tr('preview_empty'))}</p>`;
  }

  function splitMarkdownBlocks(md) {
    const norm = (md || '').replace(/\r\n?/g, '\n');
    if (norm === '') return [{ raw: '', startLine: 1 }];
    const lines = norm.split('\n');
    const blocks = [];
    let i = 0;
    while (i < lines.length) {
      if (lines[i].trim() === '') {
        blocks.push({ raw: lines[i], startLine: i + 1 });
        i++;
        continue;
      }
      const fence = matchFenceStart(lines[i]);
      if (fence) {
        const start = i++;
        while (i < lines.length && !isFenceClose(lines[i], fence)) i++;
        if (i < lines.length) i++;
        blocks.push({ raw: lines.slice(start, i).join('\n'), startLine: start + 1 });
        continue;
      }
      if (isTableStart(lines, i)) {
        const start = i;
        i += 2;
        while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') i++;
        blocks.push({ raw: lines.slice(start, i).join('\n'), startLine: start + 1 });
        continue;
      }
      if (/^(#{1,6})\s+/.test(lines[i]) || isHrLine(lines[i])) {
        blocks.push({ raw: lines[i], startLine: i + 1 });
        i++;
        continue;
      }
      if (lines[i].trim().startsWith('>')) {
        const start = i;
        while (i < lines.length && lines[i].trim().startsWith('>')) i++;
        blocks.push({ raw: lines.slice(start, i).join('\n'), startLine: start + 1 });
        continue;
      }
      if (/^\s*[-*+]\s+/.test(lines[i])) {
        const start = i;
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) i++;
        blocks.push({ raw: lines.slice(start, i).join('\n'), startLine: start + 1 });
        continue;
      }
      if (/^\s*\d+\.\s+/.test(lines[i])) {
        const start = i;
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) i++;
        blocks.push({ raw: lines.slice(start, i).join('\n'), startLine: start + 1 });
        continue;
      }
      const start = i;
      while (
        i < lines.length &&
        lines[i].trim() !== '' &&
        !isHrLine(lines[i]) &&
        !isTableStart(lines, i) &&
        !/^(#{1,6}\s|```|~~~|>|[-*+]\s|\d+\.\s)/.test(lines[i].trim())
      ) {
        i++;
      }
      if (i === start) i++;
      blocks.push({ raw: lines.slice(start, i).join('\n'), startLine: start + 1 });
    }
    return blocks.length ? blocks : [{ raw: '', startLine: 1 }];
  }

  function toggleTaskCheckboxInMarkdown(text, targetIdx, checked) {
    let seen = 0;
    let activeFence = null;
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!activeFence) {
        const fm = matchFenceStart(lines[i]);
        if (fm) { activeFence = fm; continue; }
        if (TASK_LINE_RE.test(lines[i])) {
          if (seen === targetIdx) {
            lines[i] = lines[i].replace(/^(\s*[-*+]\s+)\[[ xX]\]/, `$1[${checked ? 'x' : ' '}]`);
            break;
          }
          seen++;
        }
      } else if (isFenceClose(lines[i], activeFence)) {
        activeFence = null;
      }
    }
    return lines.join('\n');
  }

  function computeNoteMetrics(text) {
    const src = String(text || '');
    let nonWs = 0;
    let b64Bytes = 0;
    let lines = src ? 1 : 0;
    let taskTotal = 0;
    let taskDone = 0;
    const headings = [];
    let activeFence = null;
    let lineStart = 0;
    let curLineIdx = 0;
    const len = src.length;
    for (let i = 0; i <= len; i++) {
      const isEnd = i === len || src.charCodeAt(i) === 10;
      if (!isEnd) {
        const ch = src.charCodeAt(i);
        if (ch !== 32 && ch !== 9 && ch !== 13) nonWs++;
        continue;
      }
      if (i < len) lines++;
      const curLineStart = lineStart;
      const lineIdx = curLineIdx++;
      const line = src.slice(lineStart, i).replace(/\r$/, '');
      lineStart = i + 1;
      if (line.includes('data:image/')) {
        const b64Matches = line.match(DATA_IMAGE_RE);
        if (b64Matches) {
          for (const b64 of b64Matches) {
            b64Bytes += b64.length;
            nonWs = Math.max(0, nonWs - b64.length);
          }
        }
      }
      if (!activeFence) {
        const fm = matchFenceStart(line);
        if (fm) { activeFence = fm; continue; }
        const hm = line.match(/^(#{1,6})\s+(.*)$/);
        if (hm) {
          const cleanHeading = hm[2]
            .replace(/\s+#+\s*$/, '')
            .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
            .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
            .replace(/[`*_~=]/g, '')
            .trim();
          headings.push({ idx: headings.length, level: hm[1].length, text: cleanHeading || hm[2].trim(), offset: curLineStart, lineIdx });
          continue;
        }
        const tm = line.match(TASK_LINE_RE);
        if (tm) {
          taskTotal++;
          if (tm[2] === 'x' || tm[2] === 'X') taskDone++;
        }
      } else if (isFenceClose(line, activeFence)) {
        activeFence = null;
      }
    }
    const charCount = Math.max(0, len - b64Bytes);
    const readMins = Math.max(1, Math.ceil(nonWs / 350));
    return {
      body: src,
      charCount,
      lines,
      readMins,
      headings,
      taskSuffix: taskTotal ? ` · ☑ ${taskDone}/${taskTotal}` : ''
    };
  }

  // Strip inline Base64 images before slicing so leading screenshots never blank out the card snippet
  function extractCleanSnippet(body) {
    const raw = stripInlineDataImages(body);
    return raw
      .slice(0, 1200)
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt) => alt || '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[#*`>\-\[\]]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 56);
  }

  const api = {
    TASK_LINE_RE,
    DATA_IMAGE_RE,
    escapeHtml,
    escapeRegex,
    stripInlineDataImages,
    sanitizeFilename,
    escapeYamlStr,
    unescapeYamlStr,
    formatNoteMarkdown,
    parseFrontmatter,
    normalizeTags,
    splitTableRow,
    isTableStart,
    isHrLine,
    matchFenceStart,
    isFenceClose,
    renderInline,
    renderMarkdown,
    splitMarkdownBlocks,
    toggleTaskCheckboxInMarkdown,
    computeNoteMetrics,
    extractCleanSnippet
  };

  KN.markdown = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
