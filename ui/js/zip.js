(function (root) {
  'use strict';
  const KN = (root.KeloNote = root.KeloNote || {});
  const MD = KN.markdown || (typeof require === 'function' ? require('./markdown.js') : {});
  const MAX_MANIFEST_BYTES = KN.MAX_MANIFEST_BYTES || (64 * 1024 * 1024);

  const CRC_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      tbl[i] = c >>> 0;
    }
    return tbl;
  })();

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  async function deflateRaw(bytes) {
    if (typeof CompressionStream === 'undefined') return { data: bytes, method: 0 };
    try {
      const cs = new CompressionStream('deflate-raw');
      const writer = cs.writable.getWriter();
      writer.write(bytes).catch(() => {});
      writer.close().catch(() => {});
      return { data: new Uint8Array(await new Response(cs.readable).arrayBuffer()), method: 8 };
    } catch (_) {
      return { data: bytes, method: 0 };
    }
  }

  async function inflateRaw(bytes, maxBytes = MAX_MANIFEST_BYTES, tr = k => k) {
    if (typeof DecompressionStream === 'undefined') throw new Error(tr('err_no_inflate'));
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(bytes).catch(() => {});
    writer.close().catch(() => {});
    const reader = ds.readable.getReader();
    const chunks = [];
    let total = 0;
    for (let step = await reader.read(); !step.done; step = await reader.read()) {
      const { value } = step;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(tr('err_zip_inflate_big'));
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
    return out;
  }

  async function buildWorkspaceZipUint8(snapshot, tr = k => k) {
    const enc = new TextEncoder();
    const nowDate = new Date();
    const dosTime = ((nowDate.getHours() & 0x1f) << 11) | ((nowDate.getMinutes() & 0x3f) << 5) | ((nowDate.getSeconds() >> 1) & 0x1f);
    const dosDate = ((Math.max(0, nowDate.getFullYear() - 1980) & 0x7f) << 9) | (((nowDate.getMonth() + 1) & 0x0f) << 5) | (nowDate.getDate() & 0x1f);
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    let rawBytes = 0;
    let entryCount = 0;

    const addEntry = async (name, bytes) => {
      if (entryCount >= 65535) throw new Error(tr('err_zip_cd'));
      rawBytes += bytes.length;
      entryCount++;
      const nameBytes = enc.encode(name);
      const crc = crc32(bytes);
      const comp = await deflateRaw(bytes);

      const lh = new ArrayBuffer(30);
      const lv = new DataView(lh);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, comp.method, true);
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, comp.data.length, true);
      lv.setUint32(22, bytes.length, true);
      lv.setUint16(26, nameBytes.length, true);
      localParts.push(new Uint8Array(lh), nameBytes, comp.data);

      const ch = new ArrayBuffer(46);
      const cv = new DataView(ch);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, comp.method, true);
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, comp.data.length, true);
      cv.setUint32(24, bytes.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      centralParts.push(new Uint8Array(ch), nameBytes);
      offset += 30 + nameBytes.length + comp.data.length;
    };

    await addEntry('manifest.json', enc.encode(JSON.stringify(snapshot)));
    const seen = new Set(['manifest.json']);
    const notes = snapshot.notes || [];
    for (let idx = 0; idx < notes.length; idx++) {
      const note = notes[idx];
      const cleanedId = String(note.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const shortId = cleanedId ? cleanedId.slice(-8) : ('n' + idx);
      const safeTitle = MD.sanitizeFilename(note.title);
      let fname = `notes/${safeTitle}_${shortId}.md`;
      let suffix = idx;
      while (seen.has(fname)) {
        fname = `notes/${safeTitle}_${shortId}_${suffix++}.md`;
      }
      seen.add(fname);
      await addEntry(fname, enc.encode(MD.formatNoteMarkdown(note)));
    }

    const centralSize = centralParts.reduce((s, a) => s + a.length, 0);
    const eocd = new ArrayBuffer(22);
    const ev = new DataView(eocd);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, entryCount, true);
    ev.setUint16(10, entryCount, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);

    const out = new Uint8Array(offset + centralSize + 22);
    let pos = 0;
    for (const p of localParts) { out.set(p, pos); pos += p.length; }
    for (const p of centralParts) { out.set(p, pos); pos += p.length; }
    out.set(new Uint8Array(eocd), pos);
    return { zipBytes: out, rawBytes, snapshot };
  }

  async function extractEntryBytes(bytes, dv, entry, maxBudget, tr) {
    const { method, expectedCrc, compSize, uncompSize, localOffset } = entry;
    if (method !== 0 && method !== 8) throw new Error(tr('err_zip_method', { method }));
    if (uncompSize > maxBudget) throw new Error(tr('err_zip_too_big'));
    if (localOffset + 30 > bytes.length || dv.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error(tr('err_zip_lh'));
    }
    const lhNameLen = dv.getUint16(localOffset + 26, true);
    const lhExtraLen = dv.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
    if (dataStart + compSize > bytes.length) throw new Error(tr('err_zip_oob'));
    const compData = bytes.subarray(dataStart, dataStart + compSize);
    const rawData = method === 8 ? await inflateRaw(compData, maxBudget, tr) : compData;
    if (rawData.length > maxBudget) throw new Error(tr('err_zip_inflate_big'));
    if (expectedCrc && crc32(rawData) !== expectedCrc) throw new Error(tr('err_zip_crc'));
    return rawData;
  }

  async function parseWorkspaceZipUint8(bytes, tr = k => k) {
    if (bytes.length < 22) throw new Error(tr('err_zip_invalid'));
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const dec = new TextDecoder('utf-8');
    let eocdPos = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50 && i + 22 + dv.getUint16(i + 20, true) === bytes.length) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos < 0) throw new Error(tr('err_zip_invalid'));
    const entryCount = dv.getUint16(eocdPos + 10, true);
    if (entryCount > 50000) throw new Error(tr('err_zip_cd'));
    let cdOffset = dv.getUint32(eocdPos + 16, true);

    let candidate = null;
    const mdEntries = [];
    for (let i = 0; i < entryCount; i++) {
      if (cdOffset + 46 > bytes.length || dv.getUint32(cdOffset, true) !== 0x02014b50) break;
      const method = dv.getUint16(cdOffset + 10, true);
      const expectedCrc = dv.getUint32(cdOffset + 16, true);
      const compSize = dv.getUint32(cdOffset + 20, true);
      const uncompSize = dv.getUint32(cdOffset + 24, true);
      const nameLen = dv.getUint16(cdOffset + 28, true);
      const extraLen = dv.getUint16(cdOffset + 30, true);
      const commentLen = dv.getUint16(cdOffset + 32, true);
      const localOffset = dv.getUint32(cdOffset + 42, true);
      if (cdOffset + 46 + nameLen > bytes.length) throw new Error(tr('err_zip_cd'));
      const name = dec.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
      cdOffset += 46 + nameLen + extraLen + commentLen;

      if (name.endsWith('/') || name.endsWith('\\')) continue;
      if (name === 'manifest.json') {
        candidate = { method, expectedCrc, compSize, uncompSize, localOffset };
        break;
      }
      if (!candidate && (name.endsWith('/manifest.json') || name.endsWith('\\manifest.json'))) {
        candidate = { method, expectedCrc, compSize, uncompSize, localOffset };
      }
      if (/\.(md|markdown)$/i.test(name)) {
        mdEntries.push({ name, method, expectedCrc, compSize, uncompSize, localOffset });
      }
    }

    if (candidate) {
      const rawData = await extractEntryBytes(bytes, dv, candidate, MAX_MANIFEST_BYTES, tr);
      const snap = JSON.parse(dec.decode(rawData));
      if (!snap || typeof snap !== 'object' || !Array.isArray(snap.notebooks) || !Array.isArray(snap.notes)) {
        throw new Error(tr('err_zip_bad_manifest'));
      }
      return snap;
    }

    // Fallback: import standard Markdown-only ZIP archives into nested notebooks
    if (!mdEntries.length) throw new Error(tr('err_zip_no_manifest'));
    const now = Date.now();
    const notebooks = [];
    const nbByPath = new Map();
    const notes = [];
    let budgetLeft = MAX_MANIFEST_BYTES;

    for (const ent of mdEntries) {
      const segs = ent.name.replace(/\\/g, '/').split('/').map(s => s.trim()).filter(s => s && s !== '.');
      if (!segs.length || segs.some(s => s === '..' || s.startsWith('.') || s === '__MACOSX' || s === 'node_modules')) {
        continue;
      }
      if (ent.uncompSize > 16 * 1024 * 1024) continue;
      const rawData = await extractEntryBytes(bytes, dv, ent, budgetLeft, tr);
      budgetLeft -= rawData.length;
      const content = dec.decode(rawData);

      const dirSegs = segs.slice(0, -1);
      let parentId = null;
      let pathKey = '';
      for (const dir of dirSegs) {
        pathKey = pathKey ? `${pathKey}/${dir}` : dir;
        if (nbByPath.has(pathKey)) {
          parentId = nbByPath.get(pathKey);
        } else {
          const nbId = `nb-zip-${now}-${notebooks.length}`;
          notebooks.push({
            id: nbId,
            title: dir,
            parent_id: parentId,
            icon: '📁',
            created_at: now + notebooks.length,
            updated_at: now + notebooks.length
          });
          nbByPath.set(pathKey, nbId);
          parentId = nbId;
        }
      }

      let notebookId = parentId;
      if (!notebookId) {
        if (!nbByPath.has('__root__')) {
          const nbId = `nb-zip-${now}-root`;
          notebooks.push({ id: nbId, title: 'Imported Notes', parent_id: null, icon: '📁', created_at: now, updated_at: now });
          nbByPath.set('__root__', nbId);
        }
        notebookId = nbByPath.get('__root__');
      }

      const fileName = segs[segs.length - 1];
      const fallbackTitle = fileName.replace(/\.(md|markdown)$/i, '') || 'Untitled';
      const { meta, listTags, body } = MD.parseFrontmatter(content);
      let tags = [];
      if (listTags !== null) {
        tags = listTags;
      } else if (typeof meta.tags === 'string' && meta.tags.startsWith('[') && meta.tags.endsWith(']')) {
        tags = meta.tags.slice(1, -1).split(',').map(x => {
          const it = x.trim();
          return ((it.startsWith('"') && it.endsWith('"')) || (it.startsWith("'") && it.endsWith("'")))
            ? MD.unescapeYamlStr(it.slice(1, -1))
            : it;
        });
      }
      notes.push({
        id: `n-zip-${now}-${notes.length}`,
        notebook_id: notebookId,
        title: meta.title || fallbackTitle,
        body,
        is_todo: meta.is_todo === 'true',
        todo_completed: meta.todo_completed === 'true',
        is_pinned: meta.is_pinned === 'true',
        is_trashed: false,
        tags: MD.normalizeTags(tags),
        created_at: Number(meta.created_at) > 0 ? Number(meta.created_at) : now,
        updated_at: Number(meta.updated_at) > 0 ? Number(meta.updated_at) : now
      });
    }

    if (!notes.length) throw new Error(tr('err_zip_no_manifest'));
    return {
      version: KN.APP_VERSION || '1.0.0',
      exported_at: now,
      notebooks,
      notes
    };
  }

  const api = { crc32, deflateRaw, inflateRaw, buildWorkspaceZipUint8, parseWorkspaceZipUint8 };
  KN.zip = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
