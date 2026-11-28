import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Input, InputState } from "gpui-base";
import { spaces, panes, exec, shared, setShared, closeOverlay, checking } from "herdr";
import { searchContent, searchFiles, MAX_MATCHES, MAX_FILE_RESULTS } from "./search.js";
import { fileIcon, releaseIconCache } from "./material-icons.js";
import { openFile } from "./open-file.js";

const DEBOUNCE_MS = 180;
const MAX_CONCURRENT_ROOTS = 3;
const MAX_EXTRA_PATHS = 8;
const SCOPE_KEY = "search.scope";
const OVERLAY_KEY = "search.overlay";

const RESOLVE_DIR_SCRIPT = 'case "$1" in "~") p="$HOME";; "~/"*) p="$HOME/${1#"~/"}";; *) p="$1";; esac; cd -- "$p" 2>/dev/null && pwd -P';

const BROAD_ROOT = /^(\/|\/root|\/home\/[^/]+|\/Users\/[^/]+)$/;

const baseName = (path) => path.split("/").filter(Boolean).pop() || path;
const rootKey = (cwd, on) => `${on ?? ""}|${cwd}`;

function spaceCwd(space, allPanes) {
  const tabIds = new Set((space.tabs ?? []).map(t => t.id));
  const own = allPanes.filter(p => tabIds.has(p.tab) && p.cwd);
  const activeTab = space.tabs?.find(t => t.active)?.id;
  const best = own.find(p => p.focused && p.tab === activeTab) ?? own.find(p => p.tab === activeTab) ?? own[0];
  return best?.cwd || space.folder || null;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function collapseNestedRoots(roots) {
  return roots.filter(root =>
    !roots.some(other =>
      other !== root
      && (other.on ?? null) === (root.on ?? null)
      && root.cwd.startsWith(other.cwd === "/" ? "/" : `${other.cwd}/`),
    ),
  );
}

export class SearchDialog {
  constructor(overlayId) {
    this.overlayId = overlayId;
    this.closedSeq = 0;
  }

  init(cx) {
    const saved = shared(SCOPE_KEY) ?? {};
    const activeSpace = spaces().find(s => s.active);
    const knownIds = new Set(spaces().map(s => s.id));
    const savedSpaces = (saved.spaces ?? []).filter(id => knownIds.has(id));

    this.selectedSpaces = new Set(savedSpaces.length ? savedSpaces : activeSpace ? [activeSpace.id] : []);
    this.paths = (saved.paths ?? []).slice(0, MAX_EXTRA_PATHS);
    this.selectedPaths = new Set(this.paths);
    this.pathError = null;

    this.query = "";
    this.mode = "content";
    this.caseSensitive = false;
    this.wholeWord = false;
    this.useRegex = false;
    this.useDefaultExcludes = true;
    this.showFilters = false;
    this.includeGlob = "";
    this.excludeGlob = "";

    this.seq = 0;
    this.searching = false;
    this.groups = [];
    this.totalMatches = 0;
    this.files = [];
    this.limited = false;
    this.rootErrors = [];
    this.collapsed = new Set();

    this.searchInput = InputState.new({ placeholder: "Search in selected spaces and paths…" });
    this.searchInput.on("change", (_e, cx) => {
      this.query = this.searchInput.value();
      this.scheduleSearch(cx);
      cx.notify();
    });
    this.searchInput.on("submit", (_e, cx) => this.scheduleSearch(cx, true));

    this.pathInput = InputState.new({ placeholder: "Add folder path (~/projects/app)…" });
    this.pathInput.on("change", (_e, cx) => {
      if (!this.pathError) return;
      this.pathError = null;
      cx.notify();
    });
    this.pathInput.on("submit", (_e, cx) => this.addPath(cx));

    this.includeInput = InputState.new({ placeholder: "Include: *.ts, src/**" });
    this.includeInput.on("change", (_e, cx) => {
      this.includeGlob = this.includeInput.value();
      this.scheduleSearch(cx);
    });
    this.excludeInput = InputState.new({ placeholder: "Extra exclude: *.test.ts, docs" });
    this.excludeInput.on("change", (_e, cx) => {
      this.excludeGlob = this.excludeInput.value();
      this.scheduleSearch(cx);
    });

    if (checking()) return;
    if (this.overlayId) setShared(OVERLAY_KEY, this.overlayId);
    cx.timer.after(120, () => this.searchInput?.focus());
  }

  close() {
    if (this.overlayId && shared(OVERLAY_KEY) === this.overlayId) {
      setShared(OVERLAY_KEY, null);
    }
    this.seq++;
    this.closedSeq++;
    this.groups = [];
    this.files = [];
    this.collapsed = new Set();
    this.selectedSpaces = new Set();
    this.selectedPaths = new Set();
    this.paths = [];
    releaseIconCache();
    this.searchInput?.release();
    this.pathInput?.release();
    this.includeInput?.release();
    this.excludeInput?.release();
    this.searchInput = this.pathInput = this.includeInput = this.excludeInput = null;
  }

  dismiss() {
    if (this.overlayId) closeOverlay(this.overlayId);
  }

  persistScope() {
    setShared(SCOPE_KEY, { spaces: [...this.selectedSpaces], paths: this.paths });
  }

  spaceRoots() {
    const allPanes = panes();
    return spaces()
      .filter(s => this.selectedSpaces.has(s.id))
      .map(s => ({ cwd: spaceCwd(s, allPanes), on: s.machine ?? null, label: s.name }))
      .filter(r => r.cwd);
  }

  pathRoots() {
    return this.paths
      .filter(p => this.selectedPaths.has(p))
      .map(p => ({ cwd: p, on: null, label: baseName(p) }));
  }

  uniqueRoots() {
    const unique = new Map();
    for (const root of [...this.spaceRoots(), ...this.pathRoots()]) {
      const key = rootKey(root.cwd, root.on);
      if (!unique.has(key)) unique.set(key, { ...root, key });
    }
    return [...unique.values()];
  }

  activeRoots() {
    return collapseNestedRoots(this.uniqueRoots().filter(r => !BROAD_ROOT.test(r.cwd)));
  }

  skippedMessages() {
    return this.uniqueRoots()
      .filter(r => BROAD_ROOT.test(r.cwd))
      .map(r => `${r.label}: skipped, folder is ${r.cwd} (too broad) — add a specific path`);
  }

  addPath(cx) {
    const raw = this.pathInput.value().trim();
    if (!raw) return;
    if (this.paths.length >= MAX_EXTRA_PATHS) {
      this.pathError = `At most ${MAX_EXTRA_PATHS} extra paths`;
      cx.notify();
      return;
    }
    const closedSeq = this.closedSeq;
    cx.spawn(async cx => {
      const r = await exec("sh", ["-c", RESOLVE_DIR_SCRIPT, "herdr-resolve", raw], { timeout: 4000 });
      if (this.closedSeq !== closedSeq || !this.pathInput) return;
      const resolved = (r.stdout || "").trim();
      if (r.code !== 0 || !resolved) {
        this.pathError = "Folder not found";
        cx.notify();
        return;
      }
      if (!this.paths.includes(resolved)) this.paths.push(resolved);
      this.selectedPaths.add(resolved);
      this.pathError = null;
      this.pathInput.set_value("");
      this.persistScope();
      this.scheduleSearch(cx, true);
      cx.notify();
    });
  }

  toggleSpace(id, cx) {
    if (this.selectedSpaces.has(id)) this.selectedSpaces.delete(id);
    else this.selectedSpaces.add(id);
    this.persistScope();
    this.scheduleSearch(cx, true);
    cx.notify();
  }

  toggleAllSpaces(cx) {
    const allPanes = panes();
    const all = spaces().filter(s => spaceCwd(s, allPanes)).map(s => s.id);
    const everySelected = all.every(id => this.selectedSpaces.has(id));
    this.selectedSpaces = everySelected ? new Set() : new Set(all);
    this.persistScope();
    this.scheduleSearch(cx, true);
    cx.notify();
  }

  togglePath(path, cx) {
    if (this.selectedPaths.has(path)) this.selectedPaths.delete(path);
    else this.selectedPaths.add(path);
    this.scheduleSearch(cx, true);
    cx.notify();
  }

  removePath(path, cx) {
    this.paths = this.paths.filter(p => p !== path);
    this.selectedPaths.delete(path);
    this.persistScope();
    this.scheduleSearch(cx, true);
    cx.notify();
  }

  resetResults() {
    this.searching = false;
    this.groups = [];
    this.totalMatches = 0;
    this.files = [];
    this.limited = false;
    this.rootErrors = [];
    this.collapsed = new Set();
  }

  scheduleSearch(cx, immediate = false) {
    const seq = ++this.seq;
    if (!this.query.trim()) {
      this.resetResults();
      return;
    }
    const roots = this.activeRoots();
    const skipped = this.skippedMessages();
    if (!roots.length) {
      this.resetResults();
      this.rootErrors = skipped;
      return;
    }

    this.rootErrors = skipped;
    this.searching = true;
    const opts = {
      query: this.query,
      caseSensitive: this.caseSensitive,
      wholeWord: this.wholeWord,
      regex: this.useRegex,
      useDefaultExcludes: this.useDefaultExcludes,
      include: this.includeGlob,
      exclude: this.excludeGlob,
    };
    const mode = this.mode;

    cx.spawn(async cx => {
      if (!immediate) await cx.sleep(DEBOUNCE_MS);
      if (this.seq !== seq) return;
      const search = mode === "content" ? searchContent : searchFiles;
      const results = await mapLimit(roots, MAX_CONCURRENT_ROOTS, async root => {
        try {
          return { root, res: await search(root.cwd, root.on, opts) };
        } catch (e) {
          return { root, error: String(e.message || e) };
        }
      });
      if (this.seq !== seq) return;
      this.applyResults(mode, results, skipped);
      this.searching = false;
      cx.notify();
    });
  }

  applyResults(mode, results, skipped) {
    const friendly = (msg) => /took longer/.test(msg) ? "timed out after 8 s — narrow the folder or add an Include filter" : msg;
    this.rootErrors = [...skipped, ...results.filter(r => r.error).map(r => `${r.root.label}: ${friendly(r.error)}`)];
    this.collapsed = new Set();
    const ok = results.filter(r => r.res);
    if (mode === "content") {
      this.applyContent(ok);
      return;
    }
    const merged = ok.flatMap(({ root, res }) => res.files.map(f => ({ ...f, root })));
    merged.sort((a, b) => b.score - a.score || a.path.length - b.path.length);
    this.limited = merged.length > MAX_FILE_RESULTS || ok.some(r => r.res.limited);
    this.files = merged.slice(0, MAX_FILE_RESULTS);
  }

  appendRootGroups(groups, root, res, budget) {
    budget.limited ||= res.limited;
    for (const group of res.groups) {
      const room = MAX_MATCHES - budget.total;
      if (room <= 0) {
        budget.limited = true;
        return;
      }
      const matches = group.matches.length > room ? group.matches.slice(0, room) : group.matches;
      budget.limited ||= matches.length < group.matches.length;
      budget.total += matches.length;
      groups.push({ ...group, matches, root, id: `${root.key}:${group.path}` });
    }
  }

  applyContent(ok) {
    const groups = [];
    const budget = { total: 0, limited: false };
    for (const { root, res } of ok) {
      this.appendRootGroups(groups, root, res, budget);
    }
    this.groups = groups;
    this.totalMatches = budget.total;
    this.limited = budget.limited;
  }

  open(root, path, location, event) {
    this.dismiss();
    openFile({ path, root: root.cwd, on: root.on }, location, event);
  }

  chip(id, label, active, onClick, t, text = null) {
    return div()
      .id(id)
      .px(7)
      .py(2)
      .rounded(6)
      .text_size(11.5)
      .font_semibold()
      .cursor_pointer()
      .max_w(300)
      .truncate()
      .border_1()
      .border_color(active ? t.accent : t.border)
      .when(active, el => el.bg(t.selected))
      .text_color(active ? t.accent : t.dim)
      .hover(s => s.bg(active ? t.selected : t.hover).text_color(active ? t.accent : t.foreground))
      .on_click(onClick)
      .child(text ?? label);
  }

  spaceLabel(space, allPanes) {
    const folder = baseName(spaceCwd(space, allPanes));
    const base = folder === space.name ? space.name : `${space.name} · ${folder}`;
    return space.machine ? `${base} @${space.machine}` : base;
  }

  renderScope(t) {
    const allPanes = panes();
    const withFolder = spaces().filter(s => spaceCwd(s, allPanes));
    const allSelected = withFolder.length > 0 && withFolder.every(s => this.selectedSpaces.has(s.id));
    const chips = [
      this.chip("scope-all", "All", allSelected, (_e, cx) => this.toggleAllSpaces(cx), t, "All spaces"),
      ...withFolder.map(s =>
        this.chip(`scope-space-${s.id}`, s.name, this.selectedSpaces.has(s.id), (_e, cx) => this.toggleSpace(s.id, cx), t, this.spaceLabel(s, allPanes)),
      ),
      ...this.paths.map(p =>
        h_flex()
          .id(`scope-path-${p}`)
          .gap(2)
          .items_center()
          .child(this.chip(`scope-path-chip-${p}`, baseName(p), this.selectedPaths.has(p), (_e, cx) => this.togglePath(p, cx), t, `📁 ${baseName(p)}`))
          .child(
            div()
              .id(`scope-path-rm-${p}`)
              .px(3)
              .text_size(12)
              .text_color(t.dim)
              .cursor_pointer()
              .hover(s => s.text_color(t.ansi1))
              .on_click((_e, cx) => this.removePath(p, cx))
              .child("×"),
          ),
      ),
    ];
    return v_flex()
      .flex_none()
      .gap(6)
      .child(h_flex().flex_wrap().gap(5).items_center().children(chips))
      .child(
        h_flex()
          .h(28)
          .px(8)
          .gap(6)
          .items_center()
          .rounded(6)
          .bg(t.surface)
          .border_1()
          .border_color(this.pathError ? t.ansi1 : t.border)
          .child(Input.new(this.pathInput).flex_1().h_full().text_size(11.5).text_color(t.foreground))
          .when(Boolean(this.pathError), el => el.child(div().text_size(11).text_color(t.ansi1).child(this.pathError))),
      );
  }

  renderBar(t) {
    const hasQuery = this.query.trim().length > 0;
    const count = this.mode === "content" ? this.totalMatches : this.files.length;
    const unit = this.mode === "content" ? `in ${this.groups.length} file${this.groups.length === 1 ? "" : "s"}` : `file${count === 1 ? "" : "s"}`;
    const status = this.searching ? "Searching…" : hasQuery ? `${count}${this.limited ? "+" : ""} ${unit}` : "";
    const reSearch = (apply) => (_e, cx) => {
      apply();
      this.scheduleSearch(cx, true);
      cx.notify();
    };

    return v_flex()
      .flex_none()
      .gap(6)
      .child(
        h_flex()
          .h(32)
          .px(8)
          .gap(4)
          .items_center()
          .rounded(7)
          .bg(t.surface)
          .border_1()
          .border_color(t.accent)
          .child(svg("mods/workspace-chrome/search.svg").size(13).flex_none().text_color(t.accent))
          .child(Input.new(this.searchInput).flex_1().h_full().text_size(13).text_color(t.foreground))
          .child(this.chip("opt-case", "Aa", this.caseSensitive, reSearch(() => { this.caseSensitive = !this.caseSensitive; }), t))
          .when(this.mode === "content", el =>
            el.child(this.chip("opt-word", "ab", this.wholeWord, reSearch(() => { this.wholeWord = !this.wholeWord; }), t)),
          )
          .child(this.chip("opt-regex", ".*", this.useRegex, reSearch(() => { this.useRegex = !this.useRegex; }), t))
          .child(this.chip("opt-filters", "⋯", this.showFilters, (_e, cx) => {
            this.showFilters = !this.showFilters;
            cx.notify();
          }, t)),
      )
      .child(
        h_flex()
          .items_center()
          .gap(4)
          .child(this.chip("mode-content", "Text", this.mode === "content", reSearch(() => { this.mode = "content"; }), t))
          .child(this.chip("mode-files", "Files", this.mode === "files", reSearch(() => { this.mode = "files"; }), t))
          .child(div().flex_1().min_w(0).truncate().text_right().text_size(11).text_color(t.dim).child(status)),
      )
      .when(this.showFilters, el =>
        el.child(
          h_flex()
            .gap(6)
            .child(h_flex().flex_1().h(26).px(7).items_center().rounded(6).bg(t.surface).border_1().border_color(t.border).child(Input.new(this.includeInput).flex_1().h_full().text_size(11.5).text_color(t.foreground)))
            .child(h_flex().flex_1().h(26).px(7).items_center().rounded(6).bg(t.surface).border_1().border_color(t.border).child(Input.new(this.excludeInput).flex_1().h_full().text_size(11.5).text_color(t.foreground)))
            .child(this.chip("opt-default-excludes", "defaults", this.useDefaultExcludes, reSearch(() => { this.useDefaultExcludes = !this.useDefaultExcludes; }), t, this.useDefaultExcludes ? "✓ default excludes" : "○ default excludes")),
        ),
      );
  }

  renderErrors(t) {
    return this.rootErrors.map(msg =>
      div().px(8).py(2).text_size(11.5).text_color(t.ansi1).truncate().child(msg),
    );
  }

  renderGroupHeader(group, collapsed, t) {
    return h_flex()
      .id(`sr-file-${group.id}`)
      .h(26)
      .flex_none()
      .px(6)
      .gap(6)
      .items_center()
      .rounded(6)
      .cursor_pointer()
      .hover(s => s.bg(t.hover))
      .on_click((_e, cx) => {
        if (collapsed) this.collapsed.delete(group.id);
        else this.collapsed.add(group.id);
        cx.notify();
      })
      .child(svg(`mods/files-search/chevron-${collapsed ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
      .child(image(fileIcon(group.name)).w(15).h(15).flex_none())
      .child(div().font_semibold().text_size(12.5).text_color(t.foreground).child(group.name))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(group.dir))
      .child(div().px(5).py(1).rounded(999).bg(t.surface).text_size(10.5).text_color(t.accent).child(group.root.label))
      .child(div().px(5).py(1).rounded(999).bg(t.surface).text_size(10.5).text_color(t.muted).child(String(group.matches.length)));
  }

  renderMatchRow(group, m, idx, t) {
    return h_flex()
      .id(`sr-m-${group.id}-${m.line}-${idx}`)
      .h(24)
      .flex_none()
      .pl(24)
      .pr(8)
      .gap(6)
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .hover(s => s.bg(t.hover))
      .on_click((e) => this.open(group.root, group.path, { line: m.line, col: m.col, matchLen: m.match.length || this.query.length }, e))
      .child(div().w(30).flex_none().text_right().text_size(11).text_color(t.dim).child(String(m.line)))
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .overflow_hidden()
          .items_center()
          .text_size(12)
          .when(Boolean(m.before), el => el.child(div().text_color(t.muted).child(m.before)))
          .when(Boolean(m.match), el => el.child(div().px(2).rounded(3).bg(t.selection).text_color(t.accent).font_semibold().child(m.match)))
          .when(Boolean(m.after), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(m.after))),
      );
  }

  renderContent(t) {
    const out = [];
    for (const group of this.groups) {
      const collapsed = this.collapsed.has(group.id);
      out.push(this.renderGroupHeader(group, collapsed, t));
      if (collapsed) continue;
      out.push(...group.matches.map((m, idx) => this.renderMatchRow(group, m, idx, t)));
    }
    if (this.limited) {
      out.push(div().p(8).text_size(11).text_color(t.dim).child(`Showing first ${MAX_MATCHES} matches across all roots — refine your query or include filter`));
    }
    return out;
  }

  renderFiles(t) {
    const out = this.files.map(f =>
      h_flex()
        .id(`sf-${f.root.key}:${f.path}`)
        .h(28)
        .flex_none()
        .px(8)
        .gap(7)
        .items_center()
        .rounded(7)
        .cursor_pointer()
        .hover(s => s.bg(t.hover))
        .on_click((e) => this.open(f.root, f.path, null, e))
        .child(image(fileIcon(f.name)).w(16).h(16).flex_none())
        .child(div().font_medium().text_color(t.foreground).child(f.name))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(f.dir))
        .child(div().px(5).py(1).rounded(999).bg(t.surface).text_size(10.5).text_color(t.accent).child(f.root.label)),
    );
    if (this.limited) out.push(div().p(8).text_size(11).text_color(t.dim).child(`Showing top ${MAX_FILE_RESULTS} matching files`));
    return out;
  }

  renderResults(t) {
    const hasQuery = this.query.trim().length > 0;
    const rows = !hasQuery ? [] : this.mode === "content" ? this.renderContent(t) : this.renderFiles(t);
    const empty = !hasQuery
      ? this.activeRoots().length ? "Type to search" : "Select at least one space or add a path"
      : this.searching ? "Searching…" : "No results found";
    return v_flex()
      .id("search-dialog-results")
      .flex_1()
      .min_h(0)
      .overflow_y_scrollbar()
      .p(6)
      .gap(1)
      .children(this.renderErrors(t))
      .children(rows)
      .when(rows.length === 0, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(empty)));
  }

  render(cx, t, fontFamily) {
    return v_flex()
      .id("search-dialog")
      .size_full()
      .min_h(0)
      .gap(8)
      .p(12)
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .when(Boolean(fontFamily), el => el.font_family(fontFamily))
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        cx.stop_propagation();
        this.dismiss();
      })
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .child(div().flex_1().font_semibold().child("Search"))
          .child(
            div()
              .id("search-dialog-close")
              .px(8)
              .py(2)
              .rounded(4)
              .text_size(16)
              .text_color(t.dim)
              .cursor_pointer()
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.dismiss())
              .child("×"),
          ),
      )
      .child(this.renderScope(t))
      .child(this.renderBar(t))
      .child(this.renderResults(t));
  }
}
