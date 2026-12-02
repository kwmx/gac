import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseVersion,
  compareVersions,
  satisfiesRange,
  nodeVersionWarning,
  updateCheckEnabled,
  updateNotice,
  isCheckDue,
  runUpdateCheck,
  updateCheckPath,
  readUpdateCache,
  spawnUpdateCheck,
  CHECK_INTERVAL_MS,
} from "../src/versioncheck.js";
import { getNodeEngineRange } from "../src/flags.js";

const ENGINES = "^22.23.4 || ^24.22.1 || >=26.12.1";
const NOW = Date.parse("2026-12-02T12:00:00Z");
const hoursAgo = (h) => new Date(NOW - h * 3600 * 1000).toISOString();

test("parseVersion and compareVersions", () => {
  assert.deepEqual(parseVersion("v22.22.2"), [22, 22, 2]);
  assert.deepEqual(parseVersion("1.5.7"), [1, 5, 7]);
  assert.equal(parseVersion("nope"), null);
  assert.equal(compareVersions("1.5.7", "1.5.6"), 1);
  assert.equal(compareVersions("1.5.6", "1.10.0"), -1);
  assert.equal(compareVersions("2.0.0", "2.0.0"), 0);
});

test("satisfiesRange handles the shipped engines range", () => {
  assert.equal(satisfiesRange("22.22.2", ENGINES), false);
  assert.equal(satisfiesRange("22.23.4", ENGINES), true);
  assert.equal(satisfiesRange("v22.30.0", ENGINES), true);
  assert.equal(satisfiesRange("23.5.0", ENGINES), false);
  assert.equal(satisfiesRange("24.22.0", ENGINES), false);
  assert.equal(satisfiesRange("24.22.1", ENGINES), true);
  assert.equal(satisfiesRange("26.12.1", ENGINES), true);
  assert.equal(satisfiesRange("27.0.0", ENGINES), true);
  assert.equal(satisfiesRange("20.0.0", ENGINES), false);
});

test("satisfiesRange supports ~, AND ranges, and refuses to guess", () => {
  assert.equal(satisfiesRange("1.2.9", "~1.2.3"), true);
  assert.equal(satisfiesRange("1.3.0", "~1.2.3"), false);
  assert.equal(satisfiesRange("18.5.0", ">=18 <20"), null);
  assert.equal(satisfiesRange("18.5.0", ">=18.0.0 <20.0.0"), true);
  assert.equal(satisfiesRange("20.0.0", ">=18.0.0 <20.0.0"), false);
  assert.equal(satisfiesRange("1.0.0", "latest"), null);
  assert.equal(satisfiesRange("1.0.0", null), null);
});

test("the package declares an engines range the checker understands", () => {
  const range = getNodeEngineRange();
  assert.ok(range);
  assert.notEqual(satisfiesRange(process.versions.node, range), null);
});

test("nodeVersionWarning only fires on an unsupported Node.js", () => {
  const warning = nodeVersionWarning({ appVersion: "1.5.7", nodeVersion: "22.22.2", range: ENGINES });
  assert.match(warning, /requires Node\.js \^22\.23\.4/);
  assert.match(warning, /v22\.22\.2/);
  assert.equal(nodeVersionWarning({ appVersion: "1.5.7", nodeVersion: "22.23.5", range: ENGINES }), null);
  assert.equal(nodeVersionWarning({ appVersion: "1.5.7", nodeVersion: "22.22.2", range: null }), null);
  assert.equal(
    nodeVersionWarning({
      appVersion: "1.5.7",
      nodeVersion: "22.22.2",
      range: ENGINES,
      env: { GAC_SKIP_NODE_CHECK: "1" },
    }),
    null
  );
});

test("updateCheckEnabled respects TTY, config and opt-out variables", () => {
  assert.equal(updateCheckEnabled({ env: {}, config: {}, interactive: true }), true);
  assert.equal(updateCheckEnabled({ env: {}, config: {}, interactive: false }), false);
  assert.equal(updateCheckEnabled({ env: {}, config: { updateCheck: false }, interactive: true }), false);
  for (const env of [{ CI: "true" }, { GAC_NO_UPDATE_CHECK: "1" }, { NO_UPDATE_NOTIFIER: "1" }, { DO_NOT_TRACK: "1" }]) {
    assert.equal(updateCheckEnabled({ env, config: {}, interactive: true }), false);
  }
});

test("isCheckDue after a day or with no cache", () => {
  assert.equal(isCheckDue({}, NOW), true);
  assert.equal(isCheckDue({ checkedAt: hoursAgo(1) }, NOW), false);
  assert.equal(isCheckDue({ checkedAt: new Date(NOW - CHECK_INTERVAL_MS).toISOString() }, NOW), true);
});

test("updateNotice mentions newer releases once a day, with Node.js advice", () => {
  const base = { appVersion: "1.5.7", nodeVersion: "22.23.5", packageName: "@alhisan/gac", now: NOW };
  assert.equal(updateNotice({ ...base, cache: {} }), null);
  assert.equal(updateNotice({ ...base, cache: { latest: "1.5.7" } }), null);
  assert.equal(updateNotice({ ...base, cache: { latest: "1.5.6" } }), null);

  const notice = updateNotice({ ...base, cache: { latest: "1.6.0" } });
  assert.match(notice, /1\.5\.7 -> 1\.6\.0/);
  assert.match(notice, /npm i -g @alhisan\/gac/);
  assert.doesNotMatch(notice, /requires Node/);

  assert.equal(updateNotice({ ...base, cache: { latest: "1.6.0", notifiedAt: hoursAgo(2) } }), null);
  assert.ok(updateNotice({ ...base, cache: { latest: "1.6.0", notifiedAt: hoursAgo(25) } }));

  const nodeNotice = updateNotice({
    ...base,
    nodeVersion: "22.22.2",
    cache: { latest: "1.6.0", latestNodeRange: ENGINES },
  });
  assert.match(nodeNotice, /requires Node\.js .* \(you have v22\.22\.2\)/);
});

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gac-update-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test("runUpdateCheck spawns a refresh when due and prints nothing without data", (t) => {
  const home = tempHome(t);
  const writes = [];
  let spawned = 0;
  runUpdateCheck({
    appVersion: "1.5.7",
    nodeVersion: "22.23.5",
    packageName: "@alhisan/gac",
    env: {},
    config: {},
    interactive: true,
    homeDir: home,
    now: NOW,
    write: (s) => writes.push(s),
    spawn: () => {
      spawned += 1;
    },
  });
  assert.equal(spawned, 1);
  assert.deepEqual(writes, []);
});

test("runUpdateCheck shows a cached notice once and records it", (t) => {
  const home = tempHome(t);
  const file = updateCheckPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ checkedAt: hoursAgo(1), latest: "1.6.0" }));
  const writes = [];
  let spawned = 0;
  const opts = {
    appVersion: "1.5.7",
    nodeVersion: "22.23.5",
    packageName: "@alhisan/gac",
    env: {},
    config: {},
    interactive: true,
    homeDir: home,
    now: NOW,
    write: (s) => writes.push(s),
    spawn: () => {
      spawned += 1;
    },
  };
  runUpdateCheck(opts);
  runUpdateCheck(opts);
  assert.equal(writes.length, 1);
  assert.match(writes[0], /1\.6\.0/);
  assert.equal(spawned, 0, "a fresh cache needs no refresh");
  assert.ok(readUpdateCache(file).notifiedAt);
});

test("runUpdateCheck does nothing when disabled", (t) => {
  const home = tempHome(t);
  let called = false;
  runUpdateCheck({
    appVersion: "1.5.7",
    nodeVersion: "22.23.5",
    packageName: "@alhisan/gac",
    env: { GAC_NO_UPDATE_CHECK: "1" },
    config: {},
    interactive: true,
    homeDir: home,
    now: NOW,
    write: () => {
      called = true;
    },
    spawn: () => {
      called = true;
    },
  });
  assert.equal(called, false);
  assert.equal(fs.existsSync(updateCheckPath(home)), false);
});

test("spawnUpdateCheck launches a detached, unref'd worker and swallows failures", () => {
  const calls = [];
  let unrefd = false;
  const ok = spawnUpdateCheck({
    execPath: "/usr/bin/node",
    spawn: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { unref: () => { unrefd = true; } };
    },
  });
  assert.equal(ok, true);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.stdio, "ignore");
  assert.match(calls[0].args[0], /updatecheck-worker\.js$/);
  assert.equal(unrefd, true);
  assert.equal(spawnUpdateCheck({ spawn: () => { throw new Error("no"); } }), false);
});
