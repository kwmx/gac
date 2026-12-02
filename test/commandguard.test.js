import { test } from "node:test";
import assert from "node:assert/strict";
import {
  findDestructiveCommand,
  splitCommandSegments,
  stripWrappers,
  normalizeTargetPath,
  criticalPathLabel,
} from "../src/commandguard.js";
import { findBlockedCommand, loadBlockedCommands } from "../src/runbook.js";

const DESTRUCTIVE = [
  "rm -rf /",
  "rm -fr /",
  "rm -r -f /",
  "rm -R /",
  "rm --recursive --force /",
  "rm -rf -- /",
  "rm --no-preserve-root -rf /",
  "sudo rm -rf /*",
  "sudo -u root rm -Rf //",
  "doas rm -rf /etc",
  "env X=1 rm -rf /usr",
  "FOO=bar rm -rf /var/",
  "nohup rm -rf /boot &",
  "timeout 5 rm -rf /var",
  "\\rm -rf /",
  "/bin/rm -rf /etc/",
  "rm -rf ~",
  "rm -rf ~/",
  "rm -rf ~/*",
  'rm -rf "$HOME"',
  "rm -rf ${HOME}/",
  "rm -rf /home/someone",
  "rm -rf /Users/someone/",
  "cd /tmp && rm -rf ~",
  "ls; rm -rf /",
  "true || rm -rf /",
  "echo $(rm -rf /)",
  "echo `rm -rf /`",
  'bash -c "rm -rf /"',
  "sudo sh -lc 'rm -rf /*'",
  "eval rm -rf /",
  "find / -delete",
  "find ~ -type f -exec rm {} +",
  "find -L /usr -name x -execdir rm -f {} ;",
  "chmod -R 777 /",
  "chmod --recursive 000 /etc",
  "chown -R me:me /usr",
  "chgrp -R staff /",
  "mv ~ /tmp/x",
  "mv / /dev/null",
];

const SAFE = [
  "rm -rf node_modules",
  "rm -rf ./build",
  "rm -rf /tmp/foo",
  "rm -rf ~/projects/x/build",
  "sudo rm -rf /var/lib/apt/lists/*",
  'rm -rf "$HOME/.cache/foo"',
  "rm -rf ~/.cache/*",
  "rm /etc/foo.conf",
  "rm -f /tmp/x",
  "chmod -R 755 ./dist",
  "chmod 755 /usr/local/bin/tool",
  "find . -name '*.pyc' -delete",
  "find /tmp -mtime +7 -delete",
  "find / -name passwd",
  "mv ~/a.txt ~/b.txt",
  "ls -la /",
  "git rm -r --cached .",
  "npm run build",
  "echo 'rm -rf /'",
];

for (const command of DESTRUCTIVE) {
  test(`structural guard blocks: ${command}`, () => {
    const result = findDestructiveCommand(command);
    assert.ok(result, `expected ${command} to be flagged`);
    assert.equal(result.pattern, "structural");
    assert.ok(result.reason.length > 0);
  });
}

for (const command of SAFE) {
  test(`structural guard allows: ${command}`, () => {
    assert.equal(findDestructiveCommand(command), null);
  });
}

test("splitCommandSegments honors quotes, escapes and separators", () => {
  assert.deepEqual(splitCommandSegments(`echo "a b" 'c;d' e\\ f`), [
    ["echo", "a b", "c;d", "e f"],
  ]);
  assert.deepEqual(splitCommandSegments("a && b | c; d"), [["a"], ["b"], ["c"], ["d"]]);
  assert.deepEqual(splitCommandSegments("echo $(rm -rf /)"), [["echo"], ["rm", "-rf", "/"]]);
});

test("stripWrappers removes sudo/env/timeout and their options", () => {
  assert.deepEqual(stripWrappers(["sudo", "-u", "root", "-E", "rm", "x"]), ["rm", "x"]);
  assert.deepEqual(stripWrappers(["env", "A=1", "B=2", "rm", "x"]), ["rm", "x"]);
  assert.deepEqual(stripWrappers(["timeout", "-s", "KILL", "5", "rm", "x"]), ["rm", "x"]);
  assert.deepEqual(stripWrappers(["X=1", "nice", "-n", "5", "rm"]), ["rm"]);
});

test("normalizeTargetPath canonicalizes root and home spellings", () => {
  assert.equal(normalizeTargetPath("/*"), "/");
  assert.equal(normalizeTargetPath("//"), "/");
  assert.equal(normalizeTargetPath("/."), "/");
  assert.equal(normalizeTargetPath("~/"), "~");
  assert.equal(normalizeTargetPath("$HOME/*"), "~");
  assert.equal(normalizeTargetPath("${HOME}"), "~");
  assert.equal(normalizeTargetPath("/usr/"), "/usr");
  assert.equal(normalizeTargetPath("$HOMEDIR"), "$HOMEDIR");
});

test("criticalPathLabel flags top-level system dirs and user homes only", () => {
  assert.equal(criticalPathLabel("/"), "the root filesystem");
  assert.equal(criticalPathLabel("~"), "the home directory");
  assert.equal(criticalPathLabel("/etc/"), "/etc");
  assert.equal(criticalPathLabel("/home/alice"), "/home/alice");
  assert.equal(criticalPathLabel("/home/alice/project"), null);
  assert.equal(criticalPathLabel("/usr/local/lib"), null);
});

test("findBlockedCommand applies the structural guard even with an empty list", () => {
  const blocked = findBlockedCommand("rm -fr /", []);
  assert.ok(blocked);
  assert.equal(blocked.pattern, "structural");
});

test("findBlockedCommand still uses the shipped regex list", () => {
  const blocked = findBlockedCommand("mkfs.ext4 /dev/sda1", loadBlockedCommands());
  assert.ok(blocked);
  assert.notEqual(blocked.pattern, "structural");
});
