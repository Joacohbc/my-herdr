import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import { exec } from "herdr";
import {
  computeOrderedAssets,
  getExtension,
  listImageChips,
  hydrateDocJson,
  parseMarkdownToBlocks,
  readImageDimensionsFromBytes,
  serializeDocJson,
  serializeToMarkdown,
} from "./doc.js";
import { stageDirPath, stageRelPrefix } from "./storage.js";

export const MAX_HISTORY_COMMITS = 80;
export const TYPING_DEBOUNCE_MS = 700;

export function repoDirPath(token) {
  return `${stageDirPath(token)}/repo`;
}

async function runGit(repoDir, args, timeout = 8000) {
  return exec("git", ["-C", repoDir, ...args], { timeout });
}

function sanitizeCommitMessage(msg) {
  const clean = String(msg ?? "Edit").replace(/[\r\n\0]+/g, " ").trim().slice(0, 80);
  return clean || "Edit";
}

async function configureLocalRepo(repoDir) {
  await runGit(repoDir, ["config", "user.name", "Herdr Notes"]);
  await runGit(repoDir, ["config", "user.email", "notes@herdr.local"]);
  await runGit(repoDir, ["config", "core.autocrlf", "false"]);
  await runGit(repoDir, ["config", "gc.auto", "0"]);
}

async function syncDocToRepo(token, doc) {
  const repoDir = repoDirPath(token);
  const stageAssets = `${stageDirPath(token)}/assets`;
  const repoAssets = `${repoDir}/assets`;
  await exec("sh", ["-c", 'rm -rf -- "$1" && mkdir -p -- "$1"', "_", repoAssets], { timeout: 3000 });

  const ordered = computeOrderedAssets(doc.blocks);
  for (const chip of listImageChips(doc.blocks)) {
    const exportName = ordered.get(chip.id);
    if (!exportName || !chip.image.stagedName) continue;
    await exec("cp", ["-f", "--", `${stageAssets}/${chip.image.stagedName}`, `${repoAssets}/${exportName}`], { timeout: 3000 }).catch(() => null);
  }

  await fs.writeFile(`${repoDir}/doc.json`, serializeDocJson(doc));
  await fs.writeFile(`${repoDir}/note.md`, serializeToMarkdown(doc, { imagePathPrefix: "assets/", includeTitle: false }));
  await fs.writeFile(`${repoDir}/meta.json`, JSON.stringify({
    version: 3,
    title: String(doc.title || "Untitled Note").trim() || "Untitled Note",
    updatedAt: Date.now(),
  }, null, 2));
}

async function hydrateDocFromRepo(token) {
  const repoDir = repoDirPath(token);
  const repoAssets = `${repoDir}/assets`;
  const stageAssets = `${stageDirPath(token)}/assets`;
  await exec("mkdir", ["-p", "--", stageAssets], { timeout: 2000 });

  const names = await fs.readdir(repoAssets).catch(() => []);
  const lookup = new Map();
  const prefix = randomUUID().slice(0, 6);

  for (const name of names) {
    if (!name || name.startsWith(".")) continue;
    const src = `${repoAssets}/${name}`;
    const stagedName = `hist-${prefix}-${name}`;
    const dst = `${stageAssets}/${stagedName}`;
    const cp = await exec("cp", ["-f", "--", src, dst], { timeout: 3000 });
    if (cp.code !== 0) continue;

    const bytes = await fs.readFile(dst).catch(() => null);
    const ext = getExtension(name);
    const dims = bytes ? readImageDimensionsFromBytes(bytes.subarray(0, 65536), ext) : { width: 640, height: 400 };
    const entry = {
      assetName: name,
      stagedName,
      relPath: `${stageRelPrefix(token)}/${stagedName}`,
      width: dims.width,
      height: dims.height,
      sizeBytes: bytes?.length ?? 0,
    };
    lookup.set(`assets/${name}`, entry);
    lookup.set(name, entry);
  }

  const rawDoc = await fs.readFile(`${repoDir}/doc.json`, "utf8").catch(() => null);
  if (rawDoc) {
    try {
      return hydrateDocJson(JSON.parse(rawDoc), lookup);
    } catch {}
  }

  const rawMd = await fs.readFile(`${repoDir}/note.md`, "utf8").catch(() => "");
  let title = "Untitled Note";
  const rawMeta = await fs.readFile(`${repoDir}/meta.json`, "utf8").catch(() => null);
  if (rawMeta) {
    try {
      const m = JSON.parse(rawMeta);
      if (m?.title) title = String(m.title);
    } catch {}
  }
  return { title, blocks: parseMarkdownToBlocks(rawMd, lookup) };
}

export async function getHistoryStatus(token) {
  const repoDir = repoDirPath(token);
  const headRes = await runGit(repoDir, ["rev-parse", "HEAD"]);
  const currentHash = headRes.code === 0 ? headRes.stdout.trim() : null;
  if (!currentHash) {
    return { canUndo: false, canRedo: false, currentHash: null, totalCommits: 0, commits: [] };
  }

  const undoRes = await runGit(repoDir, ["rev-parse", "--verify", "main~1"]);
  const canUndo = undoRes.code === 0;

  const redoRes = await runGit(repoDir, ["rev-list", "--count", "--ancestry-path", "main..refs/herdr/tip"]);
  const canRedo = redoRes.code === 0 && parseInt(redoRes.stdout.trim() || "0", 10) > 0;

  const countRes = await runGit(repoDir, ["rev-list", "--count", "refs/herdr/tip"]);
  const totalCommits = countRes.code === 0 ? parseInt(countRes.stdout.trim() || "0", 10) : 0;

  const logRes = await runGit(repoDir, ["log", "-n", "30", "--format=%H%x1f%h%x1f%ct%x1f%s", "refs/herdr/tip"]);
  const commits = [];
  if (logRes.code === 0 && logRes.stdout) {
    for (const line of logRes.stdout.trim().split("\n")) {
      if (!line) continue;
      const [hash, shortHash, tsStr, message] = line.split("\x1f");
      commits.push({
        hash,
        shortHash,
        at: (parseInt(tsStr || "0", 10) || 0) * 1000,
        message: message || "Edit",
        isCurrent: hash === currentHash,
      });
    }
  }

  return { canUndo, canRedo, currentHash, totalCommits, commits };
}

async function trimOldHistoryIfNeeded(repoDir) {
  const countRes = await runGit(repoDir, ["rev-list", "--count", "HEAD"]);
  const count = countRes.code === 0 ? parseInt(countRes.stdout.trim() || "0", 10) : 0;
  if (count <= MAX_HISTORY_COMMITS) return;
  const keepStartRes = await runGit(repoDir, ["rev-parse", `HEAD~${MAX_HISTORY_COMMITS - 1}`]);
  if (keepStartRes.code !== 0) return;
  const rootCommit = keepStartRes.stdout.trim();
  const orphanRes = await runGit(repoDir, ["commit-tree", `${rootCommit}^{tree}`, "-m", "History checkpoint"]);
  if (orphanRes.code !== 0) return;
  const newBase = orphanRes.stdout.trim();
  await runGit(repoDir, ["replace", "--graft", rootCommit, newBase]);
  await runGit(repoDir, ["filter-branch", "--force", "--", "HEAD"]).catch(() => null);
}

export async function initHistoryRepo(token, doc) {
  const repoDir = repoDirPath(token);
  await exec("sh", ["-c", 'rm -rf -- "$1" && mkdir -p -- "$1"', "_", repoDir], { timeout: 3000 });
  await runGit(repoDir, ["init", "-q", "-b", "main"]);
  await configureLocalRepo(repoDir);
  await syncDocToRepo(token, doc);
  await runGit(repoDir, ["add", "-A"]);
  await runGit(repoDir, ["commit", "-q", "-m", "Initial note"]);
  await runGit(repoDir, ["update-ref", "refs/herdr/tip", "HEAD"]);
  return getHistoryStatus(token);
}

export async function restoreHistoryFromBundle(token, bundlePath, fallbackDoc) {
  if (!bundlePath) return initHistoryRepo(token, fallbackDoc);
  const repoDir = repoDirPath(token);
  await exec("sh", ["-c", 'rm -rf -- "$1" && mkdir -p -- "$1"', "_", repoDir], { timeout: 3000 });
  await runGit(repoDir, ["init", "-q", "-b", "__restore"]);
  await configureLocalRepo(repoDir);

  let fetched = await runGit(repoDir, [
    "fetch", "--force", "--", bundlePath,
    "refs/heads/main:refs/heads/main",
    "refs/herdr/tip:refs/herdr/tip",
  ]);
  if (fetched.code !== 0) {
    fetched = await runGit(repoDir, ["fetch", "--force", "--", bundlePath, "refs/heads/main:refs/heads/main"]);
  }
  if (fetched.code !== 0) {
    return initHistoryRepo(token, fallbackDoc);
  }

  const co = await runGit(repoDir, ["checkout", "-f", "-q", "main"]);
  if (co.code !== 0) {
    return initHistoryRepo(token, fallbackDoc);
  }

  const tipCheck = await runGit(repoDir, ["rev-parse", "--verify", "refs/herdr/tip"]);
  if (tipCheck.code !== 0) {
    await runGit(repoDir, ["update-ref", "refs/herdr/tip", "HEAD"]);
  }

  return getHistoryStatus(token);
}

export async function exportHistoryBundle(token, outBundlePath) {
  const repoDir = repoDirPath(token);
  const headCheck = await runGit(repoDir, ["rev-parse", "--verify", "HEAD"]);
  if (headCheck.code !== 0) return false;
  const tipCheck = await runGit(repoDir, ["rev-parse", "--verify", "refs/herdr/tip"]);
  const refs = tipCheck.code === 0 ? ["refs/heads/main", "refs/herdr/tip"] : ["refs/heads/main"];
  const res = await runGit(repoDir, ["bundle", "create", outBundlePath, ...refs]);
  return res.code === 0;
}

export async function commitHistoryCheckpoint(token, doc, message = "Edit") {
  const repoDir = repoDirPath(token);
  const headCheck = await runGit(repoDir, ["rev-parse", "--verify", "HEAD"]);
  if (headCheck.code !== 0) {
    const status = await initHistoryRepo(token, doc);
    return { committed: true, status };
  }

  await syncDocToRepo(token, doc);
  const st = await runGit(repoDir, ["status", "--porcelain"]);
  if (st.code === 0 && !st.stdout.trim()) {
    return { committed: false, status: await getHistoryStatus(token) };
  }

  await runGit(repoDir, ["add", "-A"]);
  const cm = await runGit(repoDir, ["commit", "-q", "-m", sanitizeCommitMessage(message)]);
  if (cm.code === 0) {
    await runGit(repoDir, ["update-ref", "refs/herdr/tip", "HEAD"]);
    await trimOldHistoryIfNeeded(repoDir).catch(() => null);
  }
  return { committed: cm.code === 0, status: await getHistoryStatus(token) };
}

export async function undoHistory(token, currentDoc, hasPendingChanges) {
  const repoDir = repoDirPath(token);
  if (hasPendingChanges && currentDoc) {
    await commitHistoryCheckpoint(token, currentDoc, "Edit");
  }
  const prev = await runGit(repoDir, ["rev-parse", "--verify", "main~1"]);
  if (prev.code !== 0) {
    return { ok: false, reason: "Nothing to undo", status: await getHistoryStatus(token) };
  }
  const reset = await runGit(repoDir, ["reset", "--hard", "-q", "main~1"]);
  if (reset.code !== 0) {
    return { ok: false, reason: "Failed to undo", status: await getHistoryStatus(token) };
  }
  const doc = await hydrateDocFromRepo(token);
  return { ok: true, doc, status: await getHistoryStatus(token) };
}

export async function redoHistory(token) {
  const repoDir = repoDirPath(token);
  const listRes = await runGit(repoDir, ["rev-list", "--reverse", "--ancestry-path", "main..refs/herdr/tip"]);
  const nextHash = listRes.code === 0 ? listRes.stdout.trim().split("\n")[0]?.trim() : "";
  if (!nextHash) {
    return { ok: false, reason: "Nothing to redo", status: await getHistoryStatus(token) };
  }
  const reset = await runGit(repoDir, ["reset", "--hard", "-q", nextHash]);
  if (reset.code !== 0) {
    return { ok: false, reason: "Failed to redo", status: await getHistoryStatus(token) };
  }
  const doc = await hydrateDocFromRepo(token);
  return { ok: true, doc, status: await getHistoryStatus(token) };
}

export async function jumpHistoryCommit(token, commitHash) {
  if (!/^[0-9a-f]{7,40}$/i.test(String(commitHash || ""))) {
    return { ok: false, reason: "Invalid commit hash", status: await getHistoryStatus(token) };
  }
  const repoDir = repoDirPath(token);
  const reset = await runGit(repoDir, ["reset", "--hard", "-q", commitHash]);
  if (reset.code !== 0) {
    return { ok: false, reason: "Could not jump to commit", status: await getHistoryStatus(token) };
  }
  const doc = await hydrateDocFromRepo(token);
  return { ok: true, doc, status: await getHistoryStatus(token) };
}
