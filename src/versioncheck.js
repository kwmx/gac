// Node.js compatibility warning and the "update available" notice.
//
// Both exist because npm fails quietly here: on a Node.js release older than
// package.json engines.node, `npm i -g @alhisan/gac` silently resolves to the
// newest release whose engines still match, so users stay on old versions
// without being told why.
//
// The update check never runs in the foreground. When the cached result is
// older than a day, the CLI spawns updatecheck-worker.js detached (like the
// telemetry flush), which asks the npm registry for the latest version and
// writes ~/.gac/update-check.json. The notice is shown from that cache on a
// later run, at most once a day, on stderr, and only in an interactive terminal.

import fs from "fs";
import os from "os";
import path from "path";
import { spawn as defaultSpawn } from "child_process";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(__dirname, "updatecheck-worker.js");

export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const NOTIFY_INTERVAL_MS = 24 * 60 * 60 * 1000;

// ─────────────────────────────────────────────────────────────────
// Minimal semver: enough for engines ranges like
// "^22.23.4 || ^24.22.1 || >=26.12.1".
// ─────────────────────────────────────────────────────────────────

export function parseVersion(value) {
  const match = String(value || "")
    .trim()
    .replace(/^[v=]/, "")
    .match(/^(\d+)\.(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function compareVersions(a, b) {
  const va = Array.isArray(a) ? a : parseVersion(a);
  const vb = Array.isArray(b) ? b : parseVersion(b);
  if (!va || !vb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (va[i] !== vb[i]) return va[i] < vb[i] ? -1 : 1;
  }
  return 0;
}

// true / false, or null when the comparator is not understood.
function satisfiesComparator(version, comparator) {
  if (comparator === "" || comparator === "*" || comparator === "x") return true;
  const match = comparator.match(/^(\^|~|>=|<=|>|<|=)?\s*(.+)$/);
  if (!match) return null;
  const op = match[1] || "=";
  const base = parseVersion(match[2]);
  if (!base) return null;
  const cmp = compareVersions(version, base);
  switch (op) {
    case ">=":
      return cmp >= 0;
    case ">":
      return cmp > 0;
    case "<=":
      return cmp <= 0;
    case "<":
      return cmp < 0;
    case "=":
      return cmp === 0;
    case "~":
      return cmp >= 0 && version[0] === base[0] && version[1] === base[1];
    case "^":
      if (cmp < 0) return false;
      if (base[0] > 0) return version[0] === base[0];
      if (base[1] > 0) return version[0] === 0 && version[1] === base[1];
      return version[0] === 0 && version[1] === 0 && version[2] === base[2];
    default:
      return null;
  }
}

// true / false, or null when the range (or version) cannot be evaluated, so
// callers never warn on something they could not actually check.
export function satisfiesRange(versionText, range) {
  const version = parseVersion(versionText);
  if (!version || !range || typeof range !== "string") return null;
  let understood = false;
  for (const part of range.split("||")) {
    const comparators = part.trim().split(/\s+/).filter(Boolean);
    let all = true;
    let partUnderstood = true;
    for (const comparator of comparators.length ? comparators : ["*"]) {
      const ok = satisfiesComparator(version, comparator);
      if (ok === null) partUnderstood = false;
      else if (!ok) all = false;
    }
    if (!partUnderstood) continue;
    understood = true;
    if (all) return true;
  }
  return understood ? false : null;
}

// ─────────────────────────────────────────────────────────────────
// Node.js compatibility warning
// ─────────────────────────────────────────────────────────────────

export function nodeVersionWarning({ appVersion, nodeVersion, range, env = {} }) {
  if (env.GAC_SKIP_NODE_CHECK) return null;
  if (satisfiesRange(nodeVersion, range) !== false) return null;
  const node = String(nodeVersion).startsWith("v") ? nodeVersion : `v${nodeVersion}`;
  return (
    `Warning: gac ${appVersion} requires Node.js ${range}, but this is Node.js ${node}.\n` +
    "Upgrade Node.js: older releases miss security fixes, and npm will keep installing\n" +
    "older gac versions (without telling you) until you do.\n"
  );
}

// ─────────────────────────────────────────────────────────────────
// Update check
// ─────────────────────────────────────────────────────────────────

export function updateCheckPath(homeDir = os.homedir()) {
  return path.join(homeDir, ".gac", "update-check.json");
}

export function updateCheckEnabled({ env = {}, config = {}, interactive }) {
  if (!interactive) return false;
  if (config.updateCheck === false) return false;
  return !(
    env.CI ||
    env.GAC_NO_UPDATE_CHECK ||
    env.NO_UPDATE_NOTIFIER ||
    env.DO_NOT_TRACK === "1" ||
    env.DO_NOT_TRACK === "true"
  );
}

export function readUpdateCache(filePath, fsImpl = fs) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (err) {
    return {};
  }
}

export function writeUpdateCache(filePath, cache, fsImpl = fs) {
  try {
    fsImpl.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp-${process.pid}`;
    fsImpl.writeFileSync(tmp, JSON.stringify(cache, null, 2), { mode: 0o600 });
    fsImpl.renameSync(tmp, filePath);
    return true;
  } catch (err) {
    return false;
  }
}

function ageMs(iso, now) {
  const t = Date.parse(iso || "");
  return Number.isNaN(t) ? Infinity : now - t;
}

export function isCheckDue(cache, now) {
  return ageMs(cache.checkedAt, now) >= CHECK_INTERVAL_MS;
}

// The notice text when the cache knows of a newer release and the user was
// not already told within the last day; otherwise null.
export function updateNotice({ cache, appVersion, nodeVersion, packageName, now }) {
  if (!cache.latest || compareVersions(cache.latest, appVersion) <= 0) return null;
  if (!parseVersion(appVersion)) return null;
  if (ageMs(cache.notifiedAt, now) < NOTIFY_INTERVAL_MS) return null;
  let text = `Update available: gac ${appVersion} -> ${cache.latest}. Run: npm i -g ${packageName}\n`;
  if (cache.latestNodeRange && satisfiesRange(nodeVersion, cache.latestNodeRange) === false) {
    const node = String(nodeVersion).startsWith("v") ? nodeVersion : `v${nodeVersion}`;
    text +=
      `gac ${cache.latest} requires Node.js ${cache.latestNodeRange} (you have ${node}); ` +
      "upgrade Node.js first or npm will not install it.\n";
  }
  return text;
}

export function spawnUpdateCheck(options = {}) {
  const spawnImpl = options.spawn || defaultSpawn;
  try {
    const child = spawnImpl(options.execPath || process.execPath, [WORKER_PATH], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: options.env || process.env,
    });
    if (child && typeof child.unref === "function") child.unref();
    return true;
  } catch (err) {
    return false;
  }
}

// Runs at startup: shows a pending notice and starts a background refresh
// when one is due. Never throws and never waits on the network.
export function runUpdateCheck({
  appVersion,
  nodeVersion,
  packageName,
  env,
  config,
  interactive,
  homeDir,
  now = Date.now(),
  write,
  spawn = spawnUpdateCheck,
  fsImpl = fs,
}) {
  try {
    if (!updateCheckEnabled({ env, config, interactive })) return;
    const filePath = updateCheckPath(homeDir);
    const cache = readUpdateCache(filePath, fsImpl);
    const notice = updateNotice({ cache, appVersion, nodeVersion, packageName, now });
    if (notice) {
      write(notice);
      writeUpdateCache(filePath, { ...cache, notifiedAt: new Date(now).toISOString() }, fsImpl);
    }
    if (isCheckDue(cache, now)) spawn({ env });
  } catch (err) {
    // An update check must never break a command.
  }
}
