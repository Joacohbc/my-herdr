import { spaces, panes, focused, run, shared, setShared } from "herdr";

export function getActiveTabContext() {
  const activeSpace = spaces().find(s => s.active) ?? null;
  const f = focused();
  const sameSpaceFocus = f?.space === activeSpace?.id ? f : null;
  const tabId = sameSpaceFocus?.tab ?? activeSpace?.tabs?.find(t => t.active)?.id ?? null;
  const focusedPaneId = sameSpaceFocus?.pane ?? null;
  return { activeSpace, sameSpaceFocus, tabId, focusedPaneId };
}

export function openFile({ path, root, on = null }, locationTarget = null, event = null) {
  if (!path || !root) return;
  const { activeSpace, tabId, focusedPaneId } = getActiveTabContext();
  const isHnote = path.toLowerCase().endsWith(".hnote");
  const targetMod = isHnote ? "rich-notes" : "file-viewer";
  const openKey = isHnote ? "rich-notes.open" : "file-viewer.open";
  const metaKey = isHnote ? "rich-notes.meta" : "file-viewer.meta";
  const editorMode = Boolean(shared("editor.mode")?.enabled);
  const forceNewPane = Boolean(event?.modifiers?.shift);
  const openInNewTab = Boolean(event?.modifiers?.control || event?.modifiers?.platform);

  const fileName = path.split(/[\\/]/).pop() || path;
  const payload = {
    file: path,
    root: root,
    on: on ?? null,
    tab: tabId,
    ...(isHnote ? {} : {
      line: locationTarget?.line ?? null,
      col: locationTarget?.col ?? null,
      matchLen: locationTarget?.matchLen ?? null,
      editFirst: editorMode,
    }),
  };

  const allPanes = panes();
  const meta = shared(metaKey) ?? {};

  const openTabDeduplicated = () => {
    const spaceTabIds = new Set((activeSpace?.tabs ?? []).map(t => t.id));
    const existingTabPane = allPanes.find(p => {
      if (p.mod !== targetMod || !spaceTabIds.has(p.tab)) return false;
      const m = meta[p.pane];
      const mFile = m?.relFile ?? m?.file;
      return mFile === path && m?.root === root && (m?.on ?? null) === (on ?? null);
    });
    if (existingTabPane) {
      run("tab.select", { id: existingTabPane.tab });
      run("pane.focus", { pane: existingTabPane.pane });
      if (!isHnote && locationTarget?.line) {
        const prevSeq = shared("file-viewer.open")?.seq ?? 0;
        setShared("file-viewer.open", {
          ...payload,
          tab: existingTabPane.tab,
          pane: existingTabPane.pane,
          jumpOnly: true,
          seq: prevSeq + 1,
        });
      }
      return;
    }
    run("tab.new", {
      name: fileName,
      mod: targetMod,
      props: { ...payload, tab: null, solo: true },
    });
  };

  if (openInNewTab) {
    openTabDeduplicated();
    return;
  }

  const tabPanes = tabId ? allPanes.filter(p => p.tab === tabId) : [];
  const existing = !forceNewPane
    ? (tabPanes.find(p => p.pane === focusedPaneId && p.mod === targetMod) ?? tabPanes.find(p => p.mod === targetMod))
    : null;

  if (existing) {
    const existingMeta = meta[existing.pane];
    const existingFile = existingMeta?.relFile ?? existingMeta?.file;
    const isSameFile = existingFile === path && existingMeta?.root === root && (existingMeta?.on ?? null) === (on ?? null);
    if (existingMeta?.dirty && !isSameFile) {
      openTabDeduplicated();
      return;
    }
    const prevSeq = shared(openKey)?.seq ?? 0;
    setShared(openKey, { ...payload, pane: existing.pane, replace: true, seq: prevSeq + 1 });
    run("pane.focus", { pane: existing.pane });
    run("pane.rename", { pane: existing.pane, name: fileName });
    if (tabPanes.length === 1) {
      run("tab.rename", { id: tabId, name: fileName });
    }
    return;
  }

  const res = run("pane.split", {
    direction: "right",
    mod: targetMod,
    props: payload,
  });
  if (res?.pane) {
    run("pane.rename", { pane: res.pane, name: fileName });
  }
}
