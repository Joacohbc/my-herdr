import { View, div, image } from "gpui-kit";
import { v_flex, h_flex, HoverCard, Input, InputState } from "gpui-base";
import {
  props,
  appHome,
  pickFiles,
  pickFolder,
  theme,
  settings,
  shared,
  setShared,
  panes,
  spaces,
  focused,
  window,
  nextCommand,
  checking,
  run,
  notify,
} from "herdr";
import {
  CHIP_CHAR,
  EMPTY_MARKS,
  MAX_BLOCKS,
  MAX_IMAGES,
  MAX_TABLE_COLS,
  MAX_TABLE_ROWS,
  chipLabel,
  clearFormattingOnRange,
  cloneRuns,
  computeChipOrdinals,
  concatRuns,
  createEmptyDoc,
  createHeaderCell,
  createTableBlock,
  deleteRangeFromRuns,
  fitImageDimensions,
  getMarksAtOffset,
  insertNodesIntoRuns,
  insertTextIntoRuns,
  isChip,
  isTextBlock,
  listImageChips,
  makeBlockId,
  makeImageChip,
  normalizeRuns,
  rangeHasMark,
  runsClipboardText,
  runsLength,
  runsPlainText,
  segmentRunsByLines,
  serializeSnapshot,
  setMarkOnRange,
  sliceRuns,
  slugifyTitle,
  splitRunsAtOffset,
} from "./doc.js";
import {
  AUTO_PAIRS,
  MULTI_CLICK_MS,
  detectInlineAutoformat,
  isEmptyAutoPair,
  isOvertypeCloser,
  lineBounds,
  lineColumnAt,
  offsetAtLineColumn,
  shouldAutoClose,
  splitLines,
  wordLeft,
  wordRangeAt,
  wordRight,
} from "./editing.js";
import {
  TYPING_DEBOUNCE_MS,
  commitHistoryCheckpoint,
  exportHistoryBundle,
  initHistoryRepo,
  jumpHistoryCommit,
  redoHistory,
  restoreHistoryFromBundle,
  undoHistory,
} from "./history.js";
import {
  cleanupStageDir,
  ensureStageDir,
  exportPromptMarkdown,
  loadHnoteArchive,
  pasteClipboardImage,
  pickImageFiles,
  pickSaveFolder,
  pruneStagedAssets,
  saveHnoteArchive,
  savedDirPath,
  stageDirPath,
  stageLocalImage,
} from "./storage.js";
import { UndoStack } from "./transactions.js";

const IDLE_CHECK_MS = 15_000;
const HIBERNATE_IDLE_MS = 45_000;

const HEADING_SCALES = { 1: 1.65, 2: 1.38, 3: 1.18, 4: 1.08, 5: 1.0, 6: 0.92 };
const LIST_TYPES = new Set(["bullet", "numbered", "check"]);
const CODE_INDENT = "  ";

function formatBytes(bytes) {
  if (!bytes) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatCommitTime(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
}

function makePos(blockId, offset = 0, row = 0, col = 0) {
  return { blockId, row, col, offset };
}

function samePos(a, b) {
  return a.blockId === b.blockId && a.row === b.row && a.col === b.col && a.offset === b.offset;
}

function sameContainer(a, b) {
  return a.blockId === b.blockId && a.row === b.row && a.col === b.col;
}

function isListBlock(block) {
  return LIST_TYPES.has(block?.type);
}

function blockStyleFields(block) {
  return {
    type: block.type,
    ...(block.level ? { level: block.level } : {}),
    ...(block.indent ? { indent: block.indent } : {}),
    ...(block.type === "check" ? { checked: false } : {}),
  };
}

function cloneBlockFresh(block) {
  if (block.type === "table") {
    return { id: makeBlockId(), type: "table", rows: block.rows.map(row => row.map(cell => cloneRuns(cell, { freshChipIds: true }))) };
  }
  if (block.type === "divider") return { id: makeBlockId(), type: "divider" };
  return { id: makeBlockId(), ...blockStyleFields(block), children: cloneRuns(block.children, { freshChipIds: true }) };
}

function countPieceChips(pieces) {
  let n = 0;
  for (const p of pieces) {
    if (p.type === "table") p.rows.forEach(row => row.forEach(cell => { n += cell.filter(isChip).length; }));
    else n += (p.children ?? []).filter(isChip).length;
  }
  return n;
}

function stripPieceChips(pieces) {
  return pieces.map(p => (p.type === "table"
    ? { ...p, rows: p.rows.map(row => row.map(cell => cell.filter(n => !isChip(n)))) }
    : { ...p, children: (p.children ?? []).filter(n => !isChip(n)) }));
}

export default class RichNotes extends View {
  init(initialProps, cx) {
    const p = (initialProps && Object.keys(initialProps).length ? initialProps : null) ?? props();
    this.token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    this.handle = cx.focus_handle();

    const empty = createEmptyDoc("Untitled");
    this.title = empty.title;
    this.blocks = empty.blocks;
    this.savedSnapshot = serializeSnapshot({ title: this.title, blocks: this.blocks });

    this.sel = { anchor: makePos(this.blocks[0].id), focus: makePos(this.blocks[0].id) };
    this.goalCol = null;
    this.clickState = null;
    this.drag = null;
    this.richClip = null;
    this.activeMarks = { ...EMPTY_MARKS };
    this.inputFocused = false;

    this.undoStack = new UndoStack();
    this.undoStack.onEvict = () => this.scheduleAssetPrune();
    this.memHistoryUsed = false;

    this.filePath = null;
    this.relFile = null;
    this.root = p?.root ?? null;
    this.on = p?.on ?? null;
    this.solo = Boolean(p?.solo);
    this.tabId = p?.tab ?? null;
    this.paneId = null;

    this.fontDelta = 0;
    this.errorMsg = null;
    this.busy = false;
    this.hibernated = false;
    this.hiddenSince = 0;

    this.showSaveBar = false;
    this.showHistoryMenu = false;
    this.showLinkBar = false;

    this.historyStatus = { canUndo: false, canRedo: false, currentHash: null, totalCommits: 0, commits: [] };
    this.historyQueue = Promise.resolve();
    this.hasPendingTyping = false;
    this.typingTimerSeq = 0;

    this.editingCaptionId = null;
    this.captionInput = this.createTrackedInput({ placeholder: "Image name / caption…" });
    this.captionInput.on("submit", (_e, cx) => this.commitCaptionEdit(cx));
    this.captionInput.on("blur", (_e, cx) => this.commitCaptionEdit(cx));

    this.savePathInput = this.createTrackedInput({ placeholder: `${savedDirPath()}/my-note.hnote` });
    this.savePathInput.on("submit", (_e, cx) => this.confirmSavePath(cx));

    this.linkInput = this.createTrackedInput({ placeholder: "https://example.com" });
    this.linkInput.on("submit", (_e, cx) => this.applyLinkUrl(cx));

    this.lastOpenSeq = shared("rich-notes.open")?.seq ?? 0;
    this.lastCmdSeq = shared("rich-notes.cmd")?.seq ?? 0;
    this.lastGcSeq = shared("herdr.gc")?.seq ?? 0;

    if (checking()) return;

    cx.spawn(async cx => {
      await ensureStageDir(this.token).catch(() => null);
      if (p?.file) {
        const fullPath = p.root && !p.file.startsWith("/") ? `${p.root.replace(/\/+$/, "")}/${p.file}` : p.file;
        await this.openArchivePath(fullPath, p.on ?? null, p.file, p.root ?? null, cx);
      } else {
        this.enqueueHistory(async () => {
          this.historyStatus = await initHistoryRepo(this.token, { title: this.title, blocks: this.blocks });
        }, cx);
        this.handle.focus();
      }
      this.publishMeta();
      cx.notify();
    });

    cx.timer.every(IDLE_CHECK_MS, cx => this.checkHibernation(cx));
    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") {
          this.handle.focus();
          this.inputFocused = false;
        }
      }
    });
  }

  createTrackedInput(opts) {
    const input = InputState.new(opts);
    input.on("focus", () => { this.inputFocused = true; });
    input.on("blur", () => { this.inputFocused = false; });
    return input;
  }

  close() {
    this.hasPendingTyping = false;
    this.typingTimerSeq += 1;
    this.captionInput?.release();
    this.captionInput = null;
    this.savePathInput?.release();
    this.savePathInput = null;
    this.linkInput?.release();
    this.linkInput = null;
    this.undoStack?.clear();
    this.richClip = null;
    cleanupStageDir(this.token);
    if (this.paneId) {
      const all = { ...(shared("rich-notes.meta") ?? {}) };
      delete all[this.paneId];
      setShared("rich-notes.meta", all);
    }
  }

  fileName() {
    return this.filePath ? (this.filePath.split(/[\\/]/).pop() || "note.hnote") : "Untitled.hnote";
  }

  enqueueHistory(task, cx) {
    const queued = this.historyQueue
      .then(task)
      .catch(err => {
        this.errorMsg = String(err?.message || err);
      });
    this.historyQueue = queued;
    cx?.spawn(async cx => {
      await queued;
      cx.notify();
    });
    return queued;
  }

  currentDoc() {
    return { title: this.fileName().replace(/\.hnote$/i, "") || "note", blocks: this.blocks };
  }

  scheduleTypingCheckpoint(cx) {
    this.hasPendingTyping = true;
    const seq = ++this.typingTimerSeq;
    cx.timer.after(TYPING_DEBOUNCE_MS, cx => {
      if (this.typingTimerSeq !== seq || !this.hasPendingTyping) return;
      this.hasPendingTyping = false;
      const snapshot = this.currentDoc();
      this.enqueueHistory(async () => {
        const res = await commitHistoryCheckpoint(this.token, snapshot, "Edit text");
        this.historyStatus = res.status;
      }, cx);
    });
  }

  commitCheckpointNow(message, cx) {
    this.hasPendingTyping = false;
    this.typingTimerSeq += 1;
    const snapshot = this.currentDoc();
    this.enqueueHistory(async () => {
      const res = await commitHistoryCheckpoint(this.token, snapshot, message);
      this.historyStatus = res.status;
    }, cx);
  }

  resolvePaneId() {
    const allNotes = panes().filter(p => p.mod === "rich-notes");
    if (this.paneId && allNotes.some(p => p.pane === this.paneId)) return this.paneId;

    const scoped = this.tabId ? allNotes.filter(p => p.tab === this.tabId) : allNotes;
    const focusedMatch = scoped.find(p => p.focused) ?? allNotes.find(p => p.focused);
    if (focusedMatch) {
      this.paneId = focusedMatch.pane;
      this.tabId = focusedMatch.tab;
      return this.paneId;
    }

    const activeTab = focused()?.tab;
    const inActiveTab = activeTab ? allNotes.filter(p => p.tab === activeTab) : [];
    if (inActiveTab.length === 1) {
      this.paneId = inActiveTab[0].pane;
      this.tabId = inActiveTab[0].tab;
      return this.paneId;
    }
    if (scoped.length === 1) {
      this.paneId = scoped[0].pane;
      this.tabId = scoped[0].tab;
      return this.paneId;
    }
    return this.paneId;
  }

  isPaneVisible() {
    if (window()?.visible === false) return false;
    const paneId = this.resolvePaneId();
    if (!paneId) return true;
    const activeSpace = spaces().find(s => s.active);
    const activeTabId = activeSpace?.tabs?.find(t => t.active)?.id;
    if (!activeTabId) return false;
    const allPanes = panes();
    const me = allPanes.find(p => p.pane === paneId);
    if (!me || me.tab !== activeTabId) return false;
    const otherZoomed = allPanes.some(p => p.tab === activeTabId && p.zoomed && p.pane !== paneId);
    return !otherZoomed;
  }

  isDirty() {
    return serializeSnapshot(this.currentDoc()) !== this.savedSnapshot;
  }

  publishMeta() {
    const paneId = this.resolvePaneId();
    if (!paneId) return;
    const baseSize = settings().font_size ?? 14;
    const fontSize = Math.max(9, Math.min(28, baseSize + this.fontDelta));
    const zoomPct = Math.round((fontSize / baseSize) * 100);
    const next = {
      file: this.filePath,
      relFile: this.relFile,
      root: this.root,
      on: this.on,
      title: this.fileName(),
      dirty: this.isDirty(),
      zoomPct,
    };
    const all = shared("rich-notes.meta") ?? {};
    const prev = all[paneId];
    if (
      prev &&
      prev.file === next.file &&
      prev.relFile === next.relFile &&
      prev.title === next.title &&
      Boolean(prev.dirty) === next.dirty &&
      prev.zoomPct === next.zoomPct
    ) {
      return;
    }
    setShared("rich-notes.meta", { ...all, [paneId]: next });
  }

  checkHibernation(cx, fromRender = false) {
    const gcSeq = shared("herdr.gc")?.seq ?? 0;
    const forceGc = gcSeq !== this.lastGcSeq;
    this.lastGcSeq = gcSeq;

    if (forceGc) this.scheduleAssetPrune();

    if (this.isPaneVisible()) {
      this.hiddenSince = 0;
      if (this.hibernated && this.filePath && !this.busy) {
        this.hibernated = false;
        cx.spawn(async cx => {
          await this.openArchivePath(this.filePath, this.on, this.relFile, this.root, cx);
        });
      }
      return;
    }

    const now = Date.now();
    if (!this.hiddenSince) this.hiddenSince = now;
    if ((forceGc || now - this.hiddenSince >= HIBERNATE_IDLE_MS) && !this.hibernated && this.filePath && !this.isDirty()) {
      this.hibernated = true;
      this.blocks = [];
      this.undoStack.clear();
      this.richClip = null;
      cleanupStageDir(this.token);
      if (!fromRender) cx?.notify();
    }
  }

  checkSharedOpen(cx, fromRender = false) {
    const req = shared("rich-notes.open");
    if (!req || !req.seq || req.seq === this.lastOpenSeq) return;
    const paneId = this.resolvePaneId();
    const targeted = Boolean(req.pane && paneId && req.pane === paneId);
    if (this.solo && !targeted) return;
    if (this.tabId && req.tab && req.tab !== this.tabId) return;
    if (req.pane && paneId && req.pane !== paneId) return;
    this.lastOpenSeq = req.seq;

    const fullPath = req.root && req.file && !req.file.startsWith("/") ? `${req.root.replace(/\/+$/, "")}/${req.file}` : req.file;
    if (!fullPath) return;
    cx.spawn(async cx => {
      await this.openArchivePath(fullPath, req.on ?? null, req.file, req.root ?? null, cx);
    });
    if (!fromRender) cx.notify();
  }

  checkSharedCmd(cx, fromRender = false) {
    const cmd = shared("rich-notes.cmd");
    if (!cmd || !cmd.seq || cmd.seq === this.lastCmdSeq) return;
    const paneId = this.resolvePaneId();
    if (cmd.pane && paneId && cmd.pane !== paneId) return;
    this.lastCmdSeq = cmd.seq;

    if (cmd.action === "zoom_in") {
      this.fontDelta = Math.min(12, this.fontDelta + 1);
    } else if (cmd.action === "zoom_out") {
      this.fontDelta = Math.max(-5, this.fontDelta - 1);
    } else if (cmd.action === "zoom_reset") {
      this.fontDelta = 0;
    }
    this.publishMeta();
    if (!fromRender) cx.notify();
  }

  // ── Document addressing ────────────────────────────────────────────────

  blockIndex(blockId) {
    return this.blocks.findIndex(b => b.id === blockId);
  }

  blockById(blockId) {
    return this.blocks.find(b => b.id === blockId) ?? null;
  }

  isEditableBlock(block) {
    return isTextBlock(block) || block?.type === "table";
  }

  nodesAt(pos) {
    const block = this.blockById(pos.blockId);
    if (!block) return [];
    if (block.type === "table") return block.rows?.[pos.row]?.[pos.col] ?? [];
    return block.children ?? [];
  }

  plainAt(pos) {
    return runsPlainText(this.nodesAt(pos));
  }

  clampPos(pos) {
    let block = pos ? this.blockById(pos.blockId) : null;
    if (!this.isEditableBlock(block)) {
      block = this.blocks.find(b => this.isEditableBlock(b));
      if (!block) return null;
      pos = makePos(block.id);
    }
    if (block.type === "table") {
      const row = Math.max(0, Math.min(block.rows.length - 1, pos.row || 0));
      const col = Math.max(0, Math.min((block.rows[row]?.length ?? 1) - 1, pos.col || 0));
      const len = runsLength(block.rows[row][col]);
      return { blockId: block.id, row, col, offset: Math.max(0, Math.min(len, pos.offset || 0)) };
    }
    const len = runsLength(block.children);
    return { blockId: block.id, row: 0, col: 0, offset: Math.max(0, Math.min(len, pos.offset || 0)) };
  }

  clampSelection() {
    const focus = this.clampPos(this.sel?.focus);
    if (!focus) return;
    const anchorRaw = this.clampPos(this.sel?.anchor);
    const anchor = anchorRaw && this.isSelectableRange(anchorRaw, focus) ? anchorRaw : focus;
    this.sel = { anchor, focus };
  }

  isSelectableRange(a, b) {
    if (sameContainer(a, b)) return true;
    return isTextBlock(this.blockById(a.blockId)) && isTextBlock(this.blockById(b.blockId));
  }

  comparePos(a, b) {
    const ia = this.blockIndex(a.blockId);
    const ib = this.blockIndex(b.blockId);
    if (ia !== ib) return ia - ib;
    if (a.row !== b.row) return a.row - b.row;
    if (a.col !== b.col) return a.col - b.col;
    return a.offset - b.offset;
  }

  isCollapsed() {
    return samePos(this.sel.anchor, this.sel.focus);
  }

  orderedSel() {
    const { anchor, focus } = this.sel;
    return this.comparePos(anchor, focus) <= 0 ? [anchor, focus] : [focus, anchor];
  }

  collapseTo(pos) {
    this.sel = { anchor: { ...pos }, focus: { ...pos } };
  }

  firstTextPos() {
    const b = this.blocks.find(isTextBlock);
    return b ? makePos(b.id, 0) : this.clampPos(null);
  }

  lastTextPos() {
    const b = [...this.blocks].reverse().find(isTextBlock);
    return b ? makePos(b.id, runsLength(b.children)) : this.clampPos(null);
  }

  textBoundaryToward(pos, dir) {
    let i = this.blockIndex(pos.blockId) + dir;
    for (; i >= 0 && i < this.blocks.length; i += dir) {
      const b = this.blocks[i];
      if (isTextBlock(b)) return makePos(b.id, dir > 0 ? 0 : runsLength(b.children));
    }
    return null;
  }

  setFocus(target, extend) {
    if (!extend) {
      this.collapseTo(target);
      return;
    }
    const anchor = this.sel.anchor;
    let focus = target;
    if (!this.isSelectableRange(anchor, focus)) {
      const before = this.comparePos(focus, anchor) < 0;
      if (this.blockById(anchor.blockId)?.type === "table") {
        focus = { ...anchor, offset: before ? 0 : runsLength(this.nodesAt(anchor)) };
      } else {
        focus = this.textBoundaryToward(focus, before ? 1 : -1) ?? { ...anchor };
      }
    }
    this.sel = { anchor: { ...anchor }, focus: { ...focus } };
  }

  containerRange(block, row = 0, col = 0) {
    if (this.isCollapsed()) return null;
    const [s, e] = this.orderedSel();
    const probe = { blockId: block.id, row, col };
    if (sameContainer(s, e)) {
      return sameContainer(s, probe) ? [s.offset, e.offset] : null;
    }
    if (block.type === "table") return null;
    const idx = this.blockIndex(block.id);
    const si = this.blockIndex(s.blockId);
    const ei = this.blockIndex(e.blockId);
    if (idx < si || idx > ei) return null;
    const len = runsLength(block.children);
    if (idx === si) return [s.offset, len];
    if (idx === ei) return [0, e.offset];
    return [0, len];
  }

  isBlockInsideSelection(block) {
    if (this.isCollapsed()) return false;
    const [s, e] = this.orderedSel();
    if (sameContainer(s, e)) return false;
    const idx = this.blockIndex(block.id);
    return idx > this.blockIndex(s.blockId) && idx < this.blockIndex(e.blockId);
  }

  getTargetContext(pos = this.sel?.focus) {
    const clamped = this.clampPos(pos);
    if (!clamped) return null;
    const block = this.blockById(clamped.blockId);
    if (block.type === "table") {
      const { row, col } = clamped;
      return {
        block,
        isTable: true,
        row,
        col,
        pos: clamped,
        runs: block.rows[row][col] ?? [],
        setRuns: next => { block.rows[row][col] = next; },
      };
    }
    return {
      block,
      isTable: false,
      row: 0,
      col: 0,
      pos: clamped,
      runs: block.children ?? [],
      setRuns: next => { block.children = next; },
    };
  }

  selectionSegments() {
    if (this.isCollapsed()) return [];
    const [s, e] = this.orderedSel();
    if (sameContainer(s, e)) return [{ pos: s, start: s.offset, end: e.offset }];
    const segs = [];
    const si = this.blockIndex(s.blockId);
    const ei = this.blockIndex(e.blockId);
    for (let i = si; i <= ei; i++) {
      const b = this.blocks[i];
      if (!isTextBlock(b)) continue;
      const range = this.containerRange(b);
      if (range && range[1] > range[0]) segs.push({ pos: makePos(b.id), start: range[0], end: range[1] });
    }
    return segs;
  }

  textBlocksInSelection() {
    const focusBlock = this.blockById(this.sel.focus.blockId);
    if (this.isCollapsed() || sameContainer(this.sel.anchor, this.sel.focus)) {
      return isTextBlock(focusBlock) ? [focusBlock] : [];
    }
    const [s, e] = this.orderedSel();
    const si = this.blockIndex(s.blockId);
    const ei = this.blockIndex(e.blockId);
    return this.blocks.slice(si, ei + 1).filter(isTextBlock);
  }

  selectedChip() {
    if (this.isCollapsed() || !sameContainer(this.sel.anchor, this.sel.focus)) return null;
    const [s, e] = this.orderedSel();
    if (e.offset - s.offset !== 1) return null;
    const node = sliceRuns(this.nodesAt(s), s.offset, e.offset)[0];
    return isChip(node) ? node : null;
  }

  findChip(chipId) {
    return listImageChips(this.blocks).find(c => c.id === chipId) ?? null;
  }

  ensureTrailingParagraph() {
    const last = this.blocks[this.blocks.length - 1];
    if (last && isTextBlock(last)) return;
    if (this.blocks.length >= MAX_BLOCKS) return;
    this.blocks.push({ id: makeBlockId(), type: "paragraph", children: [] });
  }

  syncMarksFromCursor() {
    const ctx = this.getTargetContext();
    if (!ctx) {
      this.activeMarks = { ...EMPTY_MARKS };
      return;
    }
    const range = this.containerRange(ctx.block, ctx.row, ctx.col);
    const refPos = range ? range[1] : this.sel.focus.offset;
    this.activeMarks = getMarksAtOffset(ctx.runs, refPos);
  }

  // ── Transactions (in-memory undo + persistent git checkpoints) ─────────

  edit(kind, cx, mutate, { seal = false, message = null, keepMarks = false } = {}) {
    this.undoStack.begin(kind, this.blocks, this.sel);
    const changed = mutate();
    if (changed === false) {
      this.undoStack.cancel();
      cx.notify();
      return false;
    }
    this.memHistoryUsed = true;
    this.ensureTrailingParagraph();
    this.clampSelection();
    this.undoStack.end(this.sel, { sealAfter: seal });
    this.goalCol = null;
    if (!keepMarks) this.syncMarksFromCursor();
    if (message) this.commitCheckpointNow(message, cx);
    else this.scheduleTypingCheckpoint(cx);
    this.publishMeta();
    cx.notify();
    return true;
  }

  restoreState(state) {
    this.blocks = state.blocks?.length ? state.blocks : createEmptyDoc(this.title).blocks;
    this.ensureTrailingParagraph();
    this.sel = state.sel ?? { anchor: this.firstTextPos(), focus: this.firstTextPos() };
    this.clampSelection();
    this.goalCol = null;
    this.syncMarksFromCursor();
    this.publishMeta();
  }

  applyRestoredDoc(doc) {
    this.restoreState({ blocks: doc.blocks, sel: this.sel });
    this.undoStack.clear();
    this.memHistoryUsed = false;
    this.scheduleAssetPrune();
  }

  canUndo() {
    return this.undoStack.canUndo() || (!this.memHistoryUsed && (this.historyStatus.canUndo || this.hasPendingTyping));
  }

  canRedo() {
    return this.undoStack.canRedo() || (!this.memHistoryUsed && this.historyStatus.canRedo);
  }

  performUndo(cx) {
    if (this.undoStack.canUndo()) {
      this.restoreState(this.undoStack.popUndo(this.blocks, this.sel));
      this.scheduleTypingCheckpoint(cx);
      cx.notify();
      return;
    }
    if (this.memHistoryUsed) return;
    const pending = this.hasPendingTyping;
    this.hasPendingTyping = false;
    this.typingTimerSeq += 1;
    const snapshot = this.currentDoc();
    this.enqueueHistory(async () => {
      const res = await undoHistory(this.token, snapshot, pending);
      this.historyStatus = res.status;
      if (res.ok) this.applyRestoredDoc(res.doc);
    }, cx);
  }

  performRedo(cx) {
    if (this.undoStack.canRedo()) {
      this.restoreState(this.undoStack.popRedo(this.blocks, this.sel));
      this.scheduleTypingCheckpoint(cx);
      cx.notify();
      return;
    }
    if (this.memHistoryUsed) return;
    this.hasPendingTyping = false;
    this.typingTimerSeq += 1;
    this.enqueueHistory(async () => {
      const res = await redoHistory(this.token);
      this.historyStatus = res.status;
      if (res.ok) this.applyRestoredDoc(res.doc);
    }, cx);
  }

  jumpToCommit(hash, cx) {
    this.hasPendingTyping = false;
    this.typingTimerSeq += 1;
    this.showHistoryMenu = false;
    this.enqueueHistory(async () => {
      const res = await jumpHistoryCommit(this.token, hash);
      this.historyStatus = res.status;
      if (!res.ok) {
        this.errorMsg = res.reason;
        return;
      }
      this.applyRestoredDoc(res.doc);
    }, cx);
  }

  scheduleAssetPrune() {
    if (checking() || this.hibernated) return;
    this.enqueueHistory(async () => {
      const keep = this.undoStack.referencedStagedNames();
      for (const chip of listImageChips(this.blocks)) keep.add(chip.image.stagedName);
      await pruneStagedAssets(this.token, keep);
    }, null);
  }

  // ── Formatting (Google Docs semantics) ────────────────────────────────

  toggleInlineMark(markKey, cx) {
    const segs = this.selectionSegments();
    this.handle.focus();
    if (!segs.length) {
      this.activeMarks = { ...this.activeMarks, [markKey]: markKey === "link" ? null : !this.activeMarks[markKey] };
      cx.notify();
      return;
    }
    const allHave = segs.every(seg => rangeHasMark(this.nodesAt(seg.pos), seg.start, seg.end, markKey));
    const value = allHave ? (markKey === "link" ? null : false) : true;
    this.edit("format", cx, () => {
      for (const seg of segs) {
        const ctx = this.getTargetContext(seg.pos);
        ctx.setRuns(setMarkOnRange(ctx.runs, seg.start, seg.end, markKey, value));
      }
    }, { message: `Format ${markKey}` });
  }

  clearInlineFormatting(cx) {
    const segs = this.selectionSegments();
    this.activeMarks = { ...EMPTY_MARKS };
    if (!segs.length) {
      cx.notify();
      return;
    }
    this.edit("format", cx, () => {
      for (const seg of segs) {
        const ctx = this.getTargetContext(seg.pos);
        ctx.setRuns(clearFormattingOnRange(ctx.runs, seg.start, seg.end));
      }
    }, { message: "Clear formatting", keepMarks: true });
    this.handle.focus();
  }

  openLinkBar(cx) {
    if (!this.getTargetContext()) return;
    this.linkInput.set_value(this.activeMarks.link || "https://");
    this.showLinkBar = true;
    this.showSaveBar = false;
    this.showHistoryMenu = false;
    this.linkInput.focus();
    cx.notify();
  }

  applyLinkUrl(cx) {
    const url = (this.linkInput?.value() ?? "").trim();
    this.showLinkBar = false;
    this.handle.focus();
    this.inputFocused = false;
    if (!url || !this.getTargetContext()) {
      cx.notify();
      return;
    }
    const segs = this.selectionSegments();
    this.edit("format", cx, () => {
      if (!segs.length) {
        const ctx = this.getTargetContext();
        const res = insertTextIntoRuns(ctx.runs, ctx.pos.offset, ctx.pos.offset, url, { ...this.activeMarks, link: url });
        ctx.setRuns(res.runs);
        this.collapseTo({ ...ctx.pos, offset: res.caret });
        return;
      }
      for (const seg of segs) {
        const ctx = this.getTargetContext(seg.pos);
        ctx.setRuns(setMarkOnRange(ctx.runs, seg.start, seg.end, "link", url));
      }
    }, { message: "Apply link" });
  }

  removeLink(cx) {
    this.showLinkBar = false;
    this.handle.focus();
    this.inputFocused = false;
    const segs = this.selectionSegments();
    this.activeMarks = { ...this.activeMarks, link: null };
    if (!segs.length) {
      cx.notify();
      return;
    }
    this.edit("format", cx, () => {
      for (const seg of segs) {
        const ctx = this.getTargetContext(seg.pos);
        ctx.setRuns(setMarkOnRange(ctx.runs, seg.start, seg.end, "link", null));
      }
    }, { message: "Remove link", keepMarks: true });
  }

  setBlockStyle(type, level = 0, cx) {
    const targets = this.textBlocksInSelection();
    if (!targets.length) return;
    const toggleOff = type === "heading" && targets.every(b => b.type === "heading" && b.level === level);
    this.edit("block", cx, () => {
      for (const b of targets) {
        if (toggleOff || type === "paragraph") {
          b.type = "paragraph";
          delete b.level;
          if (type === "paragraph") {
            delete b.indent;
            delete b.checked;
          }
          continue;
        }
        b.type = type;
        if (type === "heading") b.level = level;
        else delete b.level;
        if (type === "check") b.checked = Boolean(b.checked);
      }
    }, { message: `Style ${toggleOff ? "paragraph" : type}` });
    this.handle.focus();
  }

  toggleListBlock(listType, cx) {
    const targets = this.textBlocksInSelection();
    if (!targets.length) return;
    const allSet = targets.every(b => b.type === listType);
    this.edit("block", cx, () => {
      for (const b of targets) {
        if (allSet) {
          b.type = "paragraph";
          delete b.indent;
          delete b.checked;
          continue;
        }
        b.type = listType;
        delete b.level;
        b.indent = b.indent || 0;
        if (listType === "check") b.checked = Boolean(b.checked);
      }
    }, { message: `Toggle ${listType}` });
    this.handle.focus();
  }

  adjustIndent(delta, cx) {
    const lists = this.textBlocksInSelection().filter(isListBlock);
    if (!lists.length) return false;
    this.edit("block", cx, () => {
      let changed = false;
      for (const b of lists) {
        const next = Math.max(0, Math.min(4, (b.indent || 0) + delta));
        if (next !== (b.indent || 0)) changed = true;
        b.indent = next;
      }
      return changed;
    }, { message: "Indent" });
    return true;
  }

  indentCodeLines(ctx, dedent, cx) {
    const [s, e] = this.orderedSel();
    const plain = runsPlainText(ctx.runs);
    const lines = splitLines(plain);
    const first = lineColumnAt(plain, s.offset).line;
    const last = lineColumnAt(plain, e.offset).line;
    this.edit("block", cx, () => {
      let runs = ctx.runs;
      let changed = false;
      for (let li = last; li >= first; li--) {
        const start = lines[li].start;
        if (!dedent) {
          runs = insertTextIntoRuns(runs, start, start, CODE_INDENT, EMPTY_MARKS).runs;
          changed = true;
          continue;
        }
        const lead = /^ {1,2}/.exec(plain.slice(start, lines[li].end))?.[0].length ?? 0;
        if (lead) {
          runs = deleteRangeFromRuns(runs, start, start + lead).runs;
          changed = true;
        }
      }
      if (!changed) return false;
      ctx.setRuns(runs);
      const nextLines = splitLines(runsPlainText(runs));
      this.sel = {
        anchor: { ...ctx.pos, offset: nextLines[first].start },
        focus: { ...ctx.pos, offset: nextLines[last].end },
      };
    }, { message: dedent ? "Outdent lines" : "Indent lines" });
  }

  // ── Structural inserts ────────────────────────────────────────────────

  insertBlockAfter(afterId, newBlock, cx) {
    if (this.blocks.length >= MAX_BLOCKS) {
      this.errorMsg = `Maximum ${MAX_BLOCKS} blocks reached.`;
      cx.notify();
      return null;
    }
    this.edit("block", cx, () => {
      const idx = afterId ? this.blockIndex(afterId) : this.blocks.length - 1;
      this.blocks.splice(idx >= 0 ? idx + 1 : this.blocks.length, 0, newBlock);
      if (this.isEditableBlock(newBlock)) this.collapseTo(makePos(newBlock.id));
    }, { message: `Insert ${newBlock.type}` });
    this.handle.focus();
    return newBlock;
  }

  insertTextBlockAfter(afterId, cx) {
    return this.insertBlockAfter(afterId, { id: makeBlockId(), type: "paragraph", children: [] }, cx);
  }

  insertTableAfter(afterId, cx) {
    return this.insertBlockAfter(afterId, createTableBlock(3, 3), cx);
  }

  insertDividerAfter(afterId, cx) {
    if (this.blocks.length >= MAX_BLOCKS - 1) return;
    this.edit("block", cx, () => {
      const idx = afterId ? this.blockIndex(afterId) : this.blocks.length - 1;
      const nextPara = { id: makeBlockId(), type: "paragraph", children: [] };
      this.blocks.splice(idx >= 0 ? idx + 1 : this.blocks.length, 0, { id: makeBlockId(), type: "divider" }, nextPara);
      this.collapseTo(makePos(nextPara.id));
    }, { message: "Insert divider" });
    this.handle.focus();
  }

  insertChipsAtCursor(metas, message, cx) {
    const room = MAX_IMAGES - listImageChips(this.blocks).length;
    const accepted = metas.slice(0, Math.max(0, room));
    if (!accepted.length) {
      this.errorMsg = `Limit reached (max ${MAX_IMAGES} images).`;
      cx.notify();
      return 0;
    }
    this.edit("insert", cx, () => {
      this.deleteSelectionRaw();
      const ctx = this.getTargetContext();
      const res = insertNodesIntoRuns(ctx.runs, ctx.pos.offset, ctx.pos.offset, accepted.map(m => makeImageChip(m)));
      ctx.setRuns(res.runs);
      this.collapseTo({ ...ctx.pos, offset: res.caret });
    }, { message });
    if (accepted.length < metas.length) this.errorMsg = `Limit reached (max ${MAX_IMAGES} images).`;
    return accepted.length;
  }

  async tryPasteImageOrText(cx, plainOnly = false) {
    if (this.busy) return;
    if (!plainOnly) {
      const meta = await pasteClipboardImage(this.token).catch(err => {
        this.errorMsg = String(err?.message || err);
        return null;
      });
      if (meta) {
        this.insertChipsAtCursor([meta], "Paste image", cx);
        return;
      }
    }
    const clipText = cx.read_from_clipboard();
    if (!clipText) return;
    if (!plainOnly && this.richClip && this.richClip.text === clipText) {
      this.pasteRich(this.richClip, cx);
      return;
    }
    this.pastePlainText(clipText, cx);
  }

  pastePlainText(text, cx) {
    const clean = String(text).replace(/\r\n?/g, "\n");
    const ctx = this.getTargetContext();
    if (!ctx) return;
    const singleContainer = ctx.isTable || ctx.block.type === "codeblock" || !clean.includes("\n");
    if (singleContainer) {
      const str = ctx.isTable ? clean.replace(/\n+/g, " ") : clean;
      this.edit("insert", cx, () => {
        this.deleteSelectionRaw();
        const c = this.getTargetContext();
        const res = insertTextIntoRuns(c.runs, c.pos.offset, c.pos.offset, str, this.activeMarks);
        c.setRuns(res.runs);
        this.collapseTo({ ...c.pos, offset: res.caret });
      }, { message: "Paste text" });
      return;
    }
    const pieces = clean.split("\n").map(line => ({ type: "paragraph", children: normalizeRuns([{ text: line, ...this.activeMarks }]) }));
    this.pasteRich({ text: clean, line: false, pieces }, cx);
  }

  pasteRich(clip, cx) {
    let pieces = clip.pieces;
    if (listImageChips(this.blocks).length + countPieceChips(pieces) > MAX_IMAGES) {
      pieces = stripPieceChips(pieces);
      this.errorMsg = `Images skipped: max ${MAX_IMAGES} per note.`;
    }
    const ctx = this.getTargetContext();
    if (!ctx) return;

    if (clip.line && this.isCollapsed() && !ctx.isTable) {
      if (this.blocks.length + pieces.length > MAX_BLOCKS) return;
      this.edit("insert", cx, () => {
        const idx = this.blockIndex(ctx.block.id);
        const fresh = pieces.map(p => (p.type === "inline" ? { id: makeBlockId(), type: "paragraph", children: cloneRuns(p.children, { freshChipIds: true }) } : cloneBlockFresh(p)));
        this.blocks.splice(idx, 0, ...fresh);
      }, { message: "Paste line" });
      return;
    }

    const inlineOnly = pieces.length === 1 && (pieces[0].type === "inline" || isTextBlock(pieces[0]));
    if (inlineOnly || ctx.isTable) {
      const nodes = pieces.flatMap((p, i) => {
        const runs = p.type === "table" ? [] : cloneRuns(p.children, { freshChipIds: true });
        return i > 0 ? [{ type: "text", text: " " }, ...runs] : runs;
      });
      this.edit("insert", cx, () => {
        this.deleteSelectionRaw();
        const c = this.getTargetContext();
        const res = insertNodesIntoRuns(c.runs, c.pos.offset, c.pos.offset, nodes);
        c.setRuns(res.runs);
        this.collapseTo({ ...c.pos, offset: res.caret });
      }, { message: "Paste" });
      return;
    }

    if (this.blocks.length + pieces.length > MAX_BLOCKS) {
      this.errorMsg = `Maximum ${MAX_BLOCKS} blocks reached.`;
      cx.notify();
      return;
    }
    this.edit("insert", cx, () => {
      this.deleteSelectionRaw();
      const c = this.getTargetContext();
      const host = c.block;
      const { before, after } = splitRunsAtOffset(c.runs, c.pos.offset);
      const [first, ...rest] = pieces;
      const lastPiece = rest[rest.length - 1];
      const middle = rest.slice(0, -1);
      host.children = concatRuns(before, cloneRuns(first.children ?? [], { freshChipIds: true }));
      const inserted = middle.map(p => (p.type === "inline" ? { id: makeBlockId(), type: "paragraph", children: cloneRuns(p.children, { freshChipIds: true }) } : cloneBlockFresh(p)));
      let tail;
      if (lastPiece && (isTextBlock(lastPiece) || lastPiece.type === "inline")) {
        const lastRuns = cloneRuns(lastPiece.children, { freshChipIds: true });
        tail = { id: makeBlockId(), ...(lastPiece.type === "inline" ? { type: "paragraph" } : blockStyleFields(lastPiece)), children: concatRuns(lastRuns, after) };
        this.collapseTo(makePos(tail.id, runsLength(lastRuns)));
      } else {
        if (lastPiece) inserted.push(cloneBlockFresh(lastPiece));
        tail = { id: makeBlockId(), type: "paragraph", children: after };
        this.collapseTo(makePos(tail.id, 0));
      }
      const idx = this.blockIndex(host.id);
      this.blocks.splice(idx + 1, 0, ...inserted, tail);
    }, { message: "Paste" });
  }

  handlePickImages(cx) {
    if (this.busy) return;
    this.errorMsg = null;
    cx.spawn(async cx => {
      const paths = await pickImageFiles(pickFiles);
      if (paths.length) await this.attachImagePaths(paths, cx);
    });
  }

  handleDropFiles(paths, cx) {
    if (!paths?.length || this.busy) return;
    const hnotePath = paths.find(p => p.toLowerCase().endsWith(".hnote"));
    cx.spawn(async cx => {
      if (hnotePath) await this.openArchivePath(hnotePath, null, null, null, cx);
      else await this.attachImagePaths(paths, cx);
    });
  }

  async attachImagePaths(paths, cx) {
    const staged = [];
    const errors = [];
    for (const p of paths) {
      if (listImageChips(this.blocks).length + staged.length >= MAX_IMAGES) {
        errors.push(`Max ${MAX_IMAGES} images reached.`);
        break;
      }
      try {
        staged.push(await stageLocalImage(p, this.token));
      } catch (e) {
        errors.push(String(e?.message || e));
      }
    }
    this.errorMsg = errors.length ? errors[0] : null;
    if (staged.length) this.insertChipsAtCursor(staged, "Insert image", cx);
    else cx.notify();
  }

  deleteBlock(blockId, cx) {
    if (this.blocks.length <= 1) return;
    this.edit("block", cx, () => {
      const idx = this.blockIndex(blockId);
      if (idx < 0) return false;
      this.blocks.splice(idx, 1);
      if (this.sel.focus.blockId === blockId || this.sel.anchor.blockId === blockId) {
        const fallback = this.blocks[Math.min(idx, this.blocks.length - 1)];
        this.collapseTo(makePos(fallback.id));
      }
    }, { message: "Delete block" });
  }

  mutateTable(block, op, cx) {
    const cols = block.rows[0]?.length || 0;
    const allowed = (op === "add-row" && block.rows.length < MAX_TABLE_ROWS)
      || (op === "del-row" && block.rows.length > 2)
      || (op === "add-col" && cols < MAX_TABLE_COLS)
      || (op === "del-col" && cols > 1);
    if (!allowed) return;
    this.edit("block", cx, () => {
      if (op === "add-row") block.rows.push(Array.from({ length: cols || 3 }, () => []));
      else if (op === "del-row") block.rows.pop();
      else if (op === "add-col") block.rows.forEach((row, r) => row.push(r === 0 ? createHeaderCell(row.length) : []));
      else block.rows.forEach(row => row.pop());
    }, { message: "Edit table" });
  }

  startCaptionEdit(chip, cx) {
    this.editingCaptionId = chip.id;
    this.captionInput.set_value(chip.image.caption || "");
    this.captionInput.focus();
    cx.notify();
  }

  commitCaptionEdit(cx) {
    if (!this.editingCaptionId) return;
    const chip = this.findChip(this.editingCaptionId);
    const nextCap = this.captionInput.value().trim();
    this.editingCaptionId = null;
    this.inputFocused = false;
    this.handle.focus();
    if (!chip || chip.image.caption === nextCap) {
      cx.notify();
      return;
    }
    this.edit("caption", cx, () => {
      const live = this.findChip(chip.id);
      if (!live) return false;
      live.image = { ...live.image, caption: nextCap };
    }, { message: "Rename image" });
  }

  // ── Range deletion & text input ───────────────────────────────────────

  deleteSelectionRaw() {
    if (this.isCollapsed()) return false;
    const [s, e] = this.orderedSel();
    if (sameContainer(s, e)) {
      const ctx = this.getTargetContext(s);
      ctx.setRuns(deleteRangeFromRuns(ctx.runs, s.offset, e.offset).runs);
      this.collapseTo(s);
      return true;
    }
    const si = this.blockIndex(s.blockId);
    const ei = this.blockIndex(e.blockId);
    const startBlock = this.blocks[si];
    const endBlock = this.blocks[ei];
    startBlock.children = concatRuns(
      sliceRuns(startBlock.children, 0, s.offset),
      sliceRuns(endBlock.children, e.offset, runsLength(endBlock.children)),
    );
    this.blocks.splice(si + 1, ei - si);
    this.collapseTo(s);
    return true;
  }

  maybeApplyLiveMarkdownTrigger(ctx) {
    if (ctx.isTable || ctx.block.type !== "paragraph") return false;
    const plain = runsPlainText(ctx.runs);
    const triggers = [
      { re: /^###\s$/, type: "heading", level: 3 },
      { re: /^##\s$/, type: "heading", level: 2 },
      { re: /^#\s$/, type: "heading", level: 1 },
      { re: /^[-*]\s$/, type: "bullet" },
      { re: /^1\.\s$/, type: "numbered" },
      { re: /^\[\]\s$/, type: "check", checked: false },
      { re: /^>\s$/, type: "quote" },
    ];
    const trig = triggers.find(t => t.re.test(plain));
    if (!trig) return false;
    ctx.block.type = trig.type;
    if (trig.level) ctx.block.level = trig.level;
    if (trig.type === "check") ctx.block.checked = trig.checked;
    ctx.setRuns([]);
    this.collapseTo({ ...ctx.pos, offset: 0 });
    return true;
  }

  typeText(ch, cx) {
    if (!ch) return;
    const wrapSel = !this.isCollapsed() && AUTO_PAIRS[ch] && sameContainer(this.sel.anchor, this.sel.focus);
    if (wrapSel) {
      this.edit("format", cx, () => {
        const [s, e] = this.orderedSel();
        const ctx = this.getTargetContext(s);
        let runs = insertTextIntoRuns(ctx.runs, e.offset, e.offset, AUTO_PAIRS[ch], getMarksAtOffset(ctx.runs, e.offset)).runs;
        runs = insertTextIntoRuns(runs, s.offset, s.offset, ch, getMarksAtOffset(ctx.runs, s.offset + 1)).runs;
        ctx.setRuns(runs);
        const forward = this.comparePos(this.sel.anchor, this.sel.focus) <= 0;
        const a = { ...s, offset: s.offset + 1 };
        const f = { ...s, offset: e.offset + 1 };
        this.sel = forward ? { anchor: a, focus: f } : { anchor: f, focus: a };
      }, { message: "Wrap selection", keepMarks: true });
      return;
    }

    let autoformatCandidate = false;
    this.edit("type", cx, () => {
      this.deleteSelectionRaw();
      const ctx = this.getTargetContext();
      const plain = runsPlainText(ctx.runs);
      const off = ctx.pos.offset;
      const isCode = ctx.block.type === "codeblock";
      if (isOvertypeCloser(plain, off, ch)) {
        this.collapseTo({ ...ctx.pos, offset: off + 1 });
        return;
      }
      if (AUTO_PAIRS[ch] && shouldAutoClose(plain, off, ch)) {
        const res = insertTextIntoRuns(ctx.runs, off, off, ch + AUTO_PAIRS[ch], this.activeMarks);
        ctx.setRuns(res.runs);
        this.collapseTo({ ...ctx.pos, offset: off + 1 });
        return;
      }
      const res = insertTextIntoRuns(ctx.runs, off, off, ch, this.activeMarks);
      ctx.setRuns(res.runs);
      this.collapseTo({ ...ctx.pos, offset: res.caret });
      if (ch === " ") this.maybeApplyLiveMarkdownTrigger(this.getTargetContext());
      autoformatCandidate = !isCode && !this.activeMarks.code;
    }, { seal: ch === " ", keepMarks: true });

    if (autoformatCandidate) this.applyInlineAutoformat(ch, cx);
  }

  applyInlineAutoformat(typed, cx) {
    const ctx = this.getTargetContext();
    if (!ctx) return;
    const hit = detectInlineAutoformat(runsPlainText(ctx.runs), ctx.pos.offset, typed);
    if (!hit) return;
    this.edit("format", cx, () => {
      const c = this.getTargetContext();
      let runs = setMarkOnRange(c.runs, hit.start + hit.delim, hit.end - hit.delim, hit.mark, true);
      runs = deleteRangeFromRuns(runs, hit.end - hit.delim, hit.end).runs;
      runs = deleteRangeFromRuns(runs, hit.start, hit.start + hit.delim).runs;
      c.setRuns(runs);
      this.collapseTo({ ...c.pos, offset: hit.start + hit.innerLength });
      this.activeMarks = { ...getMarksAtOffset(runs, hit.start + hit.innerLength), [hit.mark]: false };
    }, { message: `Autoformat ${hit.mark}`, keepMarks: true });
  }

  handleBackspace(word, cx) {
    if (!this.isCollapsed()) {
      this.edit("delete", cx, () => this.deleteSelectionRaw());
      return;
    }
    const ctx = this.getTargetContext();
    if (!ctx) return;
    const off = ctx.pos.offset;
    const plain = runsPlainText(ctx.runs);
    if (off > 0) {
      const pair = !word && isEmptyAutoPair(plain, off);
      const start = word ? wordLeft(plain, off) : off - 1;
      const end = pair ? off + 1 : off;
      this.edit("delete", cx, () => {
        ctx.setRuns(deleteRangeFromRuns(ctx.runs, start, end).runs);
        this.collapseTo({ ...ctx.pos, offset: start });
      });
      return;
    }
    if (ctx.isTable) return;
    if (ctx.block.type !== "paragraph") {
      this.edit("block", cx, () => {
        ctx.block.type = "paragraph";
        delete ctx.block.level;
        delete ctx.block.indent;
        delete ctx.block.checked;
      }, { message: "Reset block" });
      return;
    }
    const idx = this.blockIndex(ctx.block.id);
    const prev = this.blocks[idx - 1];
    if (!prev) return;
    if (isTextBlock(prev)) {
      this.edit("block", cx, () => {
        const prevLen = runsLength(prev.children);
        prev.children = concatRuns(prev.children, ctx.runs);
        this.blocks.splice(idx, 1);
        this.collapseTo(makePos(prev.id, prevLen));
      }, { message: "Merge blocks" });
      return;
    }
    if (prev.type === "divider") {
      this.edit("block", cx, () => { this.blocks.splice(idx - 1, 1); }, { message: "Remove divider" });
      return;
    }
    if (prev.type === "table") {
      const r = prev.rows.length - 1;
      const c = (prev.rows[r]?.length || 1) - 1;
      const target = makePos(prev.id, runsLength(prev.rows[r][c]), r, c);
      if (runsLength(ctx.runs) === 0 && idx < this.blocks.length - 1) {
        this.edit("block", cx, () => {
          this.blocks.splice(idx, 1);
          this.collapseTo(target);
        }, { message: "Remove empty line" });
        return;
      }
      this.collapseTo(target);
      this.syncMarksFromCursor();
      cx.notify();
    }
  }

  handleDelete(word, cx) {
    if (!this.isCollapsed()) {
      this.edit("delete", cx, () => this.deleteSelectionRaw());
      return;
    }
    const ctx = this.getTargetContext();
    if (!ctx) return;
    const off = ctx.pos.offset;
    const plain = runsPlainText(ctx.runs);
    if (off < plain.length) {
      const end = word ? wordRight(plain, off) : off + 1;
      this.edit("delete", cx, () => {
        ctx.setRuns(deleteRangeFromRuns(ctx.runs, off, end).runs);
      });
      return;
    }
    if (ctx.isTable) return;
    const idx = this.blockIndex(ctx.block.id);
    const next = this.blocks[idx + 1];
    if (!next) return;
    if (isTextBlock(next)) {
      this.edit("block", cx, () => {
        ctx.setRuns(concatRuns(ctx.runs, next.children));
        this.blocks.splice(idx + 1, 1);
      }, { message: "Merge blocks" });
      return;
    }
    if (next.type === "divider") {
      this.edit("block", cx, () => { this.blocks.splice(idx + 1, 1); }, { message: "Remove divider" });
    }
  }

  handleEnter(shift, cx) {
    const chip = this.selectedChip();
    if (chip && !shift) {
      this.startCaptionEdit(chip, cx);
      return;
    }
    const ctx = this.getTargetContext();
    if (!ctx) return;

    if (ctx.isTable) {
      if (shift) {
        this.insertTextBlockAfter(ctx.block.id, cx);
        return;
      }
      const nr = ctx.row + 1;
      if (nr < ctx.block.rows.length) {
        this.collapseTo(makePos(ctx.block.id, runsLength(ctx.block.rows[nr][ctx.col]), nr, ctx.col));
        this.syncMarksFromCursor();
        cx.notify();
        return;
      }
      if (ctx.block.rows.length >= MAX_TABLE_ROWS) return;
      this.edit("block", cx, () => {
        const cols = ctx.block.rows[0]?.length || 1;
        ctx.block.rows.push(Array.from({ length: cols }, () => []));
        this.collapseTo(makePos(ctx.block.id, 0, ctx.block.rows.length - 1, ctx.col));
      }, { message: "Add table row" });
      return;
    }

    const isCode = ctx.block.type === "codeblock";
    if (isCode !== shift) {
      this.edit("enter", cx, () => {
        this.deleteSelectionRaw();
        const c = this.getTargetContext();
        const res = insertTextIntoRuns(c.runs, c.pos.offset, c.pos.offset, "\n", isCode ? EMPTY_MARKS : this.activeMarks);
        c.setRuns(res.runs);
        this.collapseTo({ ...c.pos, offset: res.caret });
      }, { seal: true, keepMarks: true });
      return;
    }

    if (isListBlock(ctx.block) && runsLength(ctx.runs) === 0 && this.isCollapsed()) {
      this.edit("block", cx, () => {
        ctx.block.type = "paragraph";
        delete ctx.block.indent;
        delete ctx.block.checked;
      }, { message: "Exit list" });
      return;
    }
    if (this.blocks.length >= MAX_BLOCKS) {
      this.errorMsg = `Maximum ${MAX_BLOCKS} blocks reached.`;
      cx.notify();
      return;
    }
    this.edit("enter", cx, () => {
      this.deleteSelectionRaw();
      const c = this.getTargetContext();
      const { before, after } = splitRunsAtOffset(c.runs, c.pos.offset);
      c.setRuns(before);
      const nextType = isListBlock(c.block) ? c.block.type : "paragraph";
      const nextBlock = {
        id: makeBlockId(),
        type: nextType,
        ...(c.block.indent && isListBlock(c.block) ? { indent: c.block.indent } : {}),
        ...(nextType === "check" ? { checked: false } : {}),
        children: after,
      };
      this.blocks.splice(this.blockIndex(c.block.id) + 1, 0, nextBlock);
      this.collapseTo(makePos(nextBlock.id, 0));
    }, { seal: true, message: "New line" });
  }

  handleTab(shift, cx) {
    const ctx = this.getTargetContext();
    if (!ctx) return;
    if (ctx.isTable) {
      const cols = ctx.block.rows[0]?.length || 1;
      let nr = ctx.row;
      let nc = ctx.col + (shift ? -1 : 1);
      if (nc >= cols) { nc = 0; nr += 1; }
      else if (nc < 0) { nc = cols - 1; nr -= 1; }
      if (nr < 0) return;
      if (nr >= ctx.block.rows.length) {
        if (shift || ctx.block.rows.length >= MAX_TABLE_ROWS) return;
        this.edit("block", cx, () => {
          ctx.block.rows.push(Array.from({ length: cols }, () => []));
          this.collapseTo(makePos(ctx.block.id, 0, nr, nc));
        }, { message: "Add table row" });
        return;
      }
      const len = runsLength(ctx.block.rows[nr][nc]);
      this.sel = { anchor: makePos(ctx.block.id, 0, nr, nc), focus: makePos(ctx.block.id, len, nr, nc) };
      this.syncMarksFromCursor();
      cx.notify();
      return;
    }
    if (this.adjustIndent(shift ? -1 : 1, cx)) return;
    if (ctx.block.type !== "codeblock") return;
    const multiLine = !this.isCollapsed() && runsPlainText(sliceRuns(ctx.runs, ...this.orderedSel().map(p => p.offset))).includes("\n");
    if (multiLine || shift) {
      this.indentCodeLines(ctx, shift, cx);
      return;
    }
    this.edit("type", cx, () => {
      this.deleteSelectionRaw();
      const c = this.getTargetContext();
      const res = insertTextIntoRuns(c.runs, c.pos.offset, c.pos.offset, CODE_INDENT, EMPTY_MARKS);
      c.setRuns(res.runs);
      this.collapseTo({ ...c.pos, offset: res.caret });
    }, { keepMarks: true });
  }

  // ── Clipboard ─────────────────────────────────────────────────────────

  clipboardTextForPieces(pieces, ordinals) {
    return pieces.map(p => {
      if (p.type === "table") return p.rows.map(row => row.map(cell => runsClipboardText(cell, ordinals)).join("\t")).join("\n");
      if (p.type === "divider") return "---";
      return runsClipboardText(p.children, ordinals);
    }).join("\n");
  }

  selectedPieces() {
    const [s, e] = this.orderedSel();
    if (sameContainer(s, e)) return [{ type: "inline", children: sliceRuns(this.nodesAt(s), s.offset, e.offset) }];
    const pieces = [];
    const si = this.blockIndex(s.blockId);
    const ei = this.blockIndex(e.blockId);
    for (let i = si; i <= ei; i++) {
      const b = this.blocks[i];
      if (isTextBlock(b)) {
        const [a, z] = this.containerRange(b) ?? [0, 0];
        pieces.push({ ...blockStyleFields(b), children: sliceRuns(b.children, a, z) });
      } else {
        pieces.push(JSON.parse(JSON.stringify(b)));
      }
    }
    return pieces;
  }

  copyOrCut(cut, cx) {
    const ordinals = computeChipOrdinals(this.blocks);
    if (!this.isCollapsed()) {
      const pieces = this.selectedPieces();
      const text = this.clipboardTextForPieces(pieces, ordinals);
      this.richClip = { text, line: false, pieces };
      cx.write_to_clipboard(text);
      if (cut) this.edit("delete", cx, () => this.deleteSelectionRaw(), { message: "Cut" });
      return;
    }
    const ctx = this.getTargetContext();
    if (!ctx) return;
    const plain = runsPlainText(ctx.runs);
    const multiLine = ctx.block.type === "codeblock" && plain.includes("\n");
    const lb = multiLine ? lineBounds(plain, ctx.pos.offset) : { start: 0, end: plain.length, hasBreak: false };
    const nodes = sliceRuns(ctx.runs, lb.start, lb.end);
    const piece = ctx.isTable ? { type: "inline", children: nodes } : { ...blockStyleFields(ctx.block), type: multiLine ? "paragraph" : ctx.block.type, children: nodes };
    const text = `${runsClipboardText(nodes, ordinals)}\n`;
    this.richClip = { text, line: !ctx.isTable, pieces: [piece] };
    cx.write_to_clipboard(text);
    if (!cut) return;
    this.edit("delete", cx, () => {
      if (ctx.isTable) {
        ctx.setRuns([]);
        this.collapseTo({ ...ctx.pos, offset: 0 });
        return;
      }
      if (multiLine) {
        const from = lb.hasBreak ? lb.start : Math.max(0, lb.start - 1);
        const to = lb.hasBreak ? lb.end + 1 : lb.end;
        ctx.setRuns(deleteRangeFromRuns(ctx.runs, from, to).runs);
        this.collapseTo({ ...ctx.pos, offset: from });
        return;
      }
      const idx = this.blockIndex(ctx.block.id);
      if (this.blocks.filter(isTextBlock).length <= 1) {
        ctx.setRuns([]);
        this.collapseTo({ ...ctx.pos, offset: 0 });
        return;
      }
      this.blocks.splice(idx, 1);
      const next = this.blocks.slice(idx).find(isTextBlock) ?? [...this.blocks.slice(0, idx)].reverse().find(isTextBlock);
      this.collapseTo(makePos(next.id, 0));
    }, { message: "Cut line" });
  }

  // ── Navigation & selection ────────────────────────────────────────────

  finishNavigation(cx) {
    this.undoStack.seal();
    this.syncMarksFromCursor();
    cx.notify();
  }

  adjacentPos(from, dir, extend) {
    for (let i = this.blockIndex(from.blockId) + dir; i >= 0 && i < this.blocks.length; i += dir) {
      const b = this.blocks[i];
      if (isTextBlock(b)) return makePos(b.id, dir < 0 ? runsLength(b.children) : 0);
      if (b.type === "table" && !extend) {
        const r = dir < 0 ? b.rows.length - 1 : 0;
        const c = dir < 0 ? (b.rows[r]?.length || 1) - 1 : 0;
        return makePos(b.id, dir < 0 ? runsLength(b.rows[r][c]) : 0, r, c);
      }
    }
    return null;
  }

  moveHorizontal(dir, word, extend, cx) {
    const focus = this.sel.focus;
    if (!extend && !word && !this.isCollapsed()) {
      const [s, e] = this.orderedSel();
      this.collapseTo(dir < 0 ? s : e);
      this.goalCol = null;
      this.finishNavigation(cx);
      return;
    }
    const plain = this.plainAt(focus);
    const next = word
      ? (dir < 0 ? wordLeft(plain, focus.offset) : wordRight(plain, focus.offset))
      : focus.offset + dir;
    let target = next >= 0 && next <= plain.length && next !== focus.offset ? { ...focus, offset: next } : null;
    if (!target && this.blockById(focus.blockId)?.type !== "table") target = this.adjacentPos(focus, dir, extend);
    if (!target) return;
    this.setFocus(target, extend);
    this.goalCol = null;
    this.finishNavigation(cx);
  }

  moveVertical(dir, extend, cx) {
    const focus = this.sel.focus;
    const block = this.blockById(focus.blockId);
    const plain = this.plainAt(focus);
    const { lines, line, col } = lineColumnAt(plain, focus.offset);
    const goal = this.goalCol ?? col;
    let target = null;

    if (line + dir >= 0 && line + dir < lines.length) {
      target = { ...focus, offset: offsetAtLineColumn(lines, line + dir, goal) };
    } else if (block?.type === "table" && focus.row + dir >= 0 && focus.row + dir < block.rows.length) {
      const cellPlain = runsPlainText(block.rows[focus.row + dir][focus.col]);
      const cellLines = splitLines(cellPlain);
      target = { ...focus, row: focus.row + dir, offset: offsetAtLineColumn(cellLines, dir < 0 ? cellLines.length - 1 : 0, goal) };
    } else {
      const adj = this.adjacentPos(focus, dir, extend);
      if (adj) {
        const adjLines = splitLines(this.plainAt(adj));
        target = { ...adj, offset: offsetAtLineColumn(adjLines, dir < 0 ? adjLines.length - 1 : 0, goal) };
      } else {
        target = { ...focus, offset: dir < 0 ? 0 : plain.length };
      }
    }
    this.setFocus(target, extend);
    this.goalCol = goal;
    this.finishNavigation(cx);
  }

  moveLineEdge(toEnd, docLevel, extend, cx) {
    const focus = this.sel.focus;
    let target;
    if (docLevel) {
      target = toEnd ? this.lastTextPos() : this.firstTextPos();
    } else {
      const lb = lineBounds(this.plainAt(focus), focus.offset);
      target = { ...focus, offset: toEnd ? lb.end : lb.start };
    }
    if (!target) return;
    this.setFocus(target, extend);
    this.goalCol = null;
    this.finishNavigation(cx);
  }

  selectAll(cx) {
    const focus = this.sel.focus;
    const block = this.blockById(focus.blockId);
    if (block?.type === "table") {
      const len = runsLength(this.nodesAt(focus));
      const cellAll = sameContainer(this.sel.anchor, focus) && Math.min(this.sel.anchor.offset, focus.offset) === 0 && Math.max(this.sel.anchor.offset, focus.offset) === len;
      if (!cellAll) {
        this.sel = { anchor: { ...focus, offset: 0 }, focus: { ...focus, offset: len } };
        this.finishNavigation(cx);
        return;
      }
    }
    const start = this.firstTextPos();
    const end = this.lastTextPos();
    if (start && end) this.sel = { anchor: start, focus: end };
    this.finishNavigation(cx);
  }

  selectWordAt(pos) {
    const range = wordRangeAt(this.plainAt(pos), pos.offset);
    this.sel = { anchor: { ...pos, offset: range.start }, focus: { ...pos, offset: range.end } };
  }

  selectLineAt(pos) {
    const plain = this.plainAt(pos);
    const lb = lineBounds(plain, pos.offset);
    const anchor = { ...pos, offset: lb.start };
    if (lb.hasBreak) {
      this.sel = { anchor, focus: { ...pos, offset: lb.end + 1 } };
      return;
    }
    const next = this.blockById(pos.blockId)?.type === "table" ? null : this.textBoundaryToward(pos, 1);
    const nextIsAdjacent = next && this.blockIndex(next.blockId) === this.blockIndex(pos.blockId) + 1;
    this.sel = { anchor, focus: nextIsAdjacent ? next : { ...pos, offset: lb.end } };
  }

  pointerDown(pos, e, cx, { chip = null } = {}) {
    cx.stop_propagation();
    this.inputFocused = false;
    this.handle.focus();
    const now = Date.now();
    const last = this.clickState;
    const repeat = last && now - last.at < MULTI_CLICK_MS && sameContainer(last, pos) && Math.abs(last.offset - pos.offset) <= 1;
    const count = repeat ? Math.min(4, last.count + 1) : 1;
    this.clickState = { ...pos, at: now, count };
    this.goalCol = null;

    if (chip) {
      if (count >= 2) {
        this.openImageInViewer(chip.image);
      } else if (e.modifiers?.shift) {
        const after = this.comparePos(pos, this.sel.anchor) >= 0;
        this.setFocus({ ...pos, offset: after ? pos.offset + 1 : pos.offset }, true);
      } else {
        this.sel = { anchor: { ...pos }, focus: { ...pos, offset: pos.offset + 1 } };
      }
      this.drag = null;
      this.finishNavigation(cx);
      return;
    }

    if (count === 1) {
      this.setFocus(pos, Boolean(e.modifiers?.shift));
      this.drag = { active: true };
    } else if (count === 2) {
      this.selectWordAt(pos);
      this.drag = null;
    } else if (count === 3) {
      this.selectLineAt(pos);
      this.drag = null;
    } else {
      this.drag = null;
      this.selectAll(cx);
      return;
    }
    this.finishNavigation(cx);
  }

  pointerDrag(pos, e, cx) {
    if (!this.drag || e.pressed_button !== "left") {
      if (this.drag && !e.pressed_button) this.drag = null;
      return;
    }
    cx.stop_propagation();
    if (samePos(pos, this.sel.focus)) return;
    this.setFocus(pos, true);
    this.syncMarksFromCursor();
    cx.notify();
  }

  handleCanvasKeyDown(e, cx) {
    const ctrl = Boolean(e.modifiers?.control || e.modifiers?.platform);
    const shift = Boolean(e.modifiers?.shift);
    const alt = Boolean(e.modifiers?.alt);
    const k = (e.key || "").toLowerCase();

    if (k === "escape") {
      if (this.showSaveBar || this.showHistoryMenu || this.showLinkBar || this.editingCaptionId) {
        cx.stop_propagation();
        this.showSaveBar = false;
        this.showHistoryMenu = false;
        this.showLinkBar = false;
        this.editingCaptionId = null;
        this.inputFocused = false;
        this.handle.focus();
        cx.notify();
        return;
      }
      if (!this.isCollapsed()) {
        cx.stop_propagation();
        this.collapseTo(this.sel.focus);
        this.finishNavigation(cx);
      }
      return;
    }

    if (ctrl && !shift && !alt && k === "s") {
      cx.stop_propagation();
      this.triggerSave(cx);
      return;
    }

    if (this.inputFocused) return;

    if (ctrl && !shift && !alt && k === "z") { cx.stop_propagation(); this.performUndo(cx); return; }
    if (ctrl && !alt && k === "y") { cx.stop_propagation(); this.performRedo(cx); return; }
    if (ctrl && shift && !alt && k === "z") { cx.stop_propagation(); this.performRedo(cx); return; }
    if (ctrl && !shift && !alt && k === "b") { cx.stop_propagation(); this.toggleInlineMark("bold", cx); return; }
    if (ctrl && !shift && !alt && k === "i") { cx.stop_propagation(); this.toggleInlineMark("italic", cx); return; }
    if (ctrl && !shift && !alt && k === "u") { cx.stop_propagation(); this.toggleInlineMark("underline", cx); return; }
    if (alt && shift && (k === "5" || k === "%")) { cx.stop_propagation(); this.toggleInlineMark("strike", cx); return; }
    if (ctrl && !shift && !alt && k === "e") { cx.stop_propagation(); this.toggleInlineMark("code", cx); return; }
    if (ctrl && !shift && !alt && k === "\\") { cx.stop_propagation(); this.clearInlineFormatting(cx); return; }
    if (ctrl && !shift && !alt && k === "k") { cx.stop_propagation(); this.openLinkBar(cx); return; }
    if (ctrl && alt && !shift && k === "0") { cx.stop_propagation(); this.setBlockStyle("paragraph", 0, cx); return; }
    if (ctrl && alt && !shift && ["1", "2", "3", "4", "5", "6"].includes(k)) {
      cx.stop_propagation();
      this.setBlockStyle("heading", Number(k), cx);
      return;
    }
    if (ctrl && shift && !alt && (k === "7" || k === "&")) { cx.stop_propagation(); this.toggleListBlock("numbered", cx); return; }
    if (ctrl && shift && !alt && (k === "8" || k === "*")) { cx.stop_propagation(); this.toggleListBlock("bullet", cx); return; }
    if (ctrl && shift && !alt && (k === "9" || k === "(")) { cx.stop_propagation(); this.toggleListBlock("check", cx); return; }
    if (ctrl && !shift && !alt && k === "]") { cx.stop_propagation(); this.adjustIndent(1, cx); return; }
    if (ctrl && !shift && !alt && k === "[") { cx.stop_propagation(); this.adjustIndent(-1, cx); return; }

    if (!this.getTargetContext()) return;

    if (ctrl && !shift && !alt && k === "a") { cx.stop_propagation(); this.selectAll(cx); return; }
    if (ctrl && !shift && !alt && (k === "c" || k === "x")) { cx.stop_propagation(); this.copyOrCut(k === "x", cx); return; }
    if (ctrl && !alt && k === "v") {
      cx.stop_propagation();
      cx.spawn(async cx => this.tryPasteImageOrText(cx, shift));
      return;
    }

    const word = ctrl || alt;
    if (k === "left" || k === "right") { cx.stop_propagation(); this.moveHorizontal(k === "left" ? -1 : 1, word, shift, cx); return; }
    if (k === "up" || k === "down") { cx.stop_propagation(); this.moveVertical(k === "up" ? -1 : 1, shift, cx); return; }
    if (k === "home" || k === "end") { cx.stop_propagation(); this.moveLineEdge(k === "end", ctrl, shift, cx); return; }
    if (k === "tab") { cx.stop_propagation(); this.handleTab(shift, cx); return; }
    if (k === "backspace") { cx.stop_propagation(); this.handleBackspace(word, cx); return; }
    if (k === "delete") { cx.stop_propagation(); this.handleDelete(word, cx); return; }
    if (k === "enter") { cx.stop_propagation(); this.handleEnter(shift, cx); return; }

    if (!ctrl && !alt && e.key_char && e.key_char.length > 0 && !/[\x00-\x1f\x7f]/.test(e.key_char)) {
      cx.stop_propagation();
      this.typeText(e.key_char.split(CHIP_CHAR).join(""), cx);
    }
  }

  async openArchivePath(fullPath, on = null, relFile = null, root = null, cx) {
    if (!fullPath || this.busy) return;
    this.busy = true;
    this.errorMsg = null;
    this.showSaveBar = false;
    this.showHistoryMenu = false;
    cx?.notify();
    try {
      const loaded = await loadHnoteArchive({ sourcePath: fullPath, on, token: this.token });
      this.filePath = fullPath;
      this.on = on ?? null;
      this.root = root ?? this.root;
      this.relFile = relFile ?? (this.root && fullPath.startsWith(this.root + "/") ? fullPath.slice(this.root.length + 1) : null);
      this.title = this.fileName().replace(/\.hnote$/i, "") || loaded.title || "note";
      this.blocks = loaded.blocks;
      this.sel = { anchor: this.firstTextPos() ?? makePos(this.blocks[0].id), focus: this.firstTextPos() ?? makePos(this.blocks[0].id) };
      this.applyRestoredDoc(this.currentDoc());
      this.savedSnapshot = serializeSnapshot(this.currentDoc());
      if (this.paneId) run("pane.rename", { pane: this.paneId, name: this.fileName() });

      const bundlePath = loaded.bundlePath;
      await this.enqueueHistory(async () => {
        this.historyStatus = await restoreHistoryFromBundle(this.token, bundlePath, this.currentDoc());
      }, cx);
    } catch (e) {
      this.errorMsg = String(e?.message || e);
    } finally {
      this.busy = false;
      this.publishMeta();
      this.handle.focus();
      cx?.notify();
    }
  }

  triggerSave(cx) {
    if (this.filePath) {
      this.saveToPath(this.filePath, this.on, cx);
      return;
    }
    const baseDir = this.root && !this.on ? this.root : savedDirPath();
    const defaultPath = `${baseDir.replace(/\/+$/, "")}/note.hnote`;
    this.savePathInput.set_value(defaultPath);
    this.showSaveBar = true;
    this.showHistoryMenu = false;
    this.savePathInput.focus();
    cx.notify();
  }

  browseSaveFolder(cx) {
    cx.spawn(async cx => {
      const folder = await pickSaveFolder(pickFolder);
      if (!folder) return;
      const next = `${folder.replace(/\/+$/, "")}/${slugifyTitle(this.title)}.hnote`;
      this.savePathInput.set_value(next);
      this.savePathInput.focus();
      cx.notify();
    });
  }

  confirmSavePath(cx) {
    const raw = (this.savePathInput?.value() ?? "").trim();
    if (!raw) {
      this.errorMsg = "Enter a destination path for the .hnote file.";
      cx.notify();
      return;
    }
    this.saveToPath(raw, this.on, cx);
  }

  saveToPath(targetPath, on, cx) {
    if (this.busy) return;
    this.busy = true;
    this.errorMsg = null;
    this.hasPendingTyping = false;
    this.typingTimerSeq += 1;
    cx.notify();

    const doc = { title: targetPath.split(/[\\/]/).pop().replace(/\.hnote$/i, "") || "note", blocks: this.blocks };
    this.enqueueHistory(async () => {
      try {
        const ck = await commitHistoryCheckpoint(this.token, doc, "Save note");
        this.historyStatus = ck.status;
        const bundleOut = `${stageDirPath(this.token)}/out-history.bundle`;
        const hasBundle = await exportHistoryBundle(this.token, bundleOut);
        const savedPath = await saveHnoteArchive({
          targetPath,
          on,
          doc,
          token: this.token,
          bundlePath: hasBundle ? bundleOut : null,
        });
        this.filePath = savedPath;
        this.title = this.fileName().replace(/\.hnote$/i, "") || "note";
        this.relFile = this.root && savedPath.startsWith(this.root + "/") ? savedPath.slice(this.root.length + 1) : null;
        this.savedSnapshot = serializeSnapshot(this.currentDoc());
        this.showSaveBar = false;
        this.inputFocused = false;
        if (this.paneId) run("pane.rename", { pane: this.paneId, name: this.fileName() });
        this.scheduleAssetPrune();
        if (this.root) {
          const prev = shared("files-search.refresh")?.seq ?? 0;
          setShared("files-search.refresh", { seq: prev + 1, expand: "", root: this.root, on: this.on ?? null });
        }
      } catch (e) {
        this.errorMsg = String(e?.message || e);
      } finally {
        this.busy = false;
        this.publishMeta();
        this.handle.focus();
      }
    }, cx);
  }

  exportDoc() {
    const doc = this.currentDoc();
    if (this.isCollapsed()) return { doc, partial: false };
    const blocks = this.selectedPieces().map(piece => ({
      ...piece,
      id: piece.id ?? makeBlockId(),
      type: piece.type === "inline" ? "paragraph" : piece.type,
    }));
    return { doc: { ...doc, blocks }, partial: true };
  }

  exportPrompt(cx) {
    if (this.busy) return;
    this.busy = true;
    this.errorMsg = null;
    cx.notify();

    cx.spawn(async cx => {
      try {
        const { doc, partial } = this.exportDoc();
        const res = await exportPromptMarkdown({ doc, token: this.token, pathMode: "abs" });
        cx.write_to_clipboard(res.markdown);
        notify({
          title: partial ? "Copied selection as .md" : "Copied .md to clipboard",
          body: res.imageCount > 0
            ? `${res.imageCount} image${res.imageCount === 1 ? "" : "s"} staged in ${res.dir}`
            : "Markdown copied",
          level: "success",
          timeout: 2400,
        });
      } catch (e) {
        this.errorMsg = String(e?.message || e);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  openImageInViewer(img) {
    if (!img?.relPath) return;
    run("tab.new", {
      name: img.caption || img.assetName || "image",
      mod: "file-viewer",
      props: { file: img.relPath, root: appHome(), on: null, tab: null, solo: true },
    });
  }

  toolbarBtn(id, label, tooltip, onClick, t, active = false, disabled = false) {
    return div()
      .id(id)
      .px(6)
      .py(3)
      .rounded(5)
      .flex_none()
      .text_size(11)
      .font_medium()
      .when(disabled, el => el.opacity(0.4).text_color(t.dim))
      .when(!disabled, el =>
        el
          .cursor_pointer()
          .when(active, a => a.bg(t.selected).text_color(t.accent))
          .when(!active, a => a.bg(t.surface).text_color(t.muted))
          .hover(s => s.bg(active ? t.selected : t.hover).text_color(active ? t.accent : t.foreground))
          .on_click(onClick),
      )
      .tooltip(tooltip)
      .child(label);
  }

  renderHeader(t) {
    const dirty = this.isDirty();
    const imgCount = listImageChips(this.blocks).length;
    const ctx = this.getTargetContext();
    const curType = ctx?.block?.type || "paragraph";
    const curLvl = ctx?.block?.level || 0;

    return v_flex()
      .flex_none()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .h(34)
          .flex_none()
          .px(10)
          .gap(6)
          .items_center()
          .child(this.toolbarBtn("rn-undo", "↩", "Undo (Ctrl+Z)", (_e, cx) => this.performUndo(cx), t, false, !this.canUndo()))
          .child(this.toolbarBtn("rn-redo", "↪", "Redo (Ctrl+Y)", (_e, cx) => this.performRedo(cx), t, false, !this.canRedo()))
          .child(this.toolbarBtn("rn-history", `History (${this.historyStatus.totalCommits || 1})`, "Persistent Git history inside .hnote", (_e, cx) => {
            this.showHistoryMenu = !this.showHistoryMenu;
            this.showSaveBar = false;
            cx.notify();
          }, t, this.showHistoryMenu))
          .when(dirty, el =>
            el.child(
              div()
                .id("rn-dirty-save")
                .px(6)
                .py(2)
                .rounded(4)
                .bg(t.blocked + "26")
                .text_size(10.5)
                .font_semibold()
                .text_color(t.blocked)
                .cursor_pointer()
                .tooltip("Unsaved changes — click or press Ctrl+S to save")
                .on_click((_e, cx) => this.triggerSave(cx))
                .child("* Unsaved"),
            ),
          )
          .child(div().flex_1())
          .child(
            div()
              .id("rn-copy-md")
              .px(10)
              .py(3)
              .rounded(6)
              .bg(t.solid)
              .text_size(11.5)
              .font_semibold()
              .text_color(t.solid_foreground)
              .cursor_pointer()
              .hover(s => s.opacity(0.9))
              .tooltip(this.isCollapsed()
                ? `Copy Markdown (${imgCount} image${imgCount === 1 ? "" : "s"} exported to /tmp/herdr-prompts/)`
                : "Copy only the selected content as Markdown (images exported to /tmp/herdr-prompts/)")
              .on_click((_e, cx) => this.exportPrompt(cx))
              .child(this.isCollapsed() ? "Copy .md" : "Copy selection .md"),
          ),
      )
      .child(
        h_flex()
          .h(34)
          .flex_none()
          .px(10)
          .gap(4)
          .items_center()
          .overflow_x_scrollbar()
          .bg(t.surface)
          .border_t(1)
          .border_color(t.border)
          .child(this.toolbarBtn("fmt-p", "P", "Normal text (Ctrl+Alt+0)", (_e, cx) => this.setBlockStyle("paragraph", 0, cx), t, curType === "paragraph"))
          .child(this.toolbarBtn("fmt-h1", "H1", "Heading 1 (Ctrl+Alt+1)", (_e, cx) => this.setBlockStyle("heading", 1, cx), t, curType === "heading" && curLvl === 1))
          .child(this.toolbarBtn("fmt-h2", "H2", "Heading 2 (Ctrl+Alt+2)", (_e, cx) => this.setBlockStyle("heading", 2, cx), t, curType === "heading" && curLvl === 2))
          .child(this.toolbarBtn("fmt-h3", "H3", "Heading 3 (Ctrl+Alt+3)", (_e, cx) => this.setBlockStyle("heading", 3, cx), t, curType === "heading" && curLvl === 3))
          .child(div().w(1).h(16).mx(2).flex_none().bg(t.border))
          .child(this.toolbarBtn("fmt-b", "B", "Bold (Ctrl+B)", (_e, cx) => this.toggleInlineMark("bold", cx), t, this.activeMarks.bold).font_bold())
          .child(this.toolbarBtn("fmt-i", "I", "Italic (Ctrl+I)", (_e, cx) => this.toggleInlineMark("italic", cx), t, this.activeMarks.italic).italic())
          .child(this.toolbarBtn("fmt-u", "U", "Underline (Ctrl+U)", (_e, cx) => this.toggleInlineMark("underline", cx), t, this.activeMarks.underline).underline())
          .child(this.toolbarBtn("fmt-s", "S", "Strikethrough (Alt+Shift+5)", (_e, cx) => this.toggleInlineMark("strike", cx), t, this.activeMarks.strike).line_through())
          .child(this.toolbarBtn("fmt-code", "</>", "Inline code (Ctrl+E)", (_e, cx) => this.toggleInlineMark("code", cx), t, this.activeMarks.code))
          .child(div().w(1).h(16).mx(2).flex_none().bg(t.border))
          .child(this.toolbarBtn("fmt-ul", "• List", "Bulleted list (Ctrl+Shift+8)", (_e, cx) => this.toggleListBlock("bullet", cx), t, curType === "bullet"))
          .child(this.toolbarBtn("fmt-ol", "1. List", "Numbered list (Ctrl+Shift+7)", (_e, cx) => this.toggleListBlock("numbered", cx), t, curType === "numbered"))
          .child(this.toolbarBtn("fmt-chk", "☑ Task", "Checklist (Ctrl+Shift+9)", (_e, cx) => this.toggleListBlock("check", cx), t, curType === "check"))
          .child(this.toolbarBtn("fmt-q", "Quote", "Blockquote", (_e, cx) => this.setBlockStyle("quote", 0, cx), t, curType === "quote"))
          .child(this.toolbarBtn("fmt-cb", "CodeBlk", "Code block", (_e, cx) => this.setBlockStyle("codeblock", 0, cx), t, curType === "codeblock"))
          .child(div().w(1).h(16).mx(2).flex_none().bg(t.border))
          .child(this.toolbarBtn("fmt-lk", "Link", "Insert link (Ctrl+K)", (_e, cx) => this.openLinkBar(cx), t, Boolean(this.activeMarks.link)))
          .child(this.toolbarBtn("fmt-tbl", "Table", "Insert 3×3 table", (_e, cx) => this.insertTableAfter(this.sel.focus.blockId, cx), t))
          .child(this.toolbarBtn("fmt-hr", "—", "Insert divider", (_e, cx) => this.insertDividerAfter(this.sel.focus.blockId, cx), t))
          .child(this.toolbarBtn("fmt-clr", "Clear", "Clear formatting (Ctrl+\\)", (_e, cx) => this.clearInlineFormatting(cx), t))
          .child(div().flex_1())
          .child(this.toolbarBtn("blk-add-img", "+ Image", "Insert image file(s)", (_e, cx) => this.handlePickImages(cx), t))
          .child(this.toolbarBtn("blk-paste-img", "Paste Img", "Paste image from clipboard (Ctrl+V)", (_e, cx) => cx.spawn(async cx => this.tryPasteImageOrText(cx)), t)),
      );
  }

  renderContextBanners(t) {
    return v_flex()
      .flex_none()
      .when(this.showLinkBar, el =>
        el.child(
          h_flex()
            .px(10)
            .py(5)
            .gap(6)
            .items_center()
            .bg(t.surface)
            .border_b(1)
            .border_color(t.border)
            .child(div().text_size(11).text_color(t.muted).child("Link URL:"))
            .child(
              h_flex()
                .flex_1()
                .h(26)
                .px(8)
                .items_center()
                .rounded(5)
                .bg(t.background)
                .border_1()
                .border_color(t.accent)
                .child(Input.new(this.linkInput).flex_1().h_full().text_size(11.5).text_color(t.foreground)),
            )
            .child(this.toolbarBtn("rn-lk-apply", "Apply", "Apply link", (_e, cx) => this.applyLinkUrl(cx), t, true))
            .child(this.toolbarBtn("rn-lk-rm", "Remove", "Remove link", (_e, cx) => this.removeLink(cx), t))
            .child(this.toolbarBtn("rn-lk-cancel", "Cancel", "Cancel (Esc)", (_e, cx) => {
              this.showLinkBar = false;
              this.inputFocused = false;
              this.handle.focus();
              cx.notify();
            }, t)),
        ),
      )
      .when(this.showSaveBar, el =>
        el.child(
          h_flex()
            .px(10)
            .py(6)
            .gap(6)
            .items_center()
            .bg(t.surface)
            .border_b(1)
            .border_color(t.border)
            .child(div().text_size(11).text_color(t.muted).child("Save .hnote:"))
            .child(
              h_flex()
                .flex_1()
                .h(26)
                .px(8)
                .items_center()
                .rounded(5)
                .bg(t.background)
                .border_1()
                .border_color(t.accent)
                .child(Input.new(this.savePathInput).flex_1().h_full().text_size(11.5).text_color(t.foreground)),
            )
            .child(this.toolbarBtn("rn-save-browse", "Folder…", "Pick folder", (_e, cx) => this.browseSaveFolder(cx), t))
            .child(
              div()
                .id("rn-save-confirm")
                .px(8)
                .py(3)
                .rounded(5)
                .bg(t.solid)
                .text_size(11)
                .font_semibold()
                .text_color(t.solid_foreground)
                .cursor_pointer()
                .on_click((_e, cx) => this.confirmSavePath(cx))
                .child("Save"),
            )
            .child(this.toolbarBtn("rn-save-cancel", "Cancel", "Close (Esc)", (_e, cx) => {
              this.showSaveBar = false;
              this.inputFocused = false;
              this.handle.focus();
              cx.notify();
            }, t)),
        ),
      )
      .when(this.showHistoryMenu, el =>
        el.child(
          v_flex()
            .px(10)
            .py(6)
            .gap(4)
            .max_h(210)
            .overflow_y_scrollbar()
            .bg(t.popover ?? t.surface)
            .border_b(1)
            .border_color(t.border)
            .child(
              h_flex()
                .justify_between()
                .items_center()
                .child(div().text_size(11).font_semibold().text_color(t.muted).child("Persistent Git History (.hnote)"))
                .child(this.toolbarBtn("rn-hist-close", "×", "Close", (_e, cx) => { this.showHistoryMenu = false; cx.notify(); }, t)),
            )
            .children(
              this.historyStatus.commits.map((cm, idx) =>
                h_flex()
                  .id(`rn-hist-${idx}`)
                  .px(8)
                  .py(3)
                  .rounded(5)
                  .gap(8)
                  .items_center()
                  .when(cm.isCurrent, a => a.bg(t.selected))
                  .cursor_pointer()
                  .hover(s => s.bg(cm.isCurrent ? t.selected : t.hover))
                  .on_click((_e, cx) => this.jumpToCommit(cm.hash, cx))
                  .child(div().text_size(10.5).font_semibold().text_color(cm.isCurrent ? t.accent : t.dim).child(cm.shortHash))
                  .child(div().text_size(10.5).text_color(t.dim).child(formatCommitTime(cm.at)))
                  .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(cm.message))
                  .when(cm.isCurrent, cur => cur.child(div().text_size(10).text_color(t.accent).child("HEAD"))),
              ),
            ),
        ),
      )
      .when(Boolean(this.errorMsg), el =>
        el.child(
          h_flex()
            .px(10)
            .py(4)
            .gap(8)
            .items_center()
            .bg(t.ansi1 + "20")
            .border_b(1)
            .border_color(t.border)
            .child(div().flex_1().text_size(11).text_color(t.ansi1).child(this.errorMsg))
            .child(this.toolbarBtn("rn-err-close", "×", "Dismiss", (_e, cx) => { this.errorMsg = null; cx.notify(); }, t)),
        ),
      );
  }

  caretBar(fontSize, t) {
    return div().w(2).h(Math.max(14, Math.round(fontSize * 1.2))).bg(t.accent).flex_none();
  }

  renderStyledToken(tok, fontSize, t, forceBold = false, mutedStrike = false) {
    const styleRun = text =>
      div()
        .text_size(fontSize)
        .when(tok.marks.bold || forceBold, el => el.font_bold())
        .when(tok.marks.italic, el => el.italic())
        .when(tok.marks.underline, el => el.underline())
        .when(tok.marks.strike || mutedStrike, el => el.line_through())
        .when(tok.marks.code, el => el.px(4).rounded(3).bg(t.raised).text_color(t.ansi2))
        .when(Boolean(tok.marks.link) && !tok.marks.code, el => el.underline().text_color(t.accent))
        .when(mutedStrike && !tok.marks.code, el => el.text_color(t.dim))
        .when(tok.selected, el => el.bg(t.selection))
        .child(text);

    const showCaret = tok.hasCaret && !this.inputFocused;
    if (!showCaret) return styleRun(tok.text);
    const caret = this.caretBar(fontSize, t);
    if (!tok.text.length) return caret;
    if (tok.caretLocalOffset <= 0) return h_flex().items_center().child(caret).child(styleRun(tok.text));
    if (tok.caretLocalOffset >= tok.text.length) return h_flex().items_center().child(styleRun(tok.text)).child(caret);
    return h_flex()
      .items_center()
      .child(styleRun(tok.text.slice(0, tok.caretLocalOffset)))
      .child(caret)
      .child(styleRun(tok.text.slice(tok.caretLocalOffset)));
  }

  renderChipPreview(chip, ordinal, t) {
    const img = chip.image;
    const dim = fitImageDimensions(img.width, img.height, 420, 260);
    return v_flex()
      .p(10)
      .gap(8)
      .rounded(8)
      .bg(t.popover ?? t.surface)
      .border_1()
      .border_color(t.border)
      .child(
        div()
          .w(dim.w)
          .h(dim.h)
          .rounded(6)
          .overflow_hidden()
          .border_1()
          .border_color(t.border)
          .child(image(img.relPath).w(dim.w).h(dim.h)),
      )
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .justify_between()
          .child(div().text_size(11).font_medium().text_color(t.foreground).child(img.caption || img.assetName || `Image #${ordinal}`))
          .child(div().text_size(10.5).text_color(t.dim).child(`${img.width}×${img.height}${img.sizeBytes ? ` · ${formatBytes(img.sizeBytes)}` : ""}`)),
      )
      .child(div().text_size(10).text_color(t.dim).child("Click to select · Enter to rename · Double-click to open full size"));
  }

  renderChipToken(tok, pos, fontSize, t, ordinals) {
    const chip = tok.chip;
    const ordinal = ordinals.get(chip.id) ?? "?";
    const chipH = Math.max(18, Math.round(fontSize * 1.35));

    if (this.editingCaptionId === chip.id) {
      return h_flex()
        .id(`rn-chip-edit-${chip.id}`)
        .flex_none()
        .w(260)
        .h(chipH + 4)
        .mx(1)
        .px(6)
        .gap(6)
        .items_center()
        .rounded(5)
        .bg(t.background)
        .border_1()
        .border_color(t.accent)
        .child(div().flex_none().text_size(Math.max(10, fontSize - 2)).font_semibold().text_color(t.accent).child(`#${ordinal}:`))
        .child(Input.new(this.captionInput).flex_1().h_full().text_size(Math.max(10.5, fontSize - 1.5)).text_color(t.foreground));
    }

    const trigger = h_flex()
      .id(`rn-chip-${chip.id}`)
      .flex_none()
      .h(chipH)
      .mx(1)
      .px(6)
      .items_center()
      .rounded(5)
      .bg(tok.selected ? t.selection : t.selected)
      .border_1()
      .border_color(t.accent)
      .cursor_pointer()
      .hover(s => s.opacity(0.9))
      .on_mouse_down("left", (e, cx) => this.pointerDown({ ...pos, offset: tok.startOffset }, e, cx, { chip }))
      .on_mouse_move((e, cx) => this.pointerDrag({ ...pos, offset: (e.local_position?.x ?? 0) > (e.bounds?.width || 0) / 2 ? tok.endOffset : tok.startOffset }, e, cx))
      .child(
        div()
          .text_size(Math.max(10, fontSize - 2))
          .font_semibold()
          .text_color(t.accent)
          .child(chipLabel(chip, ordinal)),
      );

    const card = HoverCard.new(`rn-img-hc-${chip.id}`).trigger(trigger).content(this.renderChipPreview(chip, ordinal, t));
    const showCaret = tok.hasCaret && !this.inputFocused;
    if (!showCaret) return card;
    const caret = this.caretBar(fontSize, t);
    return tok.caretLocalOffset <= 0
      ? h_flex().flex_none().items_center().child(caret).child(card)
      : h_flex().flex_none().items_center().child(card).child(caret);
  }

  tokenOffsetFromEvent(tok, e) {
    const w = e.bounds?.width || 0;
    const lx = e.local_position?.x ?? 0;
    const ratio = w > 0 ? Math.max(0, Math.min(1, lx / w)) : 0;
    return tok.startOffset + Math.round(ratio * tok.text.length);
  }

  renderRichRuns(block, runs, fontSize, t, ordinals, { row = 0, col = 0, isCell = false, forceBold = false, mutedStrike = false, placeholder = "" } = {}) {
    const focus = this.sel.focus;
    const hasFocus = focus.blockId === block.id && (!isCell || (focus.row === row && focus.col === col));
    const range = this.containerRange(block, row, col);
    const selStart = range ? range[0] : -1;
    const selEnd = range ? range[1] : -1;
    const caretPos = hasFocus ? focus.offset : -1;
    const lines = segmentRunsByLines(runs, selStart, selEnd, caretPos);
    const lineSpans = splitLines(runsPlainText(runs));
    const totalLen = runsLength(runs);
    const base = makePos(block.id, 0, row, col);
    const minH = Math.round(fontSize * 1.45);

    if (totalLen === 0 && !hasFocus && placeholder) {
      return div()
        .id(`rn-ph-${block.id}-${row}-${col}`)
        .w_full()
        .min_h(minH)
        .cursor_text()
        .text_size(fontSize)
        .text_color(t.dim)
        .when(Boolean(range), el => el.bg(t.selection))
        .on_mouse_down("left", (e, cx) => this.pointerDown(base, e, cx))
        .on_mouse_move((e, cx) => this.pointerDrag(base, e, cx))
        .child(placeholder);
    }

    return v_flex()
      .id(`rn-rr-${block.id}-${row}-${col}`)
      .w_full()
      .min_h(minH)
      .gap(2)
      .cursor_text()
      .on_mouse_down("left", (e, cx) => this.pointerDown({ ...base, offset: totalLen }, e, cx))
      .on_mouse_move((e, cx) => this.pointerDrag({ ...base, offset: totalLen }, e, cx))
      .children(
        lines.map((lineTokens, lIdx) => {
          const lineEnd = { ...base, offset: lineSpans[lIdx]?.end ?? totalLen };
          return h_flex()
            .id(`rn-ln-${block.id}-${row}-${col}-${lIdx}`)
            .w_full()
            .min_h(Math.round(fontSize * 1.35))
            .flex_wrap()
            .items_center()
            .when(!lineTokens.length && Boolean(range) && (lineSpans[lIdx]?.start ?? 0) >= selStart && (lineSpans[lIdx]?.start ?? 0) < selEnd, el => el.child(div().w(6).h(Math.round(fontSize * 1.2)).bg(t.selection)))
            .on_mouse_down("left", (e, cx) => this.pointerDown(lineEnd, e, cx))
            .on_mouse_move((e, cx) => this.pointerDrag(lineEnd, e, cx))
            .children(
              lineTokens.map((tok, tIdx) => {
                if (tok.chip) return this.renderChipToken(tok, base, fontSize, t, ordinals);
                return div()
                  .id(`rn-tk-${block.id}-${row}-${col}-${lIdx}-${tIdx}`)
                  .on_mouse_down("left", (e, cx) => this.pointerDown({ ...base, offset: this.tokenOffsetFromEvent(tok, e) }, e, cx))
                  .on_mouse_move((e, cx) => this.pointerDrag({ ...base, offset: this.tokenOffsetFromEvent(tok, e) }, e, cx))
                  .child(this.renderStyledToken(tok, fontSize, t, forceBold, mutedStrike));
              }),
            );
        }),
      );
  }

  renderTextLikeBlock(block, numberedOrd, t, fontSize, ordinals) {
    const isFocused = this.sel.focus.blockId === block.id;
    const indentPx = (block.indent || 0) * 18;
    const rich = opts => this.renderRichRuns(block, block.children, opts.size ?? fontSize, t, ordinals, opts);
    let bodyEl;

    if (block.type === "heading") {
      const lvl = Math.max(1, Math.min(6, Number(block.level) || 1));
      bodyEl = div()
        .w_full()
        .pb(lvl <= 2 ? 4 : 1)
        .when(lvl <= 2, el => el.border_b(1).border_color(t.border))
        .child(rich({ size: Math.round(fontSize * (HEADING_SCALES[lvl] || 1)), forceBold: true, placeholder: `Heading ${lvl}` }));
    } else if (isListBlock(block)) {
      const marker = block.type === "bullet"
        ? (block.indent % 2 === 1 ? "◦" : "•")
        : block.type === "numbered"
          ? `${numberedOrd}.`
          : (block.checked ? "☑" : "☐");
      bodyEl = h_flex()
        .w_full()
        .pl(indentPx)
        .gap(8)
        .items_start()
        .child(
          div()
            .id(`rn-mk-${block.id}`)
            .w(20)
            .flex_none()
            .text_size(fontSize)
            .text_color(block.type === "check" && block.checked ? t.accent : t.muted)
            .when(block.type === "check", el =>
              el.cursor_pointer().on_click((_e, cx) => {
                this.edit("block", cx, () => { block.checked = !block.checked; }, { message: "Toggle checklist" });
              }),
            )
            .child(marker),
        )
        .child(
          div()
            .flex_1()
            .min_w(0)
            .child(rich({
              mutedStrike: block.type === "check" && Boolean(block.checked),
              placeholder: block.type === "check" ? "Task item…" : "List item…",
            })),
        );
    } else if (block.type === "quote") {
      bodyEl = h_flex()
        .w_full()
        .pl(12)
        .py(4)
        .border_l(3)
        .border_color(t.accent)
        .bg(t.surface)
        .rounded_r(6)
        .text_color(t.muted)
        .child(rich({ placeholder: "Quote…" }));
    } else if (block.type === "codeblock") {
      bodyEl = div()
        .w_full()
        .p(10)
        .rounded(6)
        .bg(t.surface)
        .border_1()
        .border_color(isFocused ? t.accent : t.border)
        .text_color(t.ansi2)
        .child(rich({ size: Math.max(11, fontSize - 1), placeholder: "// code block" }));
    } else {
      bodyEl = rich({ placeholder: this.blocks.length === 1 ? "Type text…" : "" });
    }

    const blockEnd = makePos(block.id, runsLength(block.children));
    return div()
      .id(`rn-blk-${block.id}`)
      .w_full()
      .px(8)
      .py(2)
      .on_mouse_down("left", (e, cx) => this.pointerDown(blockEnd, e, cx))
      .on_mouse_move((e, cx) => this.pointerDrag(blockEnd, e, cx))
      .child(bodyEl);
  }

  renderTableBlock(block, t, fontSize, ordinals) {
    const canDelete = this.blocks.length > 1;
    const rows = block.rows ?? [];
    const colCount = rows[0]?.length || 1;
    const isTableFocused = this.sel.focus.blockId === block.id;
    const inSelection = this.isBlockInsideSelection(block);

    return v_flex()
      .id(`rn-blk-${block.id}`)
      .w_full()
      .p(8)
      .gap(6)
      .rounded(8)
      .bg(inSelection ? t.selection : t.surface)
      .border_1()
      .border_color(isTableFocused ? t.accent : t.border)
      .child(
        h_flex()
          .gap(4)
          .items_center()
          .child(div().text_size(10.5).font_semibold().text_color(t.muted).child(`Table (${rows.length}×${colCount})`))
          .child(div().flex_1())
          .child(this.toolbarBtn(`rn-tr-add-${block.id}`, "+ Row", "Add row", (_e, cx) => this.mutateTable(block, "add-row", cx), t))
          .child(this.toolbarBtn(`rn-tr-del-${block.id}`, "− Row", "Remove row", (_e, cx) => this.mutateTable(block, "del-row", cx), t))
          .child(this.toolbarBtn(`rn-tc-add-${block.id}`, "+ Col", "Add column", (_e, cx) => this.mutateTable(block, "add-col", cx), t))
          .child(this.toolbarBtn(`rn-tc-del-${block.id}`, "− Col", "Remove column", (_e, cx) => this.mutateTable(block, "del-col", cx), t))
          .when(canDelete, el =>
            el.child(this.toolbarBtn(`rn-del-${block.id}`, "×", "Delete table", (_e, cx) => this.deleteBlock(block.id, cx), t)),
          ),
      )
      .child(
        v_flex()
          .w_full()
          .rounded(6)
          .overflow_hidden()
          .border_1()
          .border_color(t.border)
          .children(
            rows.map((row, rIdx) =>
              h_flex()
                .w_full()
                .when(rIdx === 0, el => el.bg(t.raised))
                .when(rIdx > 0, el => el.bg(t.background).border_t(1).border_color(t.border))
                .children(
                  row.map((cellRuns, cIdx) => {
                    const cellFocused = isTableFocused && this.sel.focus.row === rIdx && this.sel.focus.col === cIdx;
                    return div()
                      .id(`rn-cell-${block.id}-${rIdx}-${cIdx}`)
                      .flex_1()
                      .min_w(60)
                      .px(8)
                      .py(5)
                      .when(cIdx > 0, el => el.border_l(1).border_color(t.border))
                      .when(cellFocused, el => el.bg(t.selected))
                      .child(this.renderRichRuns(block, cellRuns, Math.max(11, fontSize - 1), t, ordinals, {
                        row: rIdx,
                        col: cIdx,
                        isCell: true,
                        forceBold: rIdx === 0,
                        placeholder: rIdx === 0 ? `Header ${cIdx + 1}` : "…",
                      }));
                  }),
                ),
            ),
          ),
      );
  }

  renderDividerBlock(block, t) {
    return div()
      .id(`rn-blk-${block.id}`)
      .w_full()
      .py(6)
      .px(8)
      .child(div().w_full().h(this.isBlockInsideSelection(block) ? 3 : 1).bg(this.isBlockInsideSelection(block) ? t.accent : t.border));
  }

  renderWysiwygCanvas(t, fontSize) {
    let numOrd = 0;
    const ordinals = computeChipOrdinals(this.blocks);

    return v_flex()
      .id("rn-edit-scroll")
      .flex_1()
      .min_h(0)
      .overflow_y_scrollbar()
      .p(20)
      .gap(4)
      .on_mouse_down("left", (_e, cx) => {
        this.inputFocused = false;
        this.handle.focus();
        cx.notify();
      })
      .children(
        this.blocks.map(block => {
          if (block.type !== "numbered") numOrd = 0;
          if (block.type === "table") return this.renderTableBlock(block, t, fontSize, ordinals);
          if (block.type === "divider") return this.renderDividerBlock(block, t);
          if (block.type === "numbered") numOrd += 1;
          return this.renderTextLikeBlock(block, numOrd, t, fontSize, ordinals);
        }),
      );
  }

  render(cx) {
    if (!checking()) {
      this.checkSharedOpen(cx, true);
      this.checkSharedCmd(cx, true);
      this.checkHibernation(cx, true);
      this.publishMeta();
    }

    const t = theme();
    const font = settings();
    const fontFamily = font.font_family ?? font.font;
    const baseSize = font.font_size ?? 14;
    const fontSize = Math.max(9, Math.min(28, baseSize + this.fontDelta));

    const body = this.hibernated
      ? div().p(16).text_size(12.5).text_color(t.dim).child("Restoring note…")
      : this.renderWysiwygCanvas(t, fontSize);

    return v_flex()
      .id("rich-notes")
      .size_full()
      .min_h(0)
      .bg(t.background)
      .text_color(t.foreground)
      .when(Boolean(fontFamily), el => el.font_family(fontFamily))
      .track_focus(this.handle)
      .on_drop((e, cx) => this.handleDropFiles(e?.paths, cx))
      .on_key_down((e, cx) => this.handleCanvasKeyDown(e, cx))
      .on_window_mouse_up("left", () => { this.drag = null; })
      .child(this.renderHeader(t))
      .child(this.renderContextBanners(t))
      .child(body);
  }
}
