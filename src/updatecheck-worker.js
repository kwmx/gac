// Detached update-check worker (see versioncheck.js).
//
// Asks the npm registry for the latest published version of this package and
// its engines.node range, then records the result in ~/.gac/update-check.json.
// It sends nothing about the user: a plain GET for public package metadata.
// Every error is swallowed and checkedAt is still recorded, so an offline
// machine retries once a day instead of on every run.

import { getPackageName } from "./flags.js";
import { readUpdateCache, updateCheckPath, writeUpdateCache } from "./versioncheck.js";

const TIMEOUT_MS = 10000;

async function main() {
  const filePath = updateCheckPath();
  const cache = readUpdateCache(filePath);
  const next = { ...cache, checkedAt: new Date().toISOString() };
  try {
    const name = getPackageName().replace("/", "%2f");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const res = await fetch(`https://registry.npmjs.org/${name}/latest`, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.ok) {
      const manifest = await res.json();
      if (manifest && typeof manifest.version === "string") {
        next.latest = manifest.version;
        next.latestNodeRange = (manifest.engines && manifest.engines.node) || null;
      }
    }
  } catch (err) {
    // Offline, blocked, or timed out: keep the previous result.
  }
  writeUpdateCache(filePath, next);
}

main().finally(() => process.exit(0));
