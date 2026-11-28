export const MAX_BLOCKS = 80;
export const MAX_IMAGES = 20;
export const MAX_TABLE_ROWS = 25;
export const MAX_TABLE_COLS = 10;
export const MAX_TEXT_CHARS = 200_000;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
export const ALLOWED_IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg"]);
export const DOC_JSON_VERSION = 3;
export const CHIP_CHAR = "\uFFFC";

export const EMPTY_MARKS = Object.freeze({
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  code: false,
  link: null,
});

const MARK_KEYS = ["bold", "italic", "underline", "strike", "code", "link"];

const TEXT_BLOCK_TYPES = new Set([
  "paragraph",
  "heading",
  "bullet",
  "numbered",
  "check",
  "quote",
  "codeblock",
]);

let blockSeq = 0;
let nodeSeq = 0;

export function makeBlockId() {
  blockSeq += 1;
  return `b-${Date.now().toString(36)}-${blockSeq.toString(36)}`;
}

export function makeNodeId() {
  nodeSeq += 1;
  return `n-${Date.now().toString(36)}-${nodeSeq.toString(36)}`;
}

export function isTextBlock(block) {
  return Boolean(block && TEXT_BLOCK_TYPES.has(block.type));
}

export function isChip(node) {
  return node?.type === "chip";
}

export function makeImageChip(meta, caption = "") {
  return {
    type: "chip",
    id: makeNodeId(),
    text: CHIP_CHAR,
    image: {
      assetName: meta.assetName || "image.png",
      stagedName: meta.stagedName,
      relPath: meta.relPath,
      caption: String(caption || meta.caption || ""),
      width: meta.width || 640,
      height: meta.height || 400,
      sizeBytes: meta.sizeBytes || 0,
    },
  };
}

function cloneChip(node, freshId = false) {
  return { type: "chip", id: freshId || !node.id ? makeNodeId() : node.id, text: CHIP_CHAR, image: { ...node.image } };
}

export function normalizeMarks(marks) {
  const link = typeof marks?.link === "string" && marks.link.trim() ? marks.link.trim() : null;
  return {
    bold: Boolean(marks?.bold),
    italic: Boolean(marks?.italic),
    underline: Boolean(marks?.underline),
    strike: Boolean(marks?.strike),
    code: Boolean(marks?.code),
    link,
  };
}

export function marksEqual(a, b) {
  return (
    Boolean(a?.bold) === Boolean(b?.bold) &&
    Boolean(a?.italic) === Boolean(b?.italic) &&
    Boolean(a?.underline) === Boolean(b?.underline) &&
    Boolean(a?.strike) === Boolean(b?.strike) &&
    Boolean(a?.code) === Boolean(b?.code) &&
    (a?.link || null) === (b?.link || null)
  );
}

function stripChipChars(text) {
  return String(text ?? "").split(CHIP_CHAR).join("");
}

export function normalizeRuns(runs) {
  const out = [];
  let total = 0;
  for (const raw of runs ?? []) {
    if (!raw) continue;
    const avail = MAX_TEXT_CHARS - total;
    if (avail <= 0) break;
    if (isChip(raw)) {
      if (!raw.image?.stagedName) continue;
      out.push(raw);
      total += 1;
      continue;
    }
    if (typeof raw.text !== "string") continue;
    const clean = stripChipChars(raw.text);
    if (!clean.length) continue;
    const text = clean.length > avail ? clean.slice(0, avail) : clean;
    total += text.length;
    const m = normalizeMarks(raw);
    const prev = out[out.length - 1];
    if (prev && !isChip(prev) && marksEqual(prev, m)) {
      prev.text += text;
    } else {
      out.push({ type: "text", text, ...m });
    }
  }
  return out;
}

export function runsLength(runs) {
  let len = 0;
  for (const r of runs ?? []) len += isChip(r) ? 1 : (r?.text?.length ?? 0);
  return len;
}

export function runsPlainText(runs) {
  return (runs ?? []).map(r => (isChip(r) ? CHIP_CHAR : r?.text || "")).join("");
}

export function chipLabel(node, ordinal) {
  const cap = node?.image?.caption;
  return cap ? `[Image #${ordinal}: ${cap}]` : `[Image #${ordinal}]`;
}

export function runsClipboardText(runs, ordinals) {
  return (runs ?? []).map(r => (isChip(r) ? chipLabel(r, ordinals?.get(r.id) ?? "?") : r?.text || "")).join("");
}

export function getMarksAtOffset(runs, offset) {
  const list = runs ?? [];
  if (!list.length) return { ...EMPTY_MARKS };
  const target = offset > 0 ? offset - 1 : 0;
  let pos = 0;
  let lastText = null;
  for (const r of list) {
    const len = isChip(r) ? 1 : (r.text?.length ?? 0);
    if (target < pos + len) {
      if (!isChip(r)) return normalizeMarks(r);
      return lastText ? normalizeMarks(lastText) : { ...EMPTY_MARKS };
    }
    if (!isChip(r)) lastText = r;
    pos += len;
  }
  return lastText ? normalizeMarks(lastText) : { ...EMPTY_MARKS };
}

export function sliceRuns(runs, start, end) {
  const list = runs ?? [];
  const total = runsLength(list);
  const s = Math.max(0, Math.min(total, start));
  const e = Math.max(s, Math.min(total, end));
  if (s === e) return [];
  const out = [];
  let pos = 0;
  for (const r of list) {
    if (isChip(r)) {
      if (pos >= s && pos < e) out.push(r);
      pos += 1;
      continue;
    }
    const len = r.text?.length ?? 0;
    const rEnd = pos + len;
    if (rEnd > s && pos < e) {
      const a = Math.max(0, s - pos);
      const b = Math.min(len, e - pos);
      if (b > a) out.push({ type: "text", text: r.text.slice(a, b), ...normalizeMarks(r) });
    }
    pos = rEnd;
  }
  return normalizeRuns(out);
}

export function cloneRuns(runs, { freshChipIds = false } = {}) {
  return (runs ?? []).map(r => (isChip(r) ? cloneChip(r, freshChipIds) : { ...r }));
}

export function concatRuns(a, b) {
  return normalizeRuns([...(a ?? []), ...(b ?? [])]);
}

export function splitRunsAtOffset(runs, offset) {
  const total = runsLength(runs);
  const pos = Math.max(0, Math.min(total, offset));
  return {
    before: sliceRuns(runs, 0, pos),
    after: sliceRuns(runs, pos, total),
  };
}

export function insertNodesIntoRuns(runs, start, end, nodes) {
  const total = runsLength(runs);
  const s = Math.max(0, Math.min(total, start));
  const e = Math.max(s, Math.min(total, end));
  const middle = normalizeRuns(nodes ?? []);
  const next = normalizeRuns([...sliceRuns(runs, 0, s), ...middle, ...sliceRuns(runs, e, total)]);
  return { runs: next, caret: Math.min(runsLength(next), s + runsLength(middle)) };
}

export function insertTextIntoRuns(runs, start, end, text, marks = EMPTY_MARKS) {
  const str = stripChipChars(text);
  return insertNodesIntoRuns(runs, start, end, str ? [{ type: "text", text: str, ...normalizeMarks(marks) }] : []);
}

export function deleteRangeFromRuns(runs, start, end) {
  return insertNodesIntoRuns(runs, start, end, []);
}

export function rangeHasMark(runs, start, end, markKey) {
  const texts = sliceRuns(runs, start, end).filter(r => !isChip(r));
  if (!texts.length) return false;
  return texts.every(r => (markKey === "link" ? Boolean(r.link) : Boolean(r[markKey])));
}

export function setMarkOnRange(runs, start, end, markKey, markValue) {
  const total = runsLength(runs);
  const s = Math.max(0, Math.min(total, start));
  const e = Math.max(s, Math.min(total, end));
  if (s === e || !MARK_KEYS.includes(markKey)) return normalizeRuns(runs);
  const mid = sliceRuns(runs, s, e).map(r => (isChip(r) ? r : { ...r, [markKey]: markValue }));
  return normalizeRuns([...sliceRuns(runs, 0, s), ...mid, ...sliceRuns(runs, e, total)]);
}

export function toggleMarkOnRange(runs, start, end, markKey, markValue = true) {
  const allHave = rangeHasMark(runs, start, end, markKey);
  const nextVal = allHave ? (markKey === "link" ? null : false) : markValue;
  return setMarkOnRange(runs, start, end, markKey, nextVal);
}

export function clearFormattingOnRange(runs, start, end) {
  const total = runsLength(runs);
  const s = Math.max(0, Math.min(total, start));
  const e = Math.max(s, Math.min(total, end));
  if (s === e) return normalizeRuns(runs);
  const mid = sliceRuns(runs, s, e).map(r => (isChip(r) ? r : { type: "text", text: r.text, ...EMPTY_MARKS }));
  return normalizeRuns([...sliceRuns(runs, 0, s), ...mid, ...sliceRuns(runs, e, total)]);
}

function splitTokensKeepingWhitespace(str) {
  const out = [];
  const re = /\S+|[ \t]+|\n/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    out.push(m[0]);
  }
  return out;
}

function caretOnlyToken(offset) {
  return {
    text: "",
    marks: { ...EMPTY_MARKS },
    selected: false,
    startOffset: offset,
    endOffset: offset,
    hasCaret: true,
    caretLocalOffset: 0,
    isNewline: false,
    chip: null,
  };
}

export function segmentRunsForRender(runs, selStart = -1, selEnd = -1, caretPos = -1) {
  const list = normalizeRuns(runs);
  const total = runsLength(list);
  const hasSel = selStart >= 0 && selEnd > selStart;

  if (!list.length) {
    return [{ ...caretOnlyToken(0), hasCaret: caretPos === 0 }];
  }

  const tokens = [];
  let pos = 0;

  const pushSlice = (text, marks, sOff, eOff) => {
    if (!text.length) return;
    if (text === "\n") {
      tokens.push({
        text: "",
        marks,
        selected: hasSel && sOff >= selStart && eOff <= selEnd,
        startOffset: sOff,
        endOffset: eOff,
        hasCaret: caretPos === sOff,
        caretLocalOffset: 0,
        isNewline: true,
        chip: null,
      });
      return;
    }
    const isEndCaret = eOff === total && caretPos === total;
    const hasCaret = caretPos >= sOff && (caretPos < eOff || isEndCaret);
    const caretLocalOffset = hasCaret ? Math.max(0, Math.min(text.length, caretPos - sOff)) : -1;
    tokens.push({
      text,
      marks,
      selected: hasSel && sOff < selEnd && eOff > selStart,
      startOffset: sOff,
      endOffset: eOff,
      hasCaret,
      caretLocalOffset,
      isNewline: false,
      chip: null,
    });
  };

  for (const r of list) {
    if (isChip(r)) {
      const isEndCaret = pos + 1 === total && caretPos === total;
      tokens.push({
        text: "",
        marks: { ...EMPTY_MARKS },
        selected: hasSel && pos >= selStart && pos < selEnd,
        startOffset: pos,
        endOffset: pos + 1,
        hasCaret: caretPos === pos || isEndCaret,
        caretLocalOffset: caretPos === pos ? 0 : 1,
        isNewline: false,
        chip: r,
      });
      pos += 1;
      continue;
    }
    const marks = normalizeMarks(r);
    const pieces = splitTokensKeepingWhitespace(r.text);
    for (const piece of pieces) {
      const pieceLen = piece.length;
      const pStart = pos;
      const pEnd = pos + pieceLen;
      pos = pEnd;

      if (piece === "\n" || !hasSel || pEnd <= selStart || pStart >= selEnd) {
        pushSlice(piece, marks, pStart, pEnd);
        continue;
      }

      const cutPoints = [pStart];
      if (selStart > pStart && selStart < pEnd) cutPoints.push(selStart);
      if (selEnd > pStart && selEnd < pEnd) cutPoints.push(selEnd);
      cutPoints.push(pEnd);

      for (let i = 0; i < cutPoints.length - 1; i++) {
        const a = cutPoints[i];
        const b = cutPoints[i + 1];
        pushSlice(piece.slice(a - pStart, b - pStart), marks, a, b);
      }
    }
  }

  return tokens;
}

export function segmentRunsByLines(runs, selStart = -1, selEnd = -1, caretPos = -1) {
  const flat = segmentRunsForRender(runs, selStart, selEnd, caretPos);
  const lines = [[]];
  for (const tok of flat) {
    if (tok.isNewline) {
      if (tok.hasCaret) {
        lines[lines.length - 1].push({ ...tok, isNewline: false });
      }
      lines.push([]);
    } else {
      lines[lines.length - 1].push(tok);
    }
  }
  const total = runsLength(runs);
  if (caretPos === total && lines[lines.length - 1].length === 0) {
    lines[lines.length - 1].push(caretOnlyToken(total));
  }
  return lines;
}

export function createEmptyDoc(title = "Untitled Note") {
  return {
    title,
    blocks: [{ id: makeBlockId(), type: "paragraph", children: [] }],
  };
}

function headerCellRuns(c) {
  return [{ type: "text", text: `Col ${c + 1}`, ...EMPTY_MARKS, bold: true }];
}

export function createTableBlock(rows = 3, cols = 3) {
  const rCount = Math.max(2, Math.min(MAX_TABLE_ROWS, rows));
  const cCount = Math.max(1, Math.min(MAX_TABLE_COLS, cols));
  const grid = [];
  for (let r = 0; r < rCount; r++) {
    const row = [];
    for (let c = 0; c < cCount; c++) {
      row.push(r === 0 ? headerCellRuns(c) : []);
    }
    grid.push(row);
  }
  return { id: makeBlockId(), type: "table", rows: grid };
}

export function createHeaderCell(colIndex) {
  return headerCellRuns(colIndex);
}

export function getExtension(path) {
  if (!path || !path.includes(".")) return "";
  return path.split(".").pop().toLowerCase();
}

export function slugifyTitle(title) {
  const cleaned = String(title ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "note";
}

export function sanitizeAssetName(name, fallbackExt = "png") {
  const raw = String(name ?? "").split(/[\\/]/).pop() || "";
  const dot = raw.lastIndexOf(".");
  const rawExt = dot > 0 ? raw.slice(dot + 1).toLowerCase() : fallbackExt;
  const ext = ALLOWED_IMAGE_EXTS.has(rawExt) ? rawExt : fallbackExt;
  const baseRaw = dot > 0 ? raw.slice(0, dot) : raw;
  const base = baseRaw
    .replace(/^\d{2}-/, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "image";
  return `${base}.${ext}`;
}

export function forEachNodeList(blocks, fn) {
  for (const b of blocks ?? []) {
    if (isTextBlock(b)) fn(b.children ?? [], b);
    else if (b?.type === "table") {
      for (const row of b.rows ?? []) for (const cell of row) fn(cell ?? [], b);
    }
  }
}

export function listImageChips(blocks) {
  const chips = [];
  forEachNodeList(blocks, list => {
    for (const n of list) if (isChip(n)) chips.push(n);
  });
  return chips;
}

export function computeChipOrdinals(blocks) {
  const map = new Map();
  listImageChips(blocks).forEach((chip, i) => map.set(chip.id, i + 1));
  return map;
}

export function computeOrderedAssets(blocks) {
  const map = new Map();
  listImageChips(blocks).forEach((chip, i) => {
    const prefix = String(i + 1).padStart(2, "0");
    const clean = sanitizeAssetName(chip.image.assetName || chip.image.stagedName || "image.png");
    map.set(chip.id, `${prefix}-${clean}`);
  });
  return map;
}

function escapeMdAlt(text) {
  return String(text ?? "").replace(/[\r\n]+/g, " ").replace(/([\[\]])/g, "\\$1").trim();
}

export function serializeRunsToMarkdown(runs, { assetMap = null, imagePathPrefix = "assets/" } = {}) {
  const list = normalizeRuns(runs);
  let out = "";
  for (const r of list) {
    if (isChip(r)) {
      const exportName = assetMap?.get(r.id);
      if (!exportName) continue;
      const alt = escapeMdAlt(r.image.caption || r.image.assetName || "image");
      out += `![${alt}](${imagePathPrefix}${exportName})`;
      continue;
    }
    let chunk = r.text;
    if (r.code) {
      chunk = `\`${chunk.replace(/`/g, "\\`")}\``;
    } else {
      if (r.link) chunk = `[${chunk}](${r.link})`;
      if (r.underline) chunk = `<u>${chunk}</u>`;
      if (r.strike) chunk = `~~${chunk}~~`;
      if (r.italic) chunk = `*${chunk}*`;
      if (r.bold) chunk = `**${chunk}**`;
    }
    out += chunk;
  }
  return out;
}

function resolveImageRef(rawRef, assetLookup) {
  const ref = String(rawRef ?? "").trim().replace(/^\.\//, "");
  return assetLookup?.get(ref) ?? assetLookup?.get(ref.split("/").pop()) ?? null;
}

export function parseInlineMarkdownToRuns(mdLine, assetLookup = null, budget = { images: 0 }) {
  const src = String(mdLine ?? "");
  if (!src) return [];
  const runs = [];
  let i = 0;

  const pushPlain = (text, marks = EMPTY_MARKS) => {
    if (text) runs.push({ type: "text", text, ...marks });
  };
  const nested = text => parseInlineMarkdownToRuns(text, assetLookup, budget);

  while (i < src.length) {
    if (src.startsWith("![", i)) {
      const m = /^!\[((?:\\.|[^\]])*)\]\(([^)]+)\)/.exec(src.slice(i));
      if (m) {
        const meta = budget.images < MAX_IMAGES ? resolveImageRef(m[2], assetLookup) : null;
        if (meta) {
          budget.images += 1;
          runs.push(makeImageChip(meta, m[1].replace(/\\([\[\]])/g, "$1").trim()));
        }
        i += m[0].length;
        continue;
      }
    }
    if (src.startsWith("**", i)) {
      const close = src.indexOf("**", i + 2);
      if (close > i + 2) {
        for (const r of nested(src.slice(i + 2, close))) runs.push(isChip(r) ? r : { ...r, bold: true });
        i = close + 2;
        continue;
      }
    }
    if (src.startsWith("~~", i)) {
      const close = src.indexOf("~~", i + 2);
      if (close > i + 2) {
        for (const r of nested(src.slice(i + 2, close))) runs.push(isChip(r) ? r : { ...r, strike: true });
        i = close + 2;
        continue;
      }
    }
    if (src.startsWith("<u>", i)) {
      const close = src.indexOf("</u>", i + 3);
      if (close > i + 3) {
        for (const r of nested(src.slice(i + 3, close))) runs.push(isChip(r) ? r : { ...r, underline: true });
        i = close + 4;
        continue;
      }
    }
    if (src[i] === "`") {
      const close = src.indexOf("`", i + 1);
      if (close > i + 1) {
        pushPlain(src.slice(i + 1, close), { ...EMPTY_MARKS, code: true });
        i = close + 1;
        continue;
      }
    }
    if (src[i] === "*" && src[i + 1] !== "*") {
      const close = src.indexOf("*", i + 1);
      if (close > i + 1) {
        for (const r of nested(src.slice(i + 1, close))) runs.push(isChip(r) ? r : { ...r, italic: true });
        i = close + 1;
        continue;
      }
    }
    if (src[i] === "[") {
      const m = /^\[([^\]]+)\]\(([^)]+)\)/.exec(src.slice(i));
      if (m) {
        pushPlain(m[1], { ...EMPTY_MARKS, link: m[2].trim() });
        i += m[0].length;
        continue;
      }
    }
    let next = src.length;
    for (const tok of ["![", "**", "~~", "<u>", "`", "*", "["]) {
      const idx = src.indexOf(tok, i + 1);
      if (idx !== -1 && idx < next) next = idx;
    }
    pushPlain(src.slice(i, next), EMPTY_MARKS);
    i = next;
  }

  return normalizeRuns(runs);
}

function escapeTableCell(md) {
  return md.replace(/\|/g, "\\|").replace(/\n/g, " ").trim() || " ";
}

export function serializeToMarkdown(doc, { imagePathPrefix = "assets/", includeTitle = false } = {}) {
  const blocks = doc?.blocks ?? [];
  const assetMap = computeOrderedAssets(blocks);
  const inline = runs => serializeRunsToMarkdown(runs, { assetMap, imagePathPrefix });
  const parts = [];
  const title = String(doc?.title ?? "").trim() || "Untitled Note";
  let listNum = 0;

  for (const b of blocks) {
    if (!b) continue;
    if (b.type !== "numbered") listNum = 0;
    const pad = "  ".repeat(Math.max(0, Math.min(4, Number(b.indent) || 0)));

    if (b.type === "paragraph") {
      const md = inline(b.children).trim();
      if (md) parts.push(md);
    } else if (b.type === "heading") {
      const lvl = Math.max(1, Math.min(6, Number(b.level) || 1));
      const md = inline(b.children).trim();
      if (md) parts.push(`${"#".repeat(lvl)} ${md}`);
    } else if (b.type === "bullet") {
      parts.push(`${pad}- ${inline(b.children)}`);
    } else if (b.type === "numbered") {
      listNum += 1;
      parts.push(`${pad}${listNum}. ${inline(b.children)}`);
    } else if (b.type === "check") {
      parts.push(`${pad}- [${b.checked ? "x" : " "}] ${inline(b.children)}`);
    } else if (b.type === "quote") {
      parts.push(inline(b.children).split("\n").map(l => `> ${l}`).join("\n"));
    } else if (b.type === "codeblock") {
      parts.push(`\`\`\`\n${runsPlainText(b.children).split(CHIP_CHAR).join("")}\n\`\`\``);
    } else if (b.type === "divider") {
      parts.push("---");
    } else if (b.type === "table") {
      const rows = b.rows ?? [];
      if (!rows.length) continue;
      const cols = Math.max(1, ...rows.map(r => r.length));
      const formatRow = row => `| ${Array.from({ length: cols }, (_, c) => escapeTableCell(inline(row[c] ?? []))).join(" | ")} |`;
      parts.push([
        formatRow(rows[0]),
        `| ${Array.from({ length: cols }, () => "---").join(" | ")} |`,
        ...rows.slice(1).map(formatRow),
      ].join("\n"));
    }
  }

  let body = parts.join("\n\n");
  if (includeTitle && title && !/^#\s+/.test(body)) {
    body = body ? `# ${title}\n\n${body}` : `# ${title}`;
  }
  return body ? `${body}\n` : "";
}

function serializeNodes(list, assetMap) {
  return normalizeRuns(list).map(n => {
    if (!isChip(n)) return n;
    const exportName = assetMap.get(n.id) || sanitizeAssetName(n.image.assetName || "image.png");
    return {
      type: "chip",
      id: n.id,
      archivePath: `assets/${exportName}`,
      assetName: n.image.assetName || exportName,
      caption: n.image.caption || "",
      width: n.image.width || 640,
      height: n.image.height || 400,
      sizeBytes: n.image.sizeBytes || 0,
    };
  });
}

export function serializeDocJson(doc) {
  const assetMap = computeOrderedAssets(doc?.blocks ?? []);
  const blocks = (doc?.blocks ?? []).map(b => {
    if (b.type === "table") {
      return { id: b.id, type: "table", rows: (b.rows ?? []).map(row => row.map(cell => serializeNodes(cell, assetMap))) };
    }
    if (b.type === "divider") return { id: b.id, type: "divider" };
    return {
      id: b.id,
      type: b.type,
      ...(b.level ? { level: b.level } : {}),
      ...(b.indent ? { indent: b.indent } : {}),
      ...(b.type === "check" ? { checked: Boolean(b.checked) } : {}),
      children: serializeNodes(b.children, assetMap),
    };
  });
  return JSON.stringify({ version: DOC_JSON_VERSION, title: doc?.title || "Untitled Note", blocks }, null, 2);
}

function hydrateNodes(rawList, assetLookup, budget) {
  const out = [];
  for (const raw of Array.isArray(rawList) ? rawList : []) {
    if (!raw) continue;
    if (raw.type !== "chip") {
      out.push(raw);
      continue;
    }
    if (budget.images >= MAX_IMAGES) continue;
    const meta = assetLookup?.get(raw.archivePath) ?? assetLookup?.get(raw.assetName);
    if (!meta) continue;
    budget.images += 1;
    const chip = makeImageChip({ ...meta, width: meta.width || raw.width, height: meta.height || raw.height, sizeBytes: meta.sizeBytes || raw.sizeBytes }, raw.caption);
    if (raw.id) chip.id = String(raw.id);
    chip.image.assetName = raw.assetName || meta.assetName;
    out.push(chip);
  }
  return normalizeRuns(out);
}

export function hydrateDocJson(parsed, assetLookup) {
  const rawBlocks = Array.isArray(parsed?.blocks) ? parsed.blocks : [];
  const blocks = [];
  const budget = { images: 0 };

  for (const raw of rawBlocks) {
    if (!raw || blocks.length >= MAX_BLOCKS) break;
    if (raw.type === "image") {
      const chips = hydrateNodes([{ ...raw, type: "chip" }], assetLookup, budget);
      if (chips.length) blocks.push({ id: raw.id || makeBlockId(), type: "paragraph", children: chips });
      continue;
    }
    if (raw.type === "table" && Array.isArray(raw.rows)) {
      const rows = raw.rows.slice(0, MAX_TABLE_ROWS).map(row =>
        (Array.isArray(row) ? row : []).slice(0, MAX_TABLE_COLS).map(cell => hydrateNodes(cell, assetLookup, budget)),
      );
      if (rows.length) blocks.push({ id: raw.id || makeBlockId(), type: "table", rows });
      continue;
    }
    if (raw.type === "divider") {
      blocks.push({ id: raw.id || makeBlockId(), type: "divider" });
      continue;
    }
    if (isTextBlock(raw)) {
      blocks.push({
        id: raw.id || makeBlockId(),
        type: raw.type,
        ...(raw.level ? { level: Math.max(1, Math.min(6, Number(raw.level))) } : {}),
        ...(raw.indent ? { indent: Math.max(0, Math.min(4, Number(raw.indent))) } : {}),
        ...(raw.type === "check" ? { checked: Boolean(raw.checked) } : {}),
        children: hydrateNodes(raw.children ?? raw.runs, assetLookup, budget),
      });
    }
  }

  if (!blocks.length) blocks.push({ id: makeBlockId(), type: "paragraph", children: [] });
  return {
    title: String(parsed?.title || "").trim() || "Untitled Note",
    blocks,
  };
}

export function serializeSnapshot(doc) {
  const norm = (doc?.blocks ?? []).map(b => {
    if (b.type === "table") return { t: "tb", r: b.rows };
    if (b.type === "divider") return { t: "d" };
    return { t: b.type, l: b.level || 0, in: b.indent || 0, ch: Boolean(b.checked), r: b.children };
  });
  return JSON.stringify({ title: doc?.title || "", blocks: norm });
}

export function parseMarkdownToBlocks(markdown, assetLookup) {
  const lines = String(markdown ?? "").replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  const budget = { images: 0 };
  const inline = text => parseInlineMarkdownToRuns(text, assetLookup, budget);
  let i = 0;

  while (i < lines.length && blocks.length < MAX_BLOCKS) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) { i += 1; continue; }

    if (trimmed.startsWith("```")) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ id: makeBlockId(), type: "codeblock", children: normalizeRuns([{ text: codeLines.join("\n") }]) });
      continue;
    }

    if (/^---+$/.test(trimmed)) {
      blocks.push({ id: makeBlockId(), type: "divider" });
      i += 1;
      continue;
    }

    if (trimmed.startsWith("|") && i + 1 < lines.length && /^\|\s*[-:|\s]+\|$/.test(lines[i + 1].trim())) {
      const rows = [];
      const parsePipeRow = rowStr =>
        rowStr.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").slice(0, MAX_TABLE_COLS).map(c => inline(c.trim()));
      rows.push(parsePipeRow(line));
      i += 2;
      while (i < lines.length && lines[i].trim().startsWith("|") && rows.length < MAX_TABLE_ROWS) {
        rows.push(parsePipeRow(lines[i]));
        i += 1;
      }
      blocks.push({ id: makeBlockId(), type: "table", rows });
      continue;
    }

    const hMatch = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (hMatch) {
      blocks.push({ id: makeBlockId(), type: "heading", level: hMatch[1].length, children: inline(hMatch[2]) });
      i += 1;
      continue;
    }

    const chkMatch = /^(\s*)[-*]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (chkMatch) {
      blocks.push({
        id: makeBlockId(),
        type: "check",
        indent: Math.min(4, Math.floor(chkMatch[1].length / 2)),
        checked: chkMatch[2].toLowerCase() === "x",
        children: inline(chkMatch[3]),
      });
      i += 1;
      continue;
    }

    const ulMatch = /^(\s*)[-*]\s+(.*)$/.exec(line);
    if (ulMatch) {
      blocks.push({ id: makeBlockId(), type: "bullet", indent: Math.min(4, Math.floor(ulMatch[1].length / 2)), children: inline(ulMatch[2]) });
      i += 1;
      continue;
    }

    const olMatch = /^(\s*)\d+\.\s+(.*)$/.exec(line);
    if (olMatch) {
      blocks.push({ id: makeBlockId(), type: "numbered", indent: Math.min(4, Math.floor(olMatch[1].length / 2)), children: inline(olMatch[2]) });
      i += 1;
      continue;
    }

    const qMatch = /^>\s?(.*)$/.exec(trimmed);
    if (qMatch) {
      blocks.push({ id: makeBlockId(), type: "quote", children: inline(qMatch[1]) });
      i += 1;
      continue;
    }

    const paraLines = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|[-*]\s|\d+\.\s|>\s|---+$|```|\|)/.test(lines[i].trim())) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ id: makeBlockId(), type: "paragraph", children: inline(paraLines.join(" ")) });
  }

  if (!blocks.length) {
    blocks.push({ id: makeBlockId(), type: "paragraph", children: [] });
  }
  return blocks;
}

export function fitImageDimensions(width, height, maxW = 560, maxH = 340) {
  const w = Number(width) > 0 ? Number(width) : maxW;
  const h = Number(height) > 0 ? Number(height) : maxH;
  const scale = Math.min(1, maxW / w, maxH / h);
  return { w: Math.max(48, Math.round(w * scale)), h: Math.max(48, Math.round(h * scale)) };
}

function readU16BE(b, off) { return (b[off] << 8) | b[off + 1]; }
function readU16LE(b, off) { return b[off] | (b[off + 1] << 8); }
function readU32BE(b, off) { return ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0; }
function readU32LE(b, off) { return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0; }

export function readImageDimensionsFromBytes(bytes, ext) {
  const fallback = { width: 640, height: 400 };
  if (!bytes || bytes.length < 16) return fallback;
  const lower = String(ext ?? "").toLowerCase();

  if (lower === "png" && bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
    const w = readU32BE(bytes, 16);
    const h = readU32BE(bytes, 20);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  if (lower === "gif" && bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49) {
    const w = readU16LE(bytes, 6);
    const h = readU16LE(bytes, 8);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  if (lower === "bmp" && bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const w = readU32LE(bytes, 18);
    const h = Math.abs(readU32LE(bytes, 22) | 0);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  if (lower === "webp" && bytes.length >= 30 && bytes[0] === 0x52 && bytes[8] === 0x57) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === "VP8X" && bytes.length >= 30) {
      const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      if (w > 0 && h > 0) return { width: w, height: h };
    }
    if (chunk === "VP8 " && bytes.length >= 30) {
      const w = readU16LE(bytes, 26) & 0x3fff;
      const h = readU16LE(bytes, 28) & 0x3fff;
      if (w > 0 && h > 0) return { width: w, height: h };
    }
    if (chunk === "VP8L" && bytes.length >= 25) {
      const bits = readU32LE(bytes, 21);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >> 14) & 0x3fff) + 1;
      if (w > 0 && h > 0) return { width: w, height: h };
    }
  }
  if ((lower === "jpg" || lower === "jpeg") && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i += 1; continue; }
      const marker = bytes[i + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const h = readU16BE(bytes, i + 5);
        const w = readU16BE(bytes, i + 7);
        if (w > 0 && h > 0) return { width: w, height: h };
        break;
      }
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x00) { i += 2; continue; }
      const segLen = readU16BE(bytes, i + 2);
      if (segLen < 2) break;
      i += 2 + segLen;
    }
  }
  if (lower === "svg") {
    let txt = "";
    const limit = Math.min(bytes.length, 4096);
    for (let i = 0; i < limit; i++) txt += String.fromCharCode(bytes[i]);
    const vb = /\bviewBox\s*=\s*["']\s*[\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i.exec(txt);
    if (vb) {
      const w = parseFloat(vb[1]);
      const h = parseFloat(vb[2]);
      if (w > 0 && h > 0) return { width: Math.round(w), height: Math.round(h) };
    }
    const wm = /\bwidth\s*=\s*["']\s*([\d.]+)/i.exec(txt);
    const hm = /\bheight\s*=\s*["']\s*([\d.]+)/i.exec(txt);
    if (wm && hm) {
      const w = parseFloat(wm[1]);
      const h = parseFloat(hm[1]);
      if (w > 0 && h > 0) return { width: Math.round(w), height: Math.round(h) };
    }
  }
  return fallback;
}
