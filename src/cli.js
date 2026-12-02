import terminalKit from "terminal-kit";
import process from "process";
import { randomUUID } from "crypto";
import { chatCompletion, listModels, getActiveModel, getActiveModelKey } from "./gpt4all.js";
import {
  getConfigPath,
  loadConfig,
  setConfigValue,
  getConfigValue,
  redactConfig,
  redactApiKey,
  isSecretConfigKey,
  resolveApiKey,
} from "./config.js";
import { loginCodex, logoutCodex, codexAuthStatus } from "./codexauth.js";
import { maskApiKey } from "./configtui.js";
import { createMarkdownRenderer } from "./markdown.js";
import { runChat } from "./chat.js";
import {
  parseArgs,
  printHelp,
  getVersion,
  getPackageName,
  getNodeEngineRange,
} from "./flags.js";
import { nodeVersionWarning, runUpdateCheck } from "./versioncheck.js";
import {
  buildSystemPrompt,
  normalizeDefaultAction,
  defaultPromptForFiles,
} from "./prompts.js";
import { buildDirectoryContext } from "./sysinfo.js";
import {
  readPipedStdin,
  readFileContexts,
  formatFileContexts,
  attachInputToPrompt,
  truncateForContext,
} from "./input.js";
import {
  resolveContextWindow,
  resolveMaxTokens,
  contextBudget,
  estimateTokens,
} from "./contextwindow.js";
import { runRunbook } from "./runbook.js";
import { runCommit } from "./commit.js";
import { runFix } from "./fix.js";
import { runCompletions } from "./completions.js";
import { runConfigTui } from "./configtui.js";
import { createTelemetry } from "./telemetry/index.js";
import { CONSENT_STATEMENT } from "./telemetry/consent.js";
import { spawnBackgroundFlush } from "./telemetry/background.js";
import { runTelemetryCommand } from "./telemetrycli.js";
import { sizeBucket, countBucket, inputMode } from "./telemetry/buckets.js";
import { forceExitFromCtrlC, promptYesNo } from "./tui.js";

const { terminal: term } = terminalKit;

const PROMPT_MODES = new Set(["ask", "suggest", "explain"]);

// Top-level commands whose first interactive use may trigger the one-time
// telemetry consent notice.
export const PROMPT_ELIGIBLE_ACTIONS = new Set([
  "ask",
  "suggest",
  "explain",
  "prompt",
  "chat",
  "runbook",
  "commit",
  "fix",
]);

async function runSinglePrompt(mode, prompt, config, extras = {}) {
  const piped = extras.piped || null;
  const files = extras.files || [];
  const telemetry = extras.telemetry;
  const contextWindow = await resolveContextWindow(config);
  const maxTokens = await resolveMaxTokens(config);
  const system = buildSystemPrompt(mode, config);

  // Character budget for attached context (piped input and files), sized so
  // the whole prompt still fits the model's context window.
  const budgetTokens = contextBudget(contextWindow, maxTokens);
  const budgetChars = Math.max(
    4000,
    (budgetTokens - estimateTokens(system) - estimateTokens(prompt) - 500) * 4
  );

  const messages = [];
  if (system) messages.push({ role: "system", content: system });
  if (
    (mode === "suggest" || mode === "explain") &&
    config.detailedContext === true
  ) {
    messages.push({
      role: "system",
      content: `Relevant context:\n${buildDirectoryContext()}`,
    });
  }
  if (files.length) {
    const perFileChars = Math.floor(budgetChars / 2 / files.length);
    messages.push({
      role: "system",
      content: `Relevant context:\n${formatFileContexts(files, perFileChars)}`,
    });
  }

  let userPrompt = prompt;
  if (piped) {
    const pipedMax = files.length ? Math.floor(budgetChars / 2) : budgetChars;
    const { text } = truncateForContext(piped, pipedMax);
    userPrompt = attachInputToPrompt(prompt, text);
  }
  messages.push({ role: "user", content: userPrompt });

  const reply = await chatCompletion(config, messages, {
    contextWindow,
    telemetry,
    telemetryAction: "direct_prompt",
  });
  if (!config.stream) {
    if (config.renderMarkdown) {
      const renderer = createMarkdownRenderer(config.markdownStyles);
      term(`${renderer.renderText(reply)}\n`);
    } else {
      term(`${reply}\n`);
    }
  }
  if (!reply || !reply.trim()) {
    term(
      "No response from the model. The request may have timed out or returned empty content. Consider increasing requestTimeoutMs in the config or enabling streaming.\n"
    );
  }
  if (config.debugRender) {
    term(`\n--- RAW ---\n${reply}\n`);
  }
  term(`\n`);

  // Sanitized command_completed telemetry — coarse buckets only.
  const props = {
    input_mode: inputMode({
      hasArguments: Boolean(prompt && prompt.trim()),
      hasStdin: Boolean(piped),
      hasFiles: files.length > 0,
    }),
    prompt_size_bucket: sizeBucket((prompt || "").length),
    file_count_bucket: countBucket(files.length),
    response_size_bucket: sizeBucket(reply ? reply.length : 0),
    streaming: Boolean(config.stream),
    render_markdown: Boolean(config.renderMarkdown),
    show_thinking: config.showThinking !== false,
  };
  if (mode === "suggest") props.detailed_suggest = Boolean(config.detailedSuggest);
  if (mode === "suggest" || mode === "explain") {
    props.detailed_context = Boolean(config.detailedContext);
  }
  return { outcome: reply && reply.trim() ? "success" : "no_op", props };
}

async function runModels(config, interactive) {
  let models;
  try {
    models = await listModels(config);
  } catch (err) {
    term(`Error: ${err.message}\n`);
    process.exitCode = 1;
    return { outcome: "failure", props: {} };
  }

  if (!models.length) {
    term("No models found from the configured provider.\n");
    return { outcome: "no_op", props: {} };
  }

  term("Available models:\n");
  models.forEach((model) => term(`- ${model}\n`));

  if (!interactive) return { outcome: "success", props: {} };

  // Prepend selection-only option for the menu (after printing the real list)
  const menuModels = ["Keep current default", ...models];
  term("\nSelect a default model (use arrows + Enter, Esc to cancel):\n");

  // Codex keeps its default in `codexModel` so provider switches stay free.
  const modelKey = getActiveModelKey(config);
  const activeModel = getActiveModel(config);
  const currentIndex = Math.max(menuModels.indexOf(activeModel), 0);
  term.grabInput({ mouse: "button" });
  const cleanup = () => {
    term.grabInput(false);
    term.removeListener("key", onKey);
  };
  const onKey = (name) => {
    if (name === "CTRL_C") {
      cleanup();
      forceExitFromCtrlC();
    }
  };
  term.on("key", onKey);

  await new Promise((resolve) => {
    term.singleColumnMenu(
      menuModels,
      { cancelable: true, selectedIndex: currentIndex },
      (error, response) => {
        term("\n");
        cleanup();
        if (error || !response || response.canceled) {
          term("Selection canceled.\n");
          resolve();
          return;
        }
        const selected = menuModels[response.selectedIndex];
        if (selected === "Keep current default") {
          term(`Default model unchanged ("${activeModel}").\n`);
          resolve();
          return;
        }
        setConfigValue(modelKey, selected);
        config[modelKey] = selected;
        term(`Default model set to "${selected}".\n`);
        resolve();
      }
    );
  });
  return { outcome: "success", props: {} };
}

function printAuthStatus(config) {
  const status = codexAuthStatus();
  term(`Provider: ${config.provider}\n`);
  if (config.provider !== "codex") {
    const { source } = resolveApiKey(loadConfig(), process.env);
    const from = source === "GAC_API_KEY" || source === "OPENAI_API_KEY" ? ` (from ${source})` : "";
    term(`API key: ${maskApiKey(config.apiKey)}${from}\n`);
  }
  if (!status.signedIn) {
    term("ChatGPT (Codex): not signed in. Run `gac auth login`.\n");
    return;
  }
  term("ChatGPT (Codex): signed in");
  if (status.email) term(` as ${status.email}`);
  if (status.planType) term(` (${status.planType} plan)`);
  term("\n");
  term(`Credentials: ${status.source}\n`);
  if (status.lastRefresh) term(`Last refreshed: ${status.lastRefresh}\n`);
  if (config.provider !== "codex") {
    term('Tip: switch to it with `gac config set provider codex`.\n');
  }
}

async function runAuthCommand(args, config) {
  const sub = args[0] || "status";

  if (sub === "login") {
    try {
      const status = await loginCodex({ notify: (message) => term(message) });
      term("\nSigned in");
      if (status.email) term(` as ${status.email}`);
      if (status.planType) term(` (${status.planType} plan)`);
      term(".\n");
      if (config.provider !== "codex") {
        term(
          'To use it, switch the provider: `gac config set provider codex` (or via `gac config tui`).\n'
        );
      }
    } catch (err) {
      term(`Error: ${err.message}\n`);
      process.exitCode = 1;
      return { outcome: "failure", props: { subcommand: "login" } };
    }
    return { outcome: "success", props: { subcommand: "login" } };
  }

  if (sub === "logout") {
    let result;
    try {
      result = logoutCodex();
    } catch (err) {
      term(`Error: ${err.message}\n`);
      process.exitCode = 1;
      return { outcome: "failure", props: { subcommand: "logout" } };
    }
    term(result.removed ? "Signed out of ChatGPT.\n" : "No gac ChatGPT credentials were stored.\n");
    if (result.codexCliAuthPresent) {
      term(
        "Note: a Codex CLI login (~/.codex/auth.json) is still present and will be reused. Run `codex logout` to remove it too.\n"
      );
    }
    return { outcome: "success", props: { subcommand: "logout" } };
  }

  if (sub === "status") {
    printAuthStatus(config);
    return { outcome: "success", props: { subcommand: "status" } };
  }

  term(`Unknown auth subcommand "${sub}". Usage: gac auth <login|logout|status>\n`);
  process.exitCode = 1;
  return { outcome: "failure", props: { subcommand: "unknown" } };
}

async function runConfigCommand(args, config, interactive, telemetry) {
  if (args[0] === "tui") {
    if (!interactive) {
      term("The config editor requires an interactive terminal.\n");
      process.exitCode = 1;
      return { outcome: "failure", props: { subcommand: "tui" } };
    }
    await runConfigTui(config, { telemetry });
    return { outcome: "success", props: { subcommand: "tui" } };
  }
  if (args[0] === "get" && args[1]) {
    const key = args[1];
    const value = getConfigValue(key);
    if (value === undefined) {
      term(`Key "${key}" is not set.\n`);
      return { outcome: "no_op", props: { subcommand: "get" } };
    }
    // Secrets never leave the process in plaintext — only presence is reported.
    if (isSecretConfigKey(key)) {
      term(`${redactApiKey(value)}\n`);
      return { outcome: "success", props: { subcommand: "get" } };
    }
    if (value !== null && typeof value === "object") {
      term(`${JSON.stringify(value, null, 2)}\n`);
    } else {
      term(`${value}\n`);
    }
    return { outcome: "success", props: { subcommand: "get" } };
  }
  if (args[0] === "set" && args[1] && args[2] !== undefined) {
    setConfigValue(args[1], args.slice(2).join(" "));
    // Print only a confirmation — never echo the value or dump the whole
    // config, which would leak an existing apiKey.
    term(`Updated ${args[1]} in ${getConfigPath()}\n`);
    return { outcome: "success", props: { subcommand: "set" } };
  }

  term(`Config file: ${getConfigPath()}\n`);
  term(`${JSON.stringify(redactConfig(config), null, 2)}\n`);
  return { outcome: "success", props: { subcommand: "view" } };
}

// The one-time automatic consent notice, shown before the first interactive
// telemetry-eligible action. Declining is recorded so it is not repeated.
async function runAutoConsentPrompt(telemetry) {
  term(`${CONSENT_STATEMENT}\n\n`);
  const yes = await promptYesNo("Enable telemetry? [y/N] ");
  if (yes === null) {
    term("Canceled.\n");
    process.exitCode = 130;
    return false;
  }
  if (yes) {
    await telemetry.enable({ action: "first_run_prompt" });
  } else {
    telemetry.decline();
  }
  term("\n");
  return true;
}

// Best-effort mapping of the raw command token to a command_completed action.
// Authoritative action is returned by the dispatcher; this is used for the
// pre-dispatch eligibility check and the error path.
export function resolveCommandAction(command, inTty) {
  if (command === undefined) return inTty ? "help" : "prompt";
  if (command === "-a") return "ask";
  if (PROMPT_MODES.has(command)) return command;
  if (
    command === "runbook" ||
    command === "chat" ||
    command === "models" ||
    command === "config" ||
    command === "auth" ||
    command === "commit" ||
    command === "fix" ||
    command === "completions" ||
    command === "telemetry"
  ) {
    return command;
  }
  if (!command.startsWith("-")) return "prompt";
  return "unknown";
}

// Emit the single top-level command_completed event, then hand transmission off
// to a detached background process so the command exits immediately instead of
// waiting on the network. `backgroundFlush` is injectable for tests. Never throws.
function emitCommandCompleted(telemetry, action, outcome, props, durationMs, backgroundFlush) {
  telemetry.track({
    event_name: "command_completed",
    action,
    outcome,
    duration_ms: durationMs,
    error_category: null,
    properties: props || {},
  });
  // Only spawn a worker when there is something to send and we are not in a
  // backoff window — the check is in-memory (no file/network I/O).
  try {
    if (typeof telemetry.isDueForFlush === "function" && telemetry.isDueForFlush()) {
      (backgroundFlush || spawnBackgroundFlush)();
    }
  } catch (err) {
    // Telemetry must never affect the command's exit.
  }
}

export async function runCli(argv, cliDeps = {}) {
  const { flags, positional, errors } = parseArgs(argv);

  if (errors.length) {
    errors.forEach((message) => term(`Error: ${message}\n`));
    term(`Run "gac --help" for usage.\n`);
    process.exitCode = 1;
    return;
  }

  const inTty = Boolean(process.stdin.isTTY);
  const outTty = Boolean(process.stdout.isTTY);
  const interactive = inTty && outTty;
  const version = getVersion();
  const env = cliDeps.env || process.env;
  const nodeVersion = cliDeps.nodeVersion || process.versions.node;
  const nodeWarning = nodeVersionWarning({
    appVersion: version,
    nodeVersion,
    range: getNodeEngineRange(),
    env,
  });
  // stderr, so piped stdout stays clean.
  if (nodeWarning) process.stderr.write(nodeWarning);
  const invocationId = cliDeps.invocationId || randomUUID();
  // Detached telemetry flush, injectable so tests never spawn a real process.
  const backgroundFlush = cliDeps.spawnBackgroundFlush || spawnBackgroundFlush;

  const makeTelemetry = (config) =>
    cliDeps.telemetry ||
    createTelemetry({
      version,
      provider: config ? config.provider : undefined,
      interactive,
      invocationId,
      endpoint: cliDeps.telemetryEndpoint,
      fetchImpl: cliDeps.telemetryFetch,
      fs: cliDeps.fs,
      homeDir: cliDeps.homeDir,
      now: cliDeps.now,
      uuid: cliDeps.uuid,
      env: cliDeps.env,
    });

  if (flags.version) {
    term(`gac ${version}\n`);
    const telemetry = makeTelemetry(null);
    await emitCommandCompleted(telemetry, "version", "success", {}, null, backgroundFlush);
    return;
  }
  if (flags.help) {
    printHelp();
    const telemetry = makeTelemetry(null);
    await emitCommandCompleted(telemetry, "help", "success", {}, null, backgroundFlush);
    return;
  }

  const config = loadConfig();
  config.apiKey = resolveApiKey(config, env).key;
  if (flags.noRender) config.renderMarkdown = false;
  if (flags.debugRender) config.debugRender = true;
  if (flags.detailedSuggest) config.detailedSuggest = true;
  if (flags.detailedContext) config.detailedContext = true;

  if (!outTty) {
    // Piped/redirected output gets plain text: no markdown styling and no
    // "thinking..." cursor animations.
    config.renderMarkdown = false;
    config.showThinking = false;
  }

  runUpdateCheck({
    appVersion: version,
    nodeVersion,
    packageName: getPackageName(),
    env,
    config,
    interactive,
    homeDir: cliDeps.homeDir,
    write: (text) => process.stderr.write(text),
    spawn: cliDeps.spawnUpdateCheck,
  });

  let fileContexts = [];
  if (flags.files.length) {
    const { files, errors: fileErrors } = readFileContexts(flags.files);
    if (fileErrors.length) {
      fileErrors.forEach((message) => term(`Error: ${message}\n`));
      process.exitCode = 1;
      return;
    }
    fileContexts = files;
  }

  const [command, ...rest] = positional;

  // Telemetry control commands are never instrumented and never auto-prompt.
  if (command === "telemetry") {
    const telemetry = makeTelemetry(config);
    const code = await runTelemetryCommand(rest, telemetry, {
      write: (s) => term(s),
      confirm: (question) => promptYesNo(question),
      interactive,
    });
    if (code) process.exitCode = code;
    return;
  }

  const telemetry = makeTelemetry(config);

  // One-time consent notice before the first interactive eligible action.
  const plannedAction = resolveCommandAction(command, inTty);
  if (
    interactive &&
    PROMPT_ELIGIBLE_ACTIONS.has(plannedAction) &&
    telemetry.shouldPrompt(interactive)
  ) {
    const shouldContinue = await runAutoConsentPrompt(telemetry);
    if (!shouldContinue) return;
  }

  const commandStart = Date.now();
  let result;
  try {
    result = await dispatchCommand(command, rest, positional, config, {
      flags,
      interactive,
      inTty,
      telemetry,
      fileContexts,
    });
  } catch (err) {
    // A thrown command still records a failure, hands the send to the background,
    // then the error propagates unchanged so bin/gac.js can report it.
    await emitCommandCompleted(
      telemetry,
      plannedAction,
      "failure",
      {},
      Date.now() - commandStart,
      backgroundFlush
    );
    throw err;
  }

  if (result && result.skipTelemetry) return;
  const action = (result && result.action) || plannedAction;
  const outcome = (result && result.outcome) || (process.exitCode ? "failure" : "success");
  const props = (result && result.props) || {};
  await emitCommandCompleted(telemetry, action, outcome, props, Date.now() - commandStart, backgroundFlush);
}

// Runs the resolved command and returns { action, outcome, props }. Preserves
// all existing output and exit behavior.
async function dispatchCommand(command, rest, positional, config, ctx) {
  const { flags, interactive, inTty, telemetry, fileContexts } = ctx;

  if (!command) {
    // `producer | gac` with no arguments: treat the piped text as the prompt.
    if (!inTty) {
      const piped = await readPipedStdin();
      if (piped) {
        const defaultAction = normalizeDefaultAction(config.defaultAction);
        const r = await runSinglePrompt(defaultAction, "", config, {
          piped,
          files: fileContexts,
          telemetry,
        });
        return { action: "prompt", outcome: r.outcome, props: r.props };
      }
    }
    // `gac -f foo.js` with no subcommand and no prompt: run the default action
    // against the attached file(s) using a generated prompt.
    if (fileContexts.length) {
      const defaultAction = normalizeDefaultAction(config.defaultAction);
      const r = await runSinglePrompt(
        defaultAction,
        defaultPromptForFiles(defaultAction, fileContexts),
        config,
        { files: fileContexts, telemetry }
      );
      return { action: "prompt", outcome: r.outcome, props: r.props };
    }
    printHelp();
    return { action: "help", outcome: "success", props: {} };
  }

  if (command === "config") {
    const r = await runConfigCommand(rest, config, interactive, telemetry);
    return { action: "config", outcome: r.outcome, props: r.props };
  }

  if (command === "auth") {
    const r = await runAuthCommand(rest, config);
    return { action: "auth", outcome: r.outcome, props: r.props };
  }

  if (command === "chat") {
    if (!interactive) {
      term(
        'Chat requires an interactive terminal. For piped input, use: some-command | gac ask "..."\n'
      );
      process.exitCode = 1;
      return { action: "chat", outcome: "failure", props: {} };
    }
    const systemPrompt = buildSystemPrompt("chat", config);
    const r = await runChat(config, systemPrompt, { telemetry });
    return { action: "chat", outcome: (r && r.outcome) || "success", props: {} };
  }

  if (command === "models") {
    const r = await runModels(config, interactive);
    return { action: "models", outcome: r.outcome, props: r.props };
  }

  if (command === "commit") {
    // `--all` is parsed as a flag; `-a` after `commit` lands in rest (since a
    // bare `-a` is the ask alias), so accept both as "stage tracked changes".
    const stageAll = flags.all || (rest || []).includes("-a");
    const r = await runCommit(config, {
      dryRun: flags.dryRun,
      all: stageAll,
      guide: flags.guide,
      telemetry,
    });
    return { action: "commit", outcome: (r && r.outcome) || "success", props: (r && r.props) || {} };
  }

  if (command === "completions") {
    const ok = runCompletions(rest[0]);
    const shell = String(rest[0] || "").trim().toLowerCase();
    const sub = ["bash", "zsh", "fish"].includes(shell) ? shell : "unknown";
    return {
      action: "completions",
      outcome: ok ? "success" : "failure",
      props: { subcommand: sub },
    };
  }

  if (command === "fix") {
    const piped = !inTty ? await readPipedStdin() : null;
    const r = await runFix(rest, config, { piped, interactive, telemetry });
    return { action: "fix", outcome: (r && r.outcome) || "success", props: (r && r.props) || {} };
  }

  const isPromptMode = PROMPT_MODES.has(command) || command === "-a";
  if (isPromptMode || command === "runbook") {
    const mode = command === "-a" ? "ask" : command;
    let prompt = rest.join(" ").trim();
    const piped = !inTty ? await readPipedStdin() : null;
    // With `-f` and no text prompt, generate a default prompt from the file(s)
    // so `gac explain -f foo.js` works. Runbook needs an explicit task, not
    // just context, so it keeps requiring a prompt.
    if (!prompt && !piped && command !== "runbook" && fileContexts.length) {
      prompt = defaultPromptForFiles(mode, fileContexts);
    }
    if (!prompt && !piped) {
      const hint = fileContexts.length
        ? ` Provide a prompt, e.g. gac ${command} -f <file> "what does this do?".`
        : "";
      term(`Error: missing prompt after ${command}.${hint}\n`);
      process.exitCode = 1;
      return { action: mode === "runbook" ? "runbook" : mode, outcome: "failure", props: {} };
    }
    if (command === "runbook") {
      const r = await runRunbook(prompt || piped, config, {
        dryRun: flags.dryRun,
        exportPath: flags.exportPath,
        piped: prompt ? piped : null,
        files: fileContexts,
        interactive,
        telemetry,
      });
      return { action: "runbook", outcome: (r && r.outcome) || "success", props: (r && r.props) || {} };
    }
    const r = await runSinglePrompt(mode, prompt, config, {
      piped,
      files: fileContexts,
      telemetry,
    });
    return { action: mode, outcome: r.outcome, props: r.props };
  }

  if (!command.startsWith("-")) {
    const prompt = positional.join(" ").trim();
    const piped = !inTty ? await readPipedStdin() : null;
    const defaultAction = normalizeDefaultAction(config.defaultAction);
    const r = await runSinglePrompt(defaultAction, prompt, config, {
      piped,
      files: fileContexts,
      telemetry,
    });
    return { action: "prompt", outcome: r.outcome, props: r.props };
  }

  term(`Unknown option: ${command}\n\n`);
  printHelp();
  process.exitCode = 1;
  return { action: "unknown", outcome: "failure", props: {} };
}
