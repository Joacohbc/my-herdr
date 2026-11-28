import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, run, openOverlay, closeOverlay, theme, window, shared, setShared, layout, settings, checking, nextCommand } from "herdr";

const MAX_SWITCHER_MRU = 24;
const SIDEBAR_RAIL_PX = 44;
const DEFAULT_SIDEBAR_PX = 268;

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.lastMruKey = null;
    try { this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}"); } catch { this.panels = {}; }
    if (!this.panels || typeof this.panels !== "object" || Array.isArray(this.panels)) this.panels = {};
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    if (checking()) return;
    cx.spawn(async cx => {
      await cx.sleep(0);
      const state = shared("editor.mode");
      if (state?.enabled) this.applyEditorLayout(true, state.prevSidebarPx);
    });
    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "toggle_editor_mode") this.toggleEditorMode();
        else if (cmd === "toggle_gemini_panel") this.toggleGeminiPanel();
        else if (cmd === "open_notes") this.openRichNote();
        else if (cmd === "open_search") this.openSearchDialog();
      }
    });
  }

  openSearchDialog() {
    const activeOverlay = shared("search.overlay");
    if (activeOverlay) {
      closeOverlay(activeOverlay);
      setShared("search.overlay", null);
      return;
    }
    const id = openOverlay({
      mod: "files-search",
      props: { standalone: true },
      kind: "dialog",
      width: 820,
      height: 600,
    });
    if (id) setShared("search.overlay", id);
  }

  openRichNote() {
    const activeSpace = spaces().find(s => s.active);
    run("tab.new", {
      name: "Rich Note",
      mod: "rich-notes",
      props: {
        root: activeSpace?.folder ?? null,
        on: activeSpace?.machine ?? null,
        solo: false,
      },
    });
  }

  toggleGeminiPanel() {
    const root = layout();
    const panel = find(root, "panel");
    const body = find(root, "panel-body");
    const isOpen = panel && !panel.hidden && body?.active === "gemini";
    if (isOpen) {
      run("layout.hide", { id: "panel" });
      return;
    }
    run("layout.select", { stack: "panel-body", child: "gemini" });
    run("layout.show", { id: "panel" });
  }

  applyEditorLayout(enabled, prevSidebarPx = DEFAULT_SIDEBAR_PX) {
    const root = layout();
    if (enabled) {
      run("layout.resize", { id: "sidebar", px: SIDEBAR_RAIL_PX });
      run("layout.show", { id: "editor-files" });
      const panel = find(root, "panel");
      const body = find(root, "panel-body");
      if (panel && !panel.hidden && (!body || body.active === "files")) {
        run("layout.hide", { id: "panel" });
      }
      return;
    }
    run("layout.hide", { id: "editor-files" });
    const restorePx = prevSidebarPx > SIDEBAR_RAIL_PX ? prevSidebarPx : DEFAULT_SIDEBAR_PX;
    run("layout.resize", { id: "sidebar", px: restorePx });
    const activeSpace = spaces().find(s => s.active);
    const panel = find(root, "panel");
    if (activeSpace && panel?.hidden && this.panels[activeSpace.id] === "files") {
      this.pending = { want: "files", until: Date.now() + 1000 };
      run("layout.select", { stack: "panel-body", child: "files" });
      run("layout.show", { id: "panel" });
    }
  }

  toggleEditorMode() {
    const prev = shared("editor.mode") ?? {};
    const nextEnabled = !prev.enabled;
    const sidebarPx = find(layout(), "sidebar")?.size?.px ?? DEFAULT_SIDEBAR_PX;
    const prevSidebarPx = nextEnabled
      ? (sidebarPx > SIDEBAR_RAIL_PX ? sidebarPx : (prev.prevSidebarPx ?? DEFAULT_SIDEBAR_PX))
      : (prev.prevSidebarPx ?? DEFAULT_SIDEBAR_PX);
    setShared("editor.mode", {
      enabled: nextEnabled,
      prevSidebarPx,
      seq: (prev.seq ?? 0) + 1,
    });
    this.applyEditorLayout(nextEnabled, prevSidebarPx);
  }

  recordMru(space, activeTab, allSpaces, cx) {
    if (checking() || !space?.id || !activeTab?.id) return;
    const key = `${space.id}::${activeTab.id}`;
    if (key === this.lastMruKey) return;
    this.lastMruKey = key;

    const validTabs = new Set();
    for (const s of allSpaces) {
      for (const tab of s.tabs ?? []) validTabs.add(`${s.id}::${tab.id}`);
    }
    const entry = { space: space.id, tab: activeTab.id, at: Date.now() };

    cx.spawn(async () => {
      await cx.sleep(0);
      const prev = Array.isArray(shared("switcher.mru")) ? shared("switcher.mru") : [];
      const filtered = prev.filter(
        item => item?.space && item?.tab && `${item.space}::${item.tab}` !== key && validTabs.has(`${item.space}::${item.tab}`),
      );
      setShared("switcher.mru", [entry, ...filtered].slice(0, MAX_SWITCHER_MRU));
    });
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled, editorMode = false) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null;
        const allowed = editorMode && stored === "files" ? null : stored;
        const want = enabled.includes(allowed) ? allowed : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (editorMode && now === null && this.panels[space.id] === "files") return;
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  render(cx) {
    const t = theme();
    const allSpaces = spaces();
    const allPanes = panes();
    const viewerMeta = shared("file-viewer.meta") ?? {};
    const notesMeta = shared("rich-notes.meta") ?? {};
    const editorMode = Boolean(shared("editor.mode")?.enabled);
    const space = allSpaces.find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    this.recordMru(space, shown[active], allSpaces, cx);
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const item = (c, i) => {
      const tabPanes = allPanes.filter(p => p.tab === c.id);
      const lead = tabPanes.find(p => p.program?.agent) ?? tabPanes[0];
      const program = lead?.program;
      const isFileTab = !program?.icon && tabPanes.some(p => p.mod === "file-viewer");
      const isDiffTab = !program?.icon && !isFileTab && tabPanes.some(p => p.mod === "changes-history");
      const isNotesTab = !program?.icon && !isFileTab && !isDiffTab && tabPanes.some(p => p.mod === "rich-notes");
      const isDirtyFile = tabPanes.some(p => p.mod === "file-viewer" && viewerMeta[p.pane]?.dirty);
      const isDirtyNote = tabPanes.some(p => p.mod === "rich-notes" && notesMeta[p.pane]?.dirty);
      const baseName = label(c, lead);
      const name = (isDirtyFile || isDirtyNote) ? `* ${baseName}` : baseName;
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .border(1).border_color(c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .when(isFileTab, el => el.child(svg("mods/files/file.svg").size(13).text_color(isDirtyFile ? t.blocked : t.muted)))
        .when(isDiffTab, el => el.child(svg("mods/changes/changes.svg").size(13).text_color(t.muted)))
        .when(isNotesTab, el => el.child(svg("mods/rich-notes/note.svg").size(13).text_color(isDirtyNote ? t.blocked : t.muted)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    const allowedPanels = enabled.includes("gemini") ? enabled : [...enabled, "gemini"];
    this.syncPanel(space, panel, body, allowedPanels, editorMode);
    const changesBadge = shared("changes.badge");
    const changesCount = changesBadge && (!changesBadge.space || changesBadge.space === space?.id)
      ? Number(changesBadge.count || 0)
      : 0;
    const geminiStatus = shared("gemini.status") ?? {};

    const panelButton = (id, label, icon, badgeCount = 0) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).relative().h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .when(badgeCount > 0, el => el.mr(4))
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        })
        .child(svg(icon).size(14))
        .child(label)
        .when(badgeCount > 0, el =>
          el.child(
            div()
              .absolute()
              .top(-5)
              .right(-5)
              .min_w(16)
              .h(16)
              .px(4)
              .rounded(999)
              .bg(t.accent)
              .border_1()
              .border_color(t.chrome)
              .flex()
              .items_center()
              .justify_center()
              .text_size(9.5)
              .font_bold()
              .text_color(t.accent_foreground)
              .child(badgeCount > 99 ? "99+" : String(badgeCount)),
          ),
        );
    };
    const editorButton = h_flex().id("panel-editor").h(26).px(8).gap(5).flex_none().items_center().rounded(6)
      .text_size(12).bg(editorMode ? t.selected : t.chrome).text_color(editorMode ? t.accent : t.muted)
      .hover(s => s.bg(editorMode ? t.selected : t.hover).text_color(editorMode ? t.accent : t.foreground))
      .tooltip("Toggle Editor Mode (Ctrl+Shift+E)")
      .on_mouse_down("left", stop)
      .on_click(() => this.toggleEditorMode())
      .child(svg("mods/tabs-custom/editor.svg").size(14))
      .child("Editor");
    const webButton = h_flex().id("panel-web").h(26).px(8).gap(5).flex_none().items_center().rounded(6)
      .text_size(12).bg(t.chrome).text_color(t.muted)
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop)
      .on_click(() => openOverlay({ mod: "web-launcher", kind: "dialog", width: 430, height: 420 }))
      .child(svg("mods/tabs-custom/web.svg").size(14))
      .child("Web");

    const geminiOn = panel && !panel.hidden && body?.active === "gemini";
    const geminiButton = h_flex().id("panel-gemini").relative().h(26).px(8).gap(5).flex_none().items_center().rounded(6)
      .text_size(12).bg(geminiOn ? t.selected : t.chrome).text_color(geminiOn ? t.foreground : t.muted)
      .hover(s => s.bg(t.hover)).tooltip("Toggle Gemini Panel (Ctrl+Shift+G)").on_mouse_down("left", stop)
      .on_click(() => this.toggleGeminiPanel())
      .child(
        geminiStatus.streaming
          ? svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.accent).spin(900)
          : svg("mods/gemini-chat/icon.svg").size(14).text_color(geminiOn ? t.accent : t.muted),
      )
      .child("Gemini")
      .when(Boolean(geminiStatus.unread && !geminiOn), el =>
        el.child(div().absolute().top(3).right(3).size(6).rounded(3).bg(t.accent)),
      );

    const fontFamily = settings().font_family ?? settings().font;
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .when(Boolean(fontFamily), el => el.font_family(fontFamily))
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => this.wheel(e))
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        .children(shown.map(item)))
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      .child(editorButton)
      .child(webButton)
      .child(geminiButton)
      .when(!editorMode && enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg", changesCount)))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/tabs-custom/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/tabs-custom/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/tabs-custom/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
