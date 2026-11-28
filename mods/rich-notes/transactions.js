export const MAX_UNDO_ENTRIES = 200;
export const MAX_UNDO_BYTES = 4 * 1024 * 1024;
export const COALESCE_MS = 500;

const COALESCABLE_KINDS = new Set(["type", "delete"]);

function cloneSelection(sel) {
  return sel ? { anchor: { ...sel.anchor }, focus: { ...sel.focus } } : null;
}

function entryBytes(entry) {
  return entry.snapshot.length * 2;
}

export class UndoStack {
  constructor() {
    this.undo = [];
    this.redo = [];
    this.bytes = 0;
    this.sealed = true;
    this.pending = null;
    this.onEvict = null;
  }

  clear() {
    this.undo = [];
    this.redo = [];
    this.bytes = 0;
    this.sealed = true;
  }

  seal() {
    this.sealed = true;
  }

  canUndo() {
    return this.undo.length > 0;
  }

  canRedo() {
    return this.redo.length > 0;
  }

  begin(kind, blocks, sel, now = Date.now()) {
    const top = this.undo[this.undo.length - 1];
    const canMerge = top
      && !this.sealed
      && COALESCABLE_KINDS.has(kind)
      && top.kind === kind
      && now - top.at < COALESCE_MS;
    this.pendingRedo = this.redo;
    this.redo = [];
    this.sealed = false;
    if (canMerge) {
      top.at = now;
      this.pending = null;
      return;
    }
    const entry = { kind, at: now, snapshot: JSON.stringify(blocks), selBefore: cloneSelection(sel), selAfter: null };
    this.pending = entry;
    this.undo.push(entry);
    this.bytes += entryBytes(entry);
    this.evict();
  }

  cancel() {
    const entry = this.pending;
    this.pending = null;
    if (this.pendingRedo?.length) this.redo = this.pendingRedo;
    this.pendingRedo = null;
    if (!entry || this.undo[this.undo.length - 1] !== entry) return;
    this.undo.pop();
    this.bytes -= entryBytes(entry);
    this.sealed = true;
  }

  end(sel, { sealAfter = false } = {}) {
    this.pending = null;
    this.pendingRedo = null;
    const top = this.undo[this.undo.length - 1];
    if (top) {
      top.selAfter = cloneSelection(sel);
      top.at = Date.now();
    }
    if (sealAfter || !top || !COALESCABLE_KINDS.has(top.kind)) this.sealed = true;
  }

  popUndo(blocks, sel) {
    const entry = this.undo.pop();
    if (!entry) return null;
    this.bytes -= entryBytes(entry);
    const redoEntry = { kind: entry.kind, at: Date.now(), snapshot: JSON.stringify(blocks), selBefore: entry.selBefore, selAfter: cloneSelection(sel) };
    this.redo.push(redoEntry);
    this.bytes += entryBytes(redoEntry);
    this.sealed = true;
    this.evict();
    return { blocks: JSON.parse(entry.snapshot), sel: cloneSelection(entry.selBefore) };
  }

  popRedo(blocks, sel) {
    const entry = this.redo.pop();
    if (!entry) return null;
    this.bytes -= entryBytes(entry);
    const undoEntry = { kind: entry.kind, at: Date.now(), snapshot: JSON.stringify(blocks), selBefore: cloneSelection(sel), selAfter: entry.selAfter };
    this.undo.push(undoEntry);
    this.bytes += entryBytes(undoEntry);
    this.sealed = true;
    this.evict();
    return { blocks: JSON.parse(entry.snapshot), sel: cloneSelection(entry.selAfter) };
  }

  evict() {
    let evicted = false;
    while (this.undo.length + this.redo.length > MAX_UNDO_ENTRIES || (this.bytes > MAX_UNDO_BYTES && this.undo.length > 1)) {
      const old = this.undo.shift() ?? this.redo.shift();
      if (!old) break;
      this.bytes -= entryBytes(old);
      evicted = true;
    }
    if (evicted) this.onEvict?.();
  }

  referencedStagedNames(into = new Set()) {
    const re = /"stagedName":"([^"\\/]+)"/g;
    for (const entry of [...this.undo, ...this.redo]) {
      let m;
      re.lastIndex = 0;
      while ((m = re.exec(entry.snapshot)) !== null) into.add(m[1]);
    }
    return into;
  }
}
