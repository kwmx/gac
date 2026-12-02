// Structural destructive-command detection.
//
// blocked_commands.json matches literal spellings, so `rm -fr /`,
// `rm -r -f /`, `rm --recursive --force /` or `sudo rm -rf /*` slip past a
// pattern written for `rm -rf /`. This module splits a command line into shell
// segments and words (quote- and escape-aware), strips wrappers such as
// `sudo` / `env` / `nohup`, and then inspects what the command actually does:
// which flags are set and which paths it targets. It is a guardrail for
// model-proposed commands, not a sandbox: anything it cannot see (command
// substitution results, variables other than $HOME, stdin fed to xargs) is
// left to the regex list and the user's approval gate.

const MAX_DEPTH = 3;

// Top-level directories whose recursive removal, recursive permission change,
// or relocation breaks the system or wipes user data.
const CRITICAL_PATHS = new Set([
  "/",
  "~",
  "/home",
  "/Users",
  "/root",
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/lib",
  "/lib32",
  "/lib64",
  "/opt",
  "/proc",
  "/sbin",
  "/srv",
  "/sys",
  "/usr",
  "/var",
  "/System",
  "/Library",
  "/Applications",
  "/private",
  "/Volumes",
]);

// Commands that run another command; their own options are skipped so the
// wrapped command is what gets inspected. Values list options that consume
// the following word.
const WRAPPERS = {
  sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-T", "-R"],
  doas: ["-u", "-C"],
  env: ["-u", "-C", "-S", "--unset", "--chdir", "--split-string"],
  nohup: [],
  time: ["-f", "-o", "--format", "--output"],
  nice: ["-n", "--adjustment"],
  ionice: ["-c", "-n", "-t", "-p"],
  stdbuf: ["-i", "-o", "-e"],
  command: [],
  builtin: [],
  exec: ["-a"],
  timeout: ["-s", "-k", "--signal", "--kill-after"],
  busybox: [],
};

// Wrappers whose first positional argument is not the wrapped command.
const WRAPPER_POSITIONAL_ARGS = { timeout: 1 };

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "ash"]);

// Split a command line into segments (separated by ; & | newlines and
// subshell/substitution boundaries), each a list of words with quotes and
// backslash escapes removed. Expansions are left as literal text.
export function splitCommandSegments(command) {
  const text = String(command || "");
  const segments = [];
  let words = [];
  let word = "";
  let inWord = false;
  let quote = null;

  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length) segments.push(words);
    words = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < text.length && '"\\$`'.includes(text[i + 1])) {
        word += text[i + 1];
        i += 1;
      } else {
        word += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < text.length && text[i + 1] !== "\n") {
        word += text[i + 1];
        inWord = true;
      }
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t") {
      endWord();
      continue;
    }
    if (";&|\n()`".includes(ch)) {
      // `$(` opens a command substitution: drop the dangling `$`.
      if (ch === "(" && inWord && word.endsWith("$")) {
        word = word.slice(0, -1);
        if (!word) inWord = false;
      }
      endSegment();
      continue;
    }
    word += ch;
    inWord = true;
  }
  endSegment();
  return segments;
}

function basename(word) {
  const parts = String(word).split("/");
  return parts[parts.length - 1];
}

function isAssignment(word) {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

// Drop leading variable assignments, `{`, `!`, and wrapper commands (with
// their options) so words[0] is the command that actually runs.
export function stripWrappers(words) {
  let rest = words.slice();
  for (let guard = 0; guard < 16 && rest.length; guard += 1) {
    const first = rest[0];
    if (first === "{" || first === "}" || first === "!" || isAssignment(first)) {
      rest = rest.slice(1);
      continue;
    }
    const name = basename(first);
    if (!Object.prototype.hasOwnProperty.call(WRAPPERS, name)) break;
    const valued = WRAPPERS[name];
    let i = 1;
    while (i < rest.length) {
      const w = rest[i];
      if (w === "--") {
        i += 1;
        break;
      }
      if (!w.startsWith("-") || w === "-") break;
      i += valued.includes(w) ? 2 : 1;
    }
    i += WRAPPER_POSITIONAL_ARGS[name] || 0;
    rest = rest.slice(i);
  }
  return rest;
}

// Reduce a path argument to a canonical form for comparison: $HOME / ${HOME}
// become ~, duplicate slashes collapse, and trailing /, /., /* and /.* are
// removed (so `/*` and `~/` compare as `/` and `~`).
export function normalizeTargetPath(word) {
  let p = String(word || "");
  p = p.replace(/^(\$HOME|\$\{HOME\})(?=\/|$)/, "~");
  p = p.replace(/\/{2,}/g, "/");
  for (;;) {
    const next = p.replace(/\/(\*|\.\*|\.)$/, "").replace(/(.)\/+$/, "$1");
    if (next === p) break;
    p = next;
  }
  return p === "" ? "/" : p;
}

// A human-readable label when the path is critical, otherwise null.
export function criticalPathLabel(word) {
  const p = normalizeTargetPath(word);
  if (CRITICAL_PATHS.has(p)) {
    if (p === "/") return "the root filesystem";
    if (p === "~") return "the home directory";
    return p;
  }
  // A user's home directory: /home/<user>, /Users/<user>, ~<user>.
  if (/^\/(home|Users)\/[^/]+$/.test(p)) return p;
  if (/^~[A-Za-z0-9_.-]+$/.test(p)) return p;
  return null;
}

function splitOptions(args) {
  const options = [];
  const positionals = [];
  let ended = false;
  for (const a of args) {
    if (!ended && a === "--") {
      ended = true;
    } else if (!ended && a.startsWith("-") && a.length > 1) {
      options.push(a);
    } else {
      positionals.push(a);
    }
  }
  return { options, positionals };
}

function hasShortFlag(options, letters) {
  return options.some(
    (o) => !o.startsWith("--") && [...o.slice(1)].some((c) => letters.includes(c))
  );
}

function firstCritical(paths) {
  for (const p of paths) {
    const label = criticalPathLabel(p);
    if (label) return label;
  }
  return null;
}

function checkRm(args) {
  const { options, positionals } = splitOptions(args);
  if (options.includes("--no-preserve-root")) {
    return "--no-preserve-root disables rm's protection for the root filesystem.";
  }
  const recursive = options.includes("--recursive") || hasShortFlag(options, "rR");
  if (!recursive) return null;
  const label = firstCritical(positionals);
  return label ? `Recursive delete of ${label} is destructive.` : null;
}

function checkRecursiveOwnership(cmd, args) {
  const { options, positionals } = splitOptions(args);
  const recursive = options.includes("--recursive") || hasShortFlag(options, "R");
  if (!recursive) return null;
  // The first positional is the mode / owner / group, unless --reference is used.
  const usesReference = options.some((o) => o.startsWith("--reference"));
  const targets = usesReference ? positionals : positionals.slice(1);
  const label = firstCritical(targets);
  return label ? `Recursive ${cmd} on ${label} can break the system.` : null;
}

const DELETING_EXEC = new Set(["rm", "shred", "unlink", "rmdir"]);

function checkFind(args) {
  const paths = [];
  let i = 0;
  // Leading -H/-L/-P options come before the start paths.
  while (i < args.length && ["-H", "-L", "-P"].includes(args[i])) i += 1;
  while (i < args.length && !/^[-(!]/.test(args[i])) {
    paths.push(args[i]);
    i += 1;
  }
  if (!paths.length) paths.push(".");
  const expr = args.slice(i);
  let deletes = expr.includes("-delete");
  for (let j = 0; j < expr.length - 1 && !deletes; j += 1) {
    if (["-exec", "-execdir", "-ok", "-okdir"].includes(expr[j])) {
      deletes = DELETING_EXEC.has(basename(expr[j + 1]));
    }
  }
  if (!deletes) return null;
  const label = firstCritical(paths);
  return label ? `Deleting files across ${label} with find is destructive.` : null;
}

function checkMv(args) {
  const { positionals } = splitOptions(args);
  if (positionals.length < 2) return null;
  const label = firstCritical(positionals.slice(0, -1));
  return label ? `Moving ${label} breaks the system or loses data.` : null;
}

function analyzeWords(words, depth) {
  const rest = stripWrappers(words);
  if (!rest.length) return null;
  const cmd = basename(rest[0]);
  const args = rest.slice(1);

  if (cmd === "rm") return checkRm(args);
  if (cmd === "chmod" || cmd === "chown" || cmd === "chgrp") {
    return checkRecursiveOwnership(cmd, args);
  }
  if (cmd === "find") return checkFind(args);
  if (cmd === "mv") return checkMv(args);

  if (depth < MAX_DEPTH) {
    // `bash -c "..."`, `sh -lc '...'`: inspect the inline script too.
    if (SHELLS.has(cmd)) {
      for (let i = 0; i < args.length - 1; i += 1) {
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(args[i])) {
          return analyzeCommand(args[i + 1], depth + 1);
        }
      }
    }
    if (cmd === "eval") return analyzeCommand(args.join(" "), depth + 1);
  }
  return null;
}

function analyzeCommand(command, depth) {
  for (const words of splitCommandSegments(command)) {
    const reason = analyzeWords(words, depth);
    if (reason) return reason;
  }
  return null;
}

// Returns { pattern, reason } when the command would destroy data or break
// the system, otherwise null. Shaped like a blocked_commands.json entry so
// callers can treat both the same way.
export function findDestructiveCommand(command) {
  const reason = analyzeCommand(command, 0);
  return reason ? { pattern: "structural", reason } : null;
}
