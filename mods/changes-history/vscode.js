export const VSCODE_PROFILE = "herdr-scm";
export const VSCODE_DISABLED_AI_EXTENSIONS = [
  "GitHub.copilot-chat",
  "TypeScriptTeam.jsts-chat-features",
];
export const VSCODE_PLAIN_SETTINGS = {
  "chat.disableAIFeatures": true,
  "chat.agent.enabled": false,
  "chat.agentsControl.enabled": "hidden",
  "chat.commandCenter.enabled": false,
  "editor.inlineSuggest.enabled": false,
  "workbench.secondarySideBar.defaultVisibility": "hidden",
};

const VSCODE_TIMEOUT_MS = 15000;
const PROFILE_SYNC_TIMEOUT_MS = 3000;

const PROFILE_SYNC_SCRIPT = `
const fs = require("fs");
const os = require("os");
const path = require("path");
const profileName = process.argv[1];
const defaults = JSON.parse(process.argv[2]);
const configBase = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
const userDir = path.join(configBase, "Code", "User");
const storagePath = path.join(userDir, "globalStorage", "storage.json");
if (!fs.existsSync(storagePath)) {
  process.stdout.write("missing");
  process.exit(0);
}
const storage = JSON.parse(fs.readFileSync(storagePath, "utf8"));
const profiles = Array.isArray(storage.userDataProfiles) ? storage.userDataProfiles : [];
const match = profiles.find(p => p && p.name === profileName && typeof p.location === "string" && p.location.length > 0);
if (!match) {
  process.stdout.write("missing");
  process.exit(0);
}
const profileDir = path.join(userDir, "profiles", match.location);
const settingsPath = path.join(profileDir, "settings.json");
let current = {};
if (fs.existsSync(settingsPath)) {
  const raw = fs.readFileSync(settingsPath, "utf8").trim();
  if (raw.length > 0) {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      process.stdout.write("error");
      process.exit(0);
    }
    current = parsed;
  }
}
let changed = false;
for (const [key, value] of Object.entries(defaults)) {
  if (current[key] !== value) {
    current[key] = value;
    changed = true;
  }
}
if (!changed) {
  process.stdout.write("unchanged");
  process.exit(0);
}
fs.mkdirSync(profileDir, { recursive: true });
fs.writeFileSync(settingsPath, JSON.stringify(current, null, 2) + "\\n", "utf8");
process.stdout.write("synced");
`.trim();

export function buildVSCodeArgs({ root, file = null, profile = VSCODE_PROFILE }) {
  const targetPaths = file ? [root, `${root}/${file}`] : [root];
  const disabledExtensionFlags = VSCODE_DISABLED_AI_EXTENSIONS.flatMap(id => [
    "--disable-extension",
    id,
  ]);
  return [
    "--new-window",
    "--profile",
    profile,
    "--disable-extensions",
    ...disabledExtensionFlags,
    "--",
    ...targetPaths,
  ];
}

export async function syncPlainProfileSettings(exec, profileName = VSCODE_PROFILE) {
  try {
    const result = await exec(
      "node",
      ["-e", PROFILE_SYNC_SCRIPT, profileName, JSON.stringify(VSCODE_PLAIN_SETTINGS)],
      { timeout: PROFILE_SYNC_TIMEOUT_MS },
    );
    if (result.code !== 0) return "error";
    const status = (result.stdout || "").trim();
    return status || "error";
  } catch {
    return "error";
  }
}

export async function openInVSCode(exec, { root, on, file = null }) {
  if (!root) {
    return { ok: false, error: "No repository open" };
  }
  if (on) {
    return { ok: false, error: "Open in VS Code is only available for local repositories" };
  }

  const syncStatus = await syncPlainProfileSettings(exec, VSCODE_PROFILE);
  const args = buildVSCodeArgs({ root, file });
  try {
    const launchResult = await exec("code", args, { timeout: VSCODE_TIMEOUT_MS });
    const isSuccess = launchResult.code === 0;
    if (isSuccess && syncStatus === "missing") {
      await syncPlainProfileSettings(exec, VSCODE_PROFILE);
    }
    const errorMessage = isSuccess
      ? null
      : (launchResult.stderr || launchResult.stdout || "Failed to launch VS Code").trim();
    return { ok: isSuccess, error: errorMessage };
  } catch (error) {
    return { ok: false, error: String(error?.message || error || "Failed to launch VS Code") };
  }
}
