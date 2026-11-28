import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import { appHome, exec, readTextFile } from "herdr";
import {
  ALLOWED_IMAGE_EXTS,
  MAX_ARCHIVE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  computeOrderedAssets,
  getExtension,
  hydrateDocJson,
  listImageChips,
  parseMarkdownToBlocks,
  readImageDimensionsFromBytes,
  sanitizeAssetName,
  serializeDocJson,
  serializeToMarkdown,
  slugifyTitle,
} from "./doc.js";

export const MAX_RECENT_NOTES = 12;
export const MAX_TEMP_EXPORTS = 20;
export const TEMP_EXPORT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const TEMP_EXPORT_ROOT = "/tmp/herdr-prompts";

const SAFE_TOKEN_RE = /^[a-z0-9-]+$/i;

export function dataDirPath() {
  return `${appHome()}/data/rich-notes`;
}

export function savedDirPath() {
  return `${dataDirPath()}/saved`;
}

export function recentFilePath() {
  return `${dataDirPath()}/recent.json`;
}

export function stageDirPath(token) {
  if (!SAFE_TOKEN_RE.test(String(token || ""))) throw new Error("Invalid session token");
  return `${dataDirPath()}/stage-${token}`;
}

export function stageRelPrefix(token) {
  if (!SAFE_TOKEN_RE.test(String(token || ""))) throw new Error("Invalid session token");
  return `data/rich-notes/stage-${token}/assets`;
}

export async function ensureStageDir(token) {
  const dir = stageDirPath(token);
  const assets = `${dir}/assets`;
  await exec("sh", ["-c", 'umask 077 && mkdir -p -- "$1" "$2" "$3"', "_", dir, assets, savedDirPath()], { timeout: 3000 });
  return { dir, assets };
}

export async function cleanupStageDir(token) {
  if (!SAFE_TOKEN_RE.test(String(token || ""))) return;
  const dir = `${appHome()}/data/rich-notes/stage-${token}`;
  await exec("rm", ["-rf", "--", dir], { timeout: 3000 }).catch(() => null);
}

export async function pruneStagedAssets(token, keepNames) {
  if (!SAFE_TOKEN_RE.test(String(token || ""))) return 0;
  const assetsDir = `${stageDirPath(token)}/assets`;
  const names = await fs.readdir(assetsDir).catch(() => []);
  let removed = 0;
  for (const name of names) {
    if (!name || name.includes("/") || keepNames.has(name)) continue;
    await fs.unlink(`${assetsDir}/${name}`).catch(() => null);
    removed += 1;
  }
  return removed;
}

export async function removeStagedAsset(token, stagedName) {
  if (!SAFE_TOKEN_RE.test(String(token || "")) || !stagedName || stagedName.includes("/")) return;
  const target = `${stageDirPath(token)}/assets/${stagedName}`;
  await fs.unlink(target).catch(() => null);
}

async function readImageDims(absPath, ext) {
  try {
    const bytes = await fs.readFile(absPath);
    return readImageDimensionsFromBytes(bytes.subarray(0, 65536), ext);
  } catch {
    return { width: 640, height: 400 };
  }
}

export async function stageLocalImage(absPath, token) {
  if (!absPath || typeof absPath !== "string") throw new Error("Invalid image path.");
  const name = absPath.split("/").pop() || "image.png";
  const ext = getExtension(name);
  if (!ALLOWED_IMAGE_EXTS.has(ext)) {
    throw new Error(`Unsupported image format ".${ext || "unknown"}".`);
  }

  const statRes = await exec("sh", ["-c", '[ -f "$1" ] && [ -r "$1" ] && stat -c "%s" -- "$1"', "_", absPath], { timeout: 3000 });
  const sizeBytes = Number((statRes.stdout || "").trim());
  if (statRes.code !== 0 || !Number.isFinite(sizeBytes)) {
    throw new Error(`Cannot read "${name}".`);
  }
  if (sizeBytes <= 0) throw new Error(`"${name}" is empty.`);
  if (sizeBytes > MAX_IMAGE_BYTES) throw new Error(`"${name}" exceeds the 10 MB limit.`);

  const { assets } = await ensureStageDir(token);
  const cleanName = sanitizeAssetName(name, ext);
  const stagedName = `${randomUUID().slice(0, 8)}-${cleanName}`;
  const dstAbs = `${assets}/${stagedName}`;

  const cpRes = await exec("cp", ["-f", "--", absPath, dstAbs], { timeout: 4000 });
  if (cpRes.code !== 0) throw new Error(cpRes.stderr || `Failed to stage "${name}".`);

  const dims = await readImageDims(dstAbs, ext);
  return {
    assetName: cleanName,
    stagedName,
    relPath: `${stageRelPrefix(token)}/${stagedName}`,
    width: dims.width,
    height: dims.height,
    sizeBytes,
  };
}

export async function pasteClipboardImage(token) {
  const { assets } = await ensureStageDir(token);
  const id = randomUUID().slice(0, 8);
  const stagedName = `paste-${id}.png`;
  const dstAbs = `${assets}/${stagedName}`;
  const script = `
    umask 077
    mkdir -p -- "$1"
    if command -v xclip >/dev/null 2>&1; then
      targets="$(xclip -selection clipboard -t TARGETS -o 2>/dev/null || true)"
      for mime in image/png image/jpeg image/webp; do
        if printf "%s" "$targets" | grep -q "$mime"; then
          xclip -selection clipboard -t "$mime" -o > "$2" && [ -s "$2" ] && printf "%s" "$mime" && exit 0
        fi
      done
    fi
    if command -v wl-paste >/dev/null 2>&1; then
      types="$(wl-paste --list-types 2>/dev/null || true)"
      for mime in image/png image/jpeg image/webp; do
        if printf "%s" "$types" | grep -q "$mime"; then
          wl-paste --type "$mime" > "$2" && [ -s "$2" ] && printf "%s" "$mime" && exit 0
        fi
      done
    fi
    rm -f -- "$2"
    exit 1
  `;
  const res = await exec("sh", ["-c", script, "_", assets, dstAbs], { timeout: 4000 });
  if (res.code !== 0) return null;

  const mime = (res.stdout || "").trim();
  const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";
  let finalStaged = stagedName;
  let finalAbs = dstAbs;
  if (ext !== "png") {
    finalStaged = `paste-${id}.${ext}`;
    finalAbs = `${assets}/${finalStaged}`;
    await exec("mv", ["-f", "--", dstAbs, finalAbs], { timeout: 2000 });
  }

  const bytes = await fs.readFile(finalAbs).catch(() => null);
  const sizeBytes = bytes?.length ?? 0;
  if (!sizeBytes) return null;
  if (sizeBytes > MAX_IMAGE_BYTES) {
    await fs.unlink(finalAbs).catch(() => null);
    throw new Error("Pasted image exceeds 10 MB limit.");
  }

  const dims = readImageDimensionsFromBytes(bytes.subarray(0, 65536), ext);
  return {
    assetName: `clipboard.${ext}`,
    stagedName: finalStaged,
    relPath: `${stageRelPrefix(token)}/${finalStaged}`,
    width: dims.width,
    height: dims.height,
    sizeBytes,
  };
}

export async function pickImageFiles(pickFilesFn) {
  try {
    const picked = await pickFilesFn({ prompt: "Insert images", multiple: true });
    if (picked !== null) return picked;
    return [];
  } catch {
    const res = await exec(
      "zenity",
      ["--file-selection", "--multiple", "--separator=\n", "--title=Insert images", "--file-filter=Images | *.png *.jpg *.jpeg *.webp *.gif *.bmp *.svg"],
      { timeout: 120_000 },
    ).catch(() => ({ code: 1, stdout: "" }));
    if (res.code !== 0 || !res.stdout) return [];
    return res.stdout.split("\n").map(s => s.trim()).filter(Boolean);
  }
}

export async function pickHnoteFile(pickFilesFn) {
  try {
    const picked = await pickFilesFn({ prompt: "Open Rich Note (.hnote)", multiple: false });
    if (picked?.length) return picked[0];
    return null;
  } catch {
    const res = await exec(
      "zenity",
      ["--file-selection", "--title=Open Rich Note (.hnote)", "--file-filter=Herdr Rich Note (*.hnote) | *.hnote"],
      { timeout: 120_000 },
    ).catch(() => ({ code: 1, stdout: "" }));
    if (res.code !== 0 || !res.stdout) return null;
    return res.stdout.trim() || null;
  }
}

export async function pickSaveFolder(pickFolderFn) {
  try {
    return await pickFolderFn({ prompt: "Choose folder to save .hnote" });
  } catch {
    const res = await exec(
      "zenity",
      ["--file-selection", "--directory", "--title=Choose folder to save .hnote"],
      { timeout: 120_000 },
    ).catch(() => ({ code: 1, stdout: "" }));
    if (res.code !== 0 || !res.stdout) return null;
    return res.stdout.trim() || null;
  }
}

const PYTHON_PACK_HNOTE = `
import json, os, sys, zipfile

target_path, stage_assets_dir, manifest_path = sys.argv[1], sys.argv[2], sys.argv[3]
with open(manifest_path, "r", encoding="utf-8") as f:
    manifest = json.load(f)

parent = os.path.dirname(os.path.abspath(target_path))
if parent:
    os.makedirs(parent, exist_ok=True)

tmp_path = target_path + ".tmp." + str(os.getpid())
try:
    with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("note.md", manifest["markdown"].encode("utf-8"))
        zf.writestr("doc.json", manifest["docJson"].encode("utf-8"))
        zf.writestr("meta.json", json.dumps(manifest["meta"], ensure_ascii=False, indent=2).encode("utf-8"))
        bundle_path = manifest.get("bundlePath") or ""
        if bundle_path and os.path.isfile(bundle_path):
            zf.write(bundle_path, "history.bundle")
        for item in manifest["assets"]:
            src = os.path.join(stage_assets_dir, item["stagedName"])
            if os.path.isfile(src):
                zf.write(src, "assets/" + item["exportName"])
    os.replace(tmp_path, target_path)
finally:
    if os.path.exists(tmp_path):
        try:
            os.remove(tmp_path)
        except OSError:
            pass
`;

const PYTHON_UNPACK_HNOTE = `
import json, os, posixpath, sys, zipfile

archive_path, stage_assets_dir, out_bundle_path, max_bytes, max_images = (
    sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5])
)
os.makedirs(stage_assets_dir, exist_ok=True)

if not os.path.isfile(archive_path):
    raise SystemExit("Archive not found")
if os.path.getsize(archive_path) > max_bytes:
    raise SystemExit("Archive exceeds maximum allowed size")
if os.path.getsize(archive_path) == 0:
    print(json.dumps({"title": "", "markdown": "", "docJson": None, "hasBundle": False, "assets": []}))
    raise SystemExit(0)

def is_safe_entry(name):
    norm = posixpath.normpath(name)
    if norm.startswith("/") or norm == ".." or norm.startswith("../"):
        return False
    return True

title = ""
markdown = ""
doc_json = None
has_bundle = False
assets = []
total_uncompressed = 0

with zipfile.ZipFile(archive_path, "r") as zf:
    for info in zf.infolist():
        if info.is_dir():
            continue
        if not is_safe_entry(info.filename):
            raise SystemExit("Unsafe entry path in archive: " + info.filename)
        total_uncompressed += info.file_size
        if total_uncompressed > max_bytes * 2:
            raise SystemExit("Uncompressed archive exceeds safety limit")

    names = set(zf.namelist())
    if "meta.json" in names:
        try:
            meta = json.loads(zf.read("meta.json").decode("utf-8"))
            if isinstance(meta, dict):
                title = str(meta.get("title") or "")
        except Exception:
            pass

    if "doc.json" in names:
        try:
            doc_json = json.loads(zf.read("doc.json").decode("utf-8"))
        except Exception:
            doc_json = None

    if "note.md" in names:
        markdown = zf.read("note.md").decode("utf-8", errors="replace")

    if "history.bundle" in names:
        bundle_bytes = zf.read("history.bundle")
        with open(out_bundle_path, "wb") as bf:
            bf.write(bundle_bytes)
        has_bundle = True

    idx = 0
    for info in zf.infolist():
        if info.is_dir() or not info.filename.startswith("assets/"):
            continue
        idx += 1
        if idx > max_images:
            break
        base = os.path.basename(info.filename)
        if not base:
            continue
        staged_name = f"load-{idx:02d}-{base}"
        out_path = os.path.join(stage_assets_dir, staged_name)
        data = zf.read(info.filename)
        with open(out_path, "wb") as out_f:
            out_f.write(data)
        assets.append({
            "archivePath": info.filename,
            "assetName": base,
            "stagedName": staged_name,
            "sizeBytes": len(data),
        })

print(json.dumps({
    "title": title,
    "markdown": markdown,
    "docJson": doc_json,
    "hasBundle": has_bundle,
    "assets": assets,
}, ensure_ascii=False))
`;

export async function saveHnoteArchive({ targetPath, on = null, doc, token, bundlePath = null }) {
  const normalizedPath = targetPath.endsWith(".hnote") ? targetPath : `${targetPath}.hnote`;
  const { dir, assets } = await ensureStageDir(token);
  const ordered = computeOrderedAssets(doc.blocks);
  const markdown = serializeToMarkdown(doc, { imagePathPrefix: "assets/", includeTitle: false });
  const docJson = serializeDocJson(doc);

  const assetEntries = [];
  for (const chip of listImageChips(doc.blocks)) {
    const exportName = ordered.get(chip.id);
    if (exportName && chip.image.stagedName) {
      assetEntries.push({ stagedName: chip.image.stagedName, exportName });
    }
  }

  const manifest = {
    markdown,
    docJson,
    meta: {
      version: 3,
      title: String(doc.title || "Untitled Note").trim() || "Untitled Note",
      updatedAt: Date.now(),
    },
    bundlePath: bundlePath || null,
    assets: assetEntries,
  };
  const manifestPath = `${dir}/manifest.json`;
  await fs.writeFile(manifestPath, JSON.stringify(manifest));

  const localArchive = on ? `${dir}/remote-out.hnote` : normalizedPath;
  try {
    const res = await exec(
      "python3",
      ["-c", PYTHON_PACK_HNOTE, localArchive, assets, manifestPath],
      { timeout: 15_000 },
    );
    if (res.code !== 0) {
      throw new Error((res.stderr || res.stdout || "Failed to write .hnote archive").trim());
    }

    if (on) {
      const b64 = (await fs.readFile(localArchive)).toString("base64");
      const remoteRes = await exec(
        "sh",
        ["-c", 'mkdir -p -- "$(dirname "$1")" && printf "%s" "$2" | base64 -d > "$1"', "_", normalizedPath, b64],
        { on, timeout: 15_000 },
      );
      if (remoteRes.code !== 0) {
        throw new Error((remoteRes.stderr || "Failed to upload .hnote to remote host").trim());
      }
    }
  } finally {
    await fs.unlink(manifestPath).catch(() => null);
    if (on) await fs.unlink(localArchive).catch(() => null);
  }

  await recordRecentNote({ path: normalizedPath, title: manifest.meta.title, on });
  return normalizedPath;
}

export async function loadHnoteArchive({ sourcePath, on = null, token }) {
  await cleanupStageDir(token);
  const { dir, assets } = await ensureStageDir(token);

  let localArchive = sourcePath;
  if (on) {
    const remoteRes = await exec(
      "sh",
      ["-c", 'sz=$(wc -c < "$1"); [ "$sz" -le "$2" ] || { echo "TOO_LARGE"; exit 2; }; base64 -w 0 "$1" 2>/dev/null || base64 "$1"', "_", sourcePath, String(MAX_ARCHIVE_BYTES)],
      { on, timeout: 15_000 },
    );
    if (remoteRes.code !== 0) {
      if ((remoteRes.stdout || "").includes("TOO_LARGE")) {
        throw new Error("Remote .hnote exceeds 50 MB limit.");
      }
      throw new Error((remoteRes.stderr || "Cannot read remote .hnote").trim());
    }
    localArchive = `${dir}/remote-in.hnote`;
    const b64 = (remoteRes.stdout || "").replace(/\s+/g, "");
    const dec = await exec(
      "sh",
      ["-c", 'printf "%s" "$1" | base64 -d > "$2"', "_", b64, localArchive],
      { timeout: 6000 },
    );
    if (dec.code !== 0) throw new Error("Failed to decode remote .hnote");
  }

  const inBundlePath = `${dir}/in-history.bundle`;
  const res = await exec(
    "python3",
    ["-c", PYTHON_UNPACK_HNOTE, localArchive, assets, inBundlePath, String(MAX_ARCHIVE_BYTES), String(MAX_IMAGES)],
    { timeout: 15_000 },
  );
  if (on) await fs.unlink(localArchive).catch(() => null);
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || "Invalid or unreadable .hnote archive").trim());
  }

  const parsed = JSON.parse(res.stdout || "{}");
  const lookup = new Map();
  for (const asset of parsed.assets ?? []) {
    const ext = getExtension(asset.stagedName);
    const dims = await readImageDims(`${assets}/${asset.stagedName}`, ext);
    const entry = {
      assetName: asset.assetName,
      stagedName: asset.stagedName,
      relPath: `${stageRelPrefix(token)}/${asset.stagedName}`,
      width: dims.width,
      height: dims.height,
      sizeBytes: asset.sizeBytes || 0,
    };
    lookup.set(asset.archivePath, entry);
    lookup.set(asset.assetName, entry);
  }

  let title = (parsed.title || "").trim() || sourcePath.split("/").pop().replace(/\.hnote$/i, "") || "Untitled Note";
  let blocks;
  if (parsed.docJson) {
    const hydrated = hydrateDocJson(parsed.docJson, lookup);
    title = hydrated.title || title;
    blocks = hydrated.blocks;
  } else {
    blocks = parseMarkdownToBlocks(parsed.markdown || "", lookup);
  }

  await recordRecentNote({ path: sourcePath, title, on });
  return {
    title,
    blocks,
    bundlePath: parsed.hasBundle ? inBundlePath : null,
  };
}

export async function exportPromptMarkdown({ doc, token, pathMode = "abs" }) {
  const slug = slugifyTitle(doc.title);
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "-",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
    String(now.getSeconds()).padStart(2, "0"),
  ].join("");
  const exportDir = `${TEMP_EXPORT_ROOT}/${slug}-${stamp}-${randomUUID().slice(0, 4)}`;
  const exportAssets = `${exportDir}/assets`;

  const pruneScript = `
    umask 077
    mkdir -p -- "$1"
    chmod 700 -- "$1" 2>/dev/null || true
    find "$1" -mindepth 1 -maxdepth 1 -type d -mmin +1440 -exec rm -rf -- {} + 2>/dev/null || true
    count=$(find "$1" -mindepth 1 -maxdepth 1 -type d | wc -l)
    if [ "$count" -ge "$2" ]; then
      ls -1dt "$1"/*/ 2>/dev/null | tail -n +"$2" | while IFS= read -r old; do
        rm -rf -- "$old"
      done
    fi
    mkdir -p -- "$3"
  `;
  const prepRes = await exec(
    "sh",
    ["-c", pruneScript, "_", TEMP_EXPORT_ROOT, String(MAX_TEMP_EXPORTS), exportAssets],
    { timeout: 4000 },
  );
  if (prepRes.code !== 0) throw new Error(prepRes.stderr || "Failed to prepare export folder");

  const { assets: stageAssets } = await ensureStageDir(token);
  const ordered = computeOrderedAssets(doc.blocks);
  let imageCount = 0;

  for (const chip of listImageChips(doc.blocks)) {
    const exportName = ordered.get(chip.id);
    if (!exportName || !chip.image.stagedName) continue;
    const src = `${stageAssets}/${chip.image.stagedName}`;
    const dst = `${exportAssets}/${exportName}`;
    const cp = await exec("cp", ["-f", "--", src, dst], { timeout: 3000 });
    if (cp.code === 0) imageCount += 1;
  }

  const prefix = pathMode === "abs" ? `${exportAssets}/` : "./assets/";
  const markdown = serializeToMarkdown(doc, { imagePathPrefix: prefix, includeTitle: false });
  const mdPath = `${exportDir}/prompt.md`;
  const stagedMd = `${stageDirPath(token)}/export-prompt.md`;
  await fs.writeFile(stagedMd, markdown);
  const mvRes = await exec("mv", ["-f", "--", stagedMd, mdPath], { timeout: 3000 });
  if (mvRes.code !== 0) {
    await fs.unlink(stagedMd).catch(() => null);
    throw new Error((mvRes.stderr || "Failed to write exported prompt.md").trim());
  }

  return { dir: exportDir, mdPath, markdown, imageCount };
}

export async function loadRecentNotes() {
  try {
    const raw = await readTextFile(recentFilePath());
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, MAX_RECENT_NOTES) : [];
  } catch {
    return [];
  }
}

export async function recordRecentNote({ path, title, on = null }) {
  if (!path) return;
  try {
    await exec("mkdir", ["-p", "--", dataDirPath()], { timeout: 2000 });
    const prev = await loadRecentNotes();
    const entry = {
      path,
      title: title || path.split("/").pop(),
      on: on ?? null,
      at: Date.now(),
    };
    const next = [entry, ...prev.filter(item => item?.path !== path || (item?.on ?? null) !== (on ?? null))].slice(0, MAX_RECENT_NOTES);
    await fs.writeFile(recentFilePath(), JSON.stringify(next, null, 2) + "\n");
  } catch {}
}
