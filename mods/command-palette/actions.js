import {
  spaces,
  panes,
  focused,
  commands,
  keys,
  exec,
  run,
  appHome,
  home,
  readTextFile,
  writeTextFile,
  shared,
  setShared,
  notify,
} from "herdr";

export const MAX_ALIASES = 100;
export const MAX_RECENT = 10;

export function aliasesFilePath() {
  return `${appHome()}/command-aliases.json`;
}

export function getActiveLocation() {
  const space = spaces().find(s => s.active);
  const f = focused();
  const sameSpaceFocus = f?.space === space?.id ? f : null;
  const allPanes = panes();
  const activeTabId = sameSpaceFocus?.tab ?? space?.tabs?.find(t => t.active)?.id ?? null;
  const pane = sameSpaceFocus?.pane
    ? allPanes.find(p => p.pane === sameSpaceFocus.pane)
    : (activeTabId ? allPanes.find(p => p.tab === activeTabId && p.focused) ?? allPanes.find(p => p.tab === activeTabId) : null);
  const viewerRoot = pane?.mod === "file-viewer" ? shared("file-viewer.meta")?.[pane.pane]?.root : null;
  const changesRoot = pane?.mod === "changes-history" ? shared("changes.pane.meta")?.[pane.pane]?.root : null;
  const modRoot = viewerRoot || changesRoot;
  const fallbackTermPane = pane && !pane.cwd && activeTabId
    ? allPanes.find(p => p.tab === activeTabId && p.cwd)
    : null;
  const spaceTabIds = new Set((space?.tabs ?? []).map(t => t.id));
  const spaceTermPane = !pane?.cwd && !modRoot && !fallbackTermPane?.cwd
    ? allPanes.find(p => spaceTabIds.has(p.tab) && p.cwd)
    : null;
  const sameSpaceFocusedCwd = sameSpaceFocus?.cwd ?? null;
  const on = sameSpaceFocus && sameSpaceFocus.pane === null
    ? (sameSpaceFocus.terminal?.includes("/") ? sameSpaceFocus.terminal.split("/")[0] : null)
    : space?.machine ?? null;
  const cwd = pane?.cwd || modRoot || fallbackTermPane?.cwd || spaceTermPane?.cwd || space?.folder || sameSpaceFocusedCwd || "";
  return { cwd, on, space: space?.id ?? null };
}

export function normalizeAlias(item) {
  if (!item || typeof item !== "object") return null;
  const name = String(item.name ?? "").trim();
  const command = String(item.command ?? "").trim();
  if (!name || !command) return null;
  const place = item.place === "right" || item.place === "down" ? item.place : "tab";
  return {
    name,
    command,
    description: String(item.description ?? "").trim(),
    place,
    keepOpen: item.keepOpen !== false,
  };
}

export async function loadAliases() {
  const path = aliasesFilePath();
  const raw = await readTextFile(path).catch(() => null);
  if (!raw) return { aliases: [], raw: null, error: null };
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.aliases)
        ? parsed.aliases
        : [];
    const aliases = list.map(normalizeAlias).filter(Boolean).slice(0, MAX_ALIASES);
    return { aliases, raw, error: null };
  } catch (e) {
    return { aliases: [], raw, error: `Invalid JSON in command-aliases.json: ${e.message || e}` };
  }
}

export async function saveAliases(aliases, expectedRaw) {
  const bounded = aliases.map(normalizeAlias).filter(Boolean).slice(0, MAX_ALIASES);
  const text = JSON.stringify({ aliases: bounded }, null, 2) + "\n";
  await writeTextFile(aliasesFilePath(), text, expectedRaw);
  return { aliases: bounded, raw: text };
}

export function pushRecentCommand(command) {
  const trimmed = String(command ?? "").trim();
  if (!trimmed) return;
  const prev = Array.isArray(shared("command-palette.recent")) ? shared("command-palette.recent") : [];
  const next = [trimmed, ...prev.filter(c => c !== trimmed)].slice(0, MAX_RECENT);
  setShared("command-palette.recent", next);
}

export function validateRelativePath(raw) {
  const cleaned = String(raw ?? "").trim().replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleaned) return { ok: false, error: "Name cannot be empty." };
  if (/[\0\r\n]/.test(cleaned)) return { ok: false, error: "Invalid control characters in path." };
  const parts = cleaned.split("/").filter(Boolean);
  if (!parts.length) return { ok: false, error: "Name cannot be empty." };
  if (parts.some(p => p === "." || p === "..")) {
    return { ok: false, error: "Path cannot contain '.' or '..' segments." };
  }
  return { ok: true, relPath: parts.join("/"), parts };
}

const INIT_HNOTE_PY = `
import json, os, sys, time, zipfile
target, title = sys.argv[1], sys.argv[2]
if os.path.exists(target):
    print("File already exists", file=sys.stderr)
    raise SystemExit(2)
parent = os.path.dirname(target)
if parent:
    os.makedirs(parent, exist_ok=True)
doc = {"version": 2, "title": title, "blocks": [{"id": "b-init-1", "type": "paragraph", "runs": []}]}
meta = {"version": 2, "title": title, "updatedAt": int(time.time() * 1000)}
with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("note.md", b"")
    zf.writestr("doc.json", json.dumps(doc, ensure_ascii=False, indent=2).encode("utf-8"))
    zf.writestr("meta.json", json.dumps(meta, ensure_ascii=False, indent=2).encode("utf-8"))
`;

export async function createFsEntry({ root, on, baseDir, rawPath, isDir, isHnote = false }) {
  if (!root) return { ok: false, error: "No active folder in current space." };
  const validated = validateRelativePath(rawPath);
  if (!validated.ok) return validated;

  const prefix = String(baseDir ?? "").trim().replace(/^\/+/, "").replace(/\/+$/, "");
  const relPath = prefix ? `${prefix}/${validated.relPath}` : validated.relPath;
  const absPath = `${root.replace(/\/+$/, "")}/${relPath}`;
  const parentRel = relPath.includes("/") ? relPath.slice(0, relPath.lastIndexOf("/")) : "";
  const name = relPath.split("/").pop() || relPath;

  let res;
  if (!isDir && (isHnote || relPath.toLowerCase().endsWith(".hnote"))) {
    const title = name.replace(/\.hnote$/i, "") || "Untitled";
    res = await exec("python3", ["-c", INIT_HNOTE_PY, absPath, title], { cwd: root, on: on ?? null, timeout: 8000 });
  } else {
    const script = isDir
      ? 'if [ -e "$1" ]; then echo "Path already exists" >&2; exit 2; fi; mkdir -p -- "$1"'
      : 'if [ -e "$1" ]; then echo "File already exists" >&2; exit 2; fi; mkdir -p -- "$(dirname "$1")"; : > "$1"';
    res = await exec("sh", ["-c", script, "_", absPath], { cwd: root, on: on ?? null, timeout: 8000 });
  }
  if (res.code !== 0) {
    return { ok: false, error: (res.stderr || res.stdout || "Could not create entry").trim() };
  }

  const prev = shared("files-search.refresh")?.seq ?? 0;
  setShared("files-search.refresh", { seq: prev + 1, expand: parentRel, root, on: on ?? null });

  return {
    ok: true,
    relPath,
    absPath,
    parentRel,
    name,
  };
}

export function openInFileViewer({ relPath, root, on, name }) {
  const isHnote = relPath.toLowerCase().endsWith(".hnote");
  const targetMod = isHnote ? "rich-notes" : "file-viewer";
  const openKey = isHnote ? "rich-notes.open" : "file-viewer.open";
  const metaKey = isHnote ? "rich-notes.meta" : "file-viewer.meta";
  const editorMode = Boolean(shared("editor.mode")?.enabled);
  const activeSpace = spaces().find(s => s.active);
  const f = focused();
  const sameSpaceFocus = f?.space === activeSpace?.id ? f : null;
  const tabId = sameSpaceFocus?.tab ?? activeSpace?.tabs?.find(t => t.active)?.id ?? null;
  const focusedPaneId = sameSpaceFocus?.pane ?? null;
  const payload = {
    file: relPath,
    root,
    on: on ?? null,
    tab: tabId,
    ...(isHnote ? {} : { line: null, col: null, matchLen: null, editFirst: editorMode }),
  };
  const allPanes = panes();
  const tabPanes = tabId ? allPanes.filter(p => p.tab === tabId) : [];
  const existing = tabPanes.find(p => p.pane === focusedPaneId && p.mod === targetMod) ?? tabPanes.find(p => p.mod === targetMod);
  const meta = shared(metaKey) ?? {};

  if (existing && !meta[existing.pane]?.dirty) {
    const prevSeq = shared(openKey)?.seq ?? 0;
    setShared(openKey, { ...payload, pane: existing.pane, replace: true, seq: prevSeq + 1 });
    run("pane.focus", { pane: existing.pane });
    run("pane.rename", { pane: existing.pane, name });
    if (tabPanes.length === 1) run("tab.rename", { id: tabId, name });
    return;
  }

  if (existing && meta[existing.pane]?.dirty) {
    run("tab.new", { name, mod: targetMod, props: { ...payload, tab: null, solo: true } });
    return;
  }

  const res = run("pane.split", { direction: "right", mod: targetMod, props: payload });
  if (res?.pane) run("pane.rename", { pane: res.pane, name });
}

const PASTED_PATH = /^(?:file:\/\/|~\/|\/|\.{1,2}\/)/;

export function parsePastedPath(raw, root) {
  let text = String(raw ?? "").trim().replace(/^(['"])(.*)\1$/, "$2");
  if (!text || /[\0\r\n]/.test(text) || !PASTED_PATH.test(text)) return null;
  if (text.startsWith("file://")) {
    try { text = decodeURIComponent(text.slice(7)); } catch { return null; }
  }
  if (text.startsWith("~/")) text = `${home().replace(/\/+$/, "")}/${text.slice(2)}`;
  else if (!text.startsWith("/")) {
    if (!root) return null;
    text = `${root.replace(/\/+$/, "")}/${text}`;
  }
  const parts = [];
  for (const seg of text.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.length ? `/${parts.join("/")}` : null;
}

const STAT_SCRIPT = 'if [ -d "$1" ]; then echo dir; elif [ -f "$1" ]; then echo file; fi';

export async function resolvePastedPath(raw, { root, on }) {
  const abs = parsePastedPath(raw, root);
  if (!abs) return null;
  const res = await exec("sh", ["-c", STAT_SCRIPT, "_", abs], { cwd: root || undefined, on: on ?? null, timeout: 3000 });
  const kind = String(res.stdout ?? "").trim();
  if (res.code !== 0 || (kind !== "file" && kind !== "dir")) return null;
  if (kind === "dir" && on) return null;
  const idx = abs.lastIndexOf("/");
  const name = abs.slice(idx + 1) || abs;
  return { abs, kind, name, dir: idx > 0 ? abs.slice(0, idx) : "/" };
}

export function openPastedPath(hit, { root, on }) {
  if (hit.kind === "dir") {
    run("terminal.open", { folder: hit.abs, place: "tab", name: hit.name });
    return;
  }
  const base = String(root ?? "").replace(/\/+$/, "");
  const inside = Boolean(base) && (hit.dir === base || hit.dir.startsWith(`${base}/`));
  if (inside) {
    openInFileViewer({ relPath: hit.abs.slice(base.length + 1), root, on, name: hit.name });
    return;
  }
  const isHnote = hit.name.toLowerCase().endsWith(".hnote");
  const mod = isHnote ? "rich-notes" : "file-viewer";
  const res = run("tab.new", {
    name: hit.name,
    mod,
    props: { file: hit.name, root: hit.dir, on: on ?? null, tab: null, solo: true },
  });
  if (res?.pane) run("pane.rename", { pane: res.pane, name: hit.name });
}

export function runCommandInTerminal({ command, folder, place = "tab", name, keepOpen = true }) {
  const trimmed = String(command ?? "").trim();
  if (!trimmed) return;
  pushRecentCommand(trimmed);
  const argv = keepOpen
    ? ["sh", "-c", 'sh -lc "$1"; printf "\\n"; exec "${SHELL:-sh}" -i', "_", trimmed]
    : ["sh", "-lc", trimmed];
  run("terminal.open", {
    argv,
    ...(folder ? { folder } : {}),
    place,
    name: name || trimmed.slice(0, 28),
  });
}

export function openAliasesInViewer() {
  const root = appHome();
  const name = "command-aliases.json";
  const res = run("tab.new", {
    name,
    mod: "file-viewer",
    props: { file: name, root, on: null, tab: null, solo: true },
  });
  if (res?.pane) run("pane.rename", { pane: res.pane, name });
  else notify({ title: "Aliases file", body: aliasesFilePath(), timeout: 2500 });
}

function buildKeyMap() {
  const map = new Map();
  for (const b of keys() ?? []) {
    if (!b?.action || !b?.keys) continue;
    if (b.section === "global" || !map.has(b.action)) {
      map.set(b.action, b.keys);
    }
  }
  return map;
}

const CLEAN_TITLE = /^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u;
const PATH_LIKE = /^[~/]|^[A-Za-z]:\\/;

function cleanTitle(value) {
  return (value ?? "").replace(CLEAN_TITLE, "").replace(/^\[ [!.] \] /, "").trim();
}

function resolveTabLabel(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : (prog ?? `Tab ${tab.index}`);
  if (!lead?.program?.agent) return base;
  const live = cleanTitle(lead.title);
  const rawWithoutGlyph = (lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, "");
  const isPath = PATH_LIKE.test(rawWithoutGlyph);
  const isTelling = live && live !== lead.terminal && live !== prog && !isPath && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && isTelling ? live : base;
}

function folderTail(path) {
  if (!path) return "";
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.split("/").pop() || trimmed;
}

export function buildSwitchItems() {
  const allSpaces = spaces() ?? [];
  const allPanes = panes() ?? [];
  const mru = Array.isArray(shared("switcher.mru")) ? shared("switcher.mru") : [];

  const tabRank = new Map();
  const spaceRank = new Map();
  mru.forEach((entry, idx) => {
    if (!entry?.space || !entry?.tab) return;
    const key = `${entry.space}::${entry.tab}`;
    if (!tabRank.has(key)) tabRank.set(key, idx);
    if (!spaceRank.has(entry.space)) spaceRank.set(entry.space, idx);
  });

  const panesByTab = new Map();
  for (const pane of allPanes) {
    if (!pane?.tab) continue;
    let list = panesByTab.get(pane.tab);
    if (!list) {
      list = [];
      panesByTab.set(pane.tab, list);
    }
    list.push(pane);
  }

  const items = [];
  for (const space of allSpaces) {
    const tabs = space.tabs ?? [];
    const sRank = spaceRank.has(space.id) ? spaceRank.get(space.id) : Infinity;

    for (const tab of tabs) {
      const tabPanes = panesByTab.get(tab.id) ?? [];
      const lead = tabPanes.find(p => p.program?.agent) ?? tabPanes[0] ?? null;
      const title = resolveTabLabel(tab, lead);
      const progName = lead?.program?.name ?? "";
      const cwdName = folderTail(lead?.cwd);
      const subParts = [space.name];
      if (space.machine) subParts.push(space.machine);
      if (progName && progName.toLowerCase() !== title.toLowerCase()) subParts.push(progName);
      if (tab.panes > 1) subParts.push(`${tab.panes} panes`);
      if (cwdName && cwdName.toLowerCase() !== space.name.toLowerCase()) subParts.push(cwdName);

      const isCurrent = Boolean(space.active && tab.active);
      const key = `${space.id}::${tab.id}`;
      const rank = tabRank.has(key) ? tabRank.get(key) : Infinity;

      items.push({
        id: `switch-tab:${space.id}:${tab.id}`,
        kind: "switch-tab",
        group: "Tab",
        title,
        subtitle: subParts.join(" · "),
        words: `${space.name} ${space.branch || ""} ${space.folder || ""} ${space.machine || ""} ${tab.name} ${title} ${progName} ${lead?.title || ""} ${lead?.cwd || ""} tab`,
        shortcut: isCurrent ? "Current" : (space.active ? `Tab ${tab.index}` : `S${space.index}·T${tab.index}`),
        spaceId: space.id,
        tabId: tab.id,
        status: tab.status ?? null,
        isCurrent,
        mruRank: rank,
        order: space.index * 1000 + tab.index,
      });
    }

    const tabCount = tabs.length;
    const spaceSubParts = [`${tabCount} ${tabCount === 1 ? "tab" : "tabs"}`];
    if (space.branch) spaceSubParts.push(space.branch);
    if (space.machine) spaceSubParts.push(space.machine);
    const tail = folderTail(space.folder);
    if (tail && tail.toLowerCase() !== space.name.toLowerCase()) spaceSubParts.push(tail);

    items.push({
      id: `switch-space:${space.id}`,
      kind: "switch-space",
      group: "Space",
      title: space.name,
      subtitle: spaceSubParts.join(" · "),
      words: `${space.name} ${space.branch || ""} ${space.folder || ""} ${space.machine || ""} space`,
      shortcut: space.active ? "Current" : `Space ${space.index}`,
      spaceId: space.id,
      tabId: null,
      status: space.status ?? null,
      isCurrent: Boolean(space.active),
      mruRank: sRank,
      order: space.index * 1000 + 999,
    });
  }

  items.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? 1 : -1;
    if (a.mruRank !== b.mruRank) return a.mruRank - b.mruRank;
    if (a.kind !== b.kind) return a.kind === "switch-tab" ? -1 : 1;
    return a.order - b.order;
  });

  const firstMru = items.find(item => !item.isCurrent && item.mruRank < Infinity);
  if (firstMru) {
    firstMru.shortcut = "Last";
    firstMru.isLast = true;
  }

  return items;
}

export function switchToTarget(item) {
  if (!item?.spaceId) return;
  if (item.kind === "switch-space") {
    run("space.select", { id: item.spaceId });
    return;
  }
  if (item.kind === "switch-tab" && item.tabId) {
    const targetSpace = (spaces() ?? []).find(s => s.id === item.spaceId);
    if (targetSpace && !targetSpace.active) {
      run("space.select", { id: item.spaceId });
    }
    run("tab.select", { id: item.tabId });
  }
}

const CUSTOM_COMMANDS = [
  {
    id: "custom:toggle-gemini-panel",
    group: "Gemini",
    title: "Toggle Gemini Panel",
    subtitle: "Open or hide the native Gemini Web chat panel (Chrome profile cookies)",
    words: "gemini web ai chat chrome cookies assistant ctrl-shift-g",
    shortcutKey: "tabs-custom.toggle_gemini_panel",
    action: { kind: "run", command: "tabs-custom.toggle_gemini_panel" },
  },
  {
    id: "custom:toggle-editor-mode",
    group: "Editor",
    title: "Toggle Editor Mode (VS Code layout)",
    subtitle: "Sticky left Explorer, rail sidebar, open files in tabs, Raw-first editing",
    words: "editor mode vscode files sticky tabs raw ctrl-shift-e",
    shortcutKey: "tabs-custom.toggle_editor_mode",
    action: { kind: "run", command: "tabs-custom.toggle_editor_mode" },
  },
  {
    id: "custom:switch-space-tab",
    group: "Switch",
    title: "Switch Space / Tab (@)",
    subtitle: "Jump between open spaces and tabs in recent (Alt-Tab) order",
    words: "switch space tab alt-tab jump window workspace @",
    action: { kind: "enter-switcher" },
  },
  {
    id: "custom:web",
    group: "Web",
    title: "Open Web Launcher",
    subtitle: "Launch Chrome profile, Clean session, or active HTTP port",
    words: "web browser chrome url link port",
    action: { kind: "mod.open", name: "web-launcher" },
  },
  {
    id: "custom:create-file",
    group: "Files",
    title: "Create File",
    subtitle: "Create a new file in the active folder (supports nested paths)",
    words: "new file create touch add",
    action: { kind: "switch-mode", mode: "create-file" },
  },
  {
    id: "custom:create-folder",
    group: "Files",
    title: "Create Folder",
    subtitle: "Create a new folder in the active directory",
    words: "new folder directory mkdir create add",
    action: { kind: "switch-mode", mode: "create-folder" },
  },
  {
    id: "custom:rich-notes",
    group: "Notes",
    title: "New Rich Note / Prompt",
    subtitle: "Open the Rich Text + Images editor (.hnote & .md prompt export)",
    words: "note rich text prompt image markdown hnote editor ctrl-shift-m",
    shortcutKey: "tabs-custom.open_notes",
    action: { kind: "run", command: "tabs-custom.open_notes" },
  },
  {
    id: "custom:search-global",
    group: "Search",
    title: "Search in Spaces / Paths",
    subtitle: "Search text or files across several spaces and folders at once",
    words: "search find grep global multiple spaces folders paths ctrl-shift-f",
    shortcutKey: "tabs-custom.open_search",
    action: { kind: "run", command: "tabs-custom.open_search" },
  },
  {
    id: "custom:run-command",
    group: "Terminal",
    title: "Run Command (> )",
    subtitle: "Execute a shell command or saved alias in a new terminal",
    words: "run exec shell terminal alias >",
    action: { kind: "enter-runner" },
  },
  {
    id: "custom:edit-aliases",
    group: "Terminal",
    title: "Edit Command Aliases (command-aliases.json)",
    subtitle: "Open the configurable aliases JSON file in file-viewer",
    words: "aliases commands json config settings",
    action: { kind: "edit-aliases" },
  },
  {
    id: "custom:close-tab",
    group: "Tab",
    title: "Close tab (save to history)",
    subtitle: "Close current tab and save it for Ctrl+Shift+T",
    words: "close tab ctrl-w",
    shortcutKey: "pane-custom.close_tab",
    action: { kind: "run", command: "pane-custom.close_tab" },
  },
  {
    id: "custom:reopen-tab",
    group: "Tab",
    title: "Reopen closed tab",
    subtitle: "Restore the most recently closed tab",
    words: "reopen restore undo tab ctrl-shift-t",
    shortcutKey: "pane-custom.reopen_tab",
    action: { kind: "run", command: "pane-custom.reopen_tab" },
  },
  {
    id: "custom:native-palette",
    group: "App",
    title: "Open Native Herdr Palette",
    subtitle: "Fallback to Herdr built-in app.palette",
    words: "native built-in palette",
    action: { kind: "run", command: "app.palette" },
  },
];

function groupForCommand(name) {
  const prefix = name.split(".")[0] || "App";
  return prefix.charAt(0).toUpperCase() + prefix.slice(1);
}

export function buildCommandList() {
  const keyMap = buildKeyMap();
  const custom = CUSTOM_COMMANDS.map(c => ({
    ...c,
    shortcut: c.shortcutKey ? keyMap.get(c.shortcutKey) ?? "" : "",
  }));

  const native = (commands() ?? [])
    .filter(c => {
      if (!c?.name || c.name === "app.palette") return false;
      const hasRequired = (c.args ?? []).some(a => a.required);
      return !hasRequired;
    })
    .map(c => ({
      id: `cmd:${c.name}`,
      group: groupForCommand(c.name),
      title: c.name,
      subtitle: c.about || "",
      words: `${c.name} ${c.about || ""}`,
      shortcut: keyMap.get(c.name) ?? "",
      action: { kind: "run", command: c.name },
    }));

  return [...custom, ...native];
}
