import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function userHookPaths() {
  return {
    claude: join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json"),
    codex: join(process.env.CODEX_HOME || join(homedir(), ".codex"), "hooks.json")
  };
}

export function readHookSettings(path) {
  if (!existsSync(path)) return {};
  let value;
  try {
    value = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw new Error(`cannot be read (${error?.code ?? "error"})`);
    const at = /position (\d+)/.exec(error.message)?.[1];
    throw new Error(`not valid JSON (SyntaxError${at ? ` at position ${at}` : ""})`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not a JSON object");
  return value;
}

export function writeJsonIfChanged(path, value) {
  const next = `${JSON.stringify(value, null, 2)}\n`;
  const target = existsSync(path) ? realpathSync(path) : path;
  if (existsSync(target) && readFileSync(target, "utf8") === next) return false;
  mkdirSync(dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, next, { flag: "wx", mode: existsSync(target) ? statSync(target).mode & 0o777 : 0o666 });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
  return true;
}

const HOOK_CLI_EVENTS = {
  SessionStart: "session-start",
  PreCompact: "pre-compact",
  PostCompact: "post-compact",
  UserPromptSubmit: "user-prompt-submit",
  PreToolUse: "pre-tool-use",
  SubagentStart: "subagent-start",
  Stop: "stop"
};

function runsOurBin(command) {
  const program = String(command).trim().match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const path = program ? (program[1] ?? program[2] ?? program[3]) : "";
  return /^agent-memory-hook(?:\.cmd|\.ps1|\.exe)?$/i.test(path.split(/[\\/]/).pop() ?? "");
}

const HOOK_EVENTS = [
  ["SessionStart", "session-start.mjs"],
  ["PreCompact", "pre-compact.mjs"],
  ["PostCompact", "post-compact.mjs"],
  ["UserPromptSubmit", "user-prompt-submit.mjs"],
  ["PreToolUse", "pre-tool-use.mjs", "Edit|Write|MultiEdit|NotebookEdit", 8],
  ["SubagentStart", "subagent-start.mjs"],
  ["Stop", "stop.mjs"]
];

const MATCHERS = Object.fromEntries(HOOK_EVENTS.filter(([, , matcher]) => matcher).map(([event, , matcher]) => [event, matcher]));
const TIMEOUTS = Object.fromEntries(HOOK_EVENTS.filter(([, , , timeout]) => timeout).map(([event, , , timeout]) => [event, timeout]));
const ourHook = (event, command) => (TIMEOUTS[event] ? { type: "command", command, timeout: TIMEOUTS[event] } : { type: "command", command });

export function planClaudeHookFile(path, settings, actions) {
  const hooks = settings.hooks && typeof settings.hooks === "object" ? settings.hooks : {};

  const commandFor = (event) => `agent-memory-hook ${HOOK_CLI_EVENTS[event]}`;

  const isOurCommand = (command) =>
    runsOurBin(command) ||
    /\.agent-memory[\\/]hooks[\\/]/.test(command) ||
    /integrations[\\/]claude[\\/]hooks[\\/]/.test(command);

  const withoutOurs = (event) =>
    (Array.isArray(hooks[event]) ? hooks[event] : [])
      .map((group) =>
        Array.isArray(group?.hooks)
          ? { ...group, hooks: group.hooks.filter((h) => !isOurCommand(String(h?.command ?? ""))) }
          : group
      )
      .filter((group) => !Array.isArray(group?.hooks) || group.hooks.length > 0);

  const stale = HOOK_EVENTS.filter(([event]) => {
    const before = Array.isArray(hooks[event]) ? hooks[event] : [];
    return JSON.stringify(before) !== JSON.stringify(withoutOurs(event));
  });

  const wrong = HOOK_EVENTS.filter(([event, file]) => {
    const entries = Array.isArray(hooks[event]) ? hooks[event] : [];
    const commands = entries.flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks.map((h) => String(h?.command ?? "")) : []));
    const ours = commands.filter(isOurCommand);
    if (ours.length !== 1 || ours[0] !== commandFor(event)) return true;
    const group = entries.find((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => isOurCommand(String(h?.command ?? ""))));
    if (!MATCHERS[event]) return Boolean(group?.matcher);
    return group?.matcher !== MATCHERS[event] || group.hooks.length !== 1 || JSON.stringify(group.hooks[0]) !== JSON.stringify(ourHook(event, commandFor(event)));
  });
  if (wrong.length === 0) return;

  const verb = stale.length > 0 ? "rewire" : "add";
  actions.push({
    label: `.claude/settings.json: ${verb} ${wrong.map(([e]) => e).join(", ")} hook(s)`,
    apply: () => {
      const next = { ...hooks };
      for (const [event, file] of wrong) {
        const command = commandFor(event);
        const before = Array.isArray(hooks[event]) ? hooks[event] : [];
        if (MATCHERS[event]) {
          next[event] = [...withoutOurs(event), { matcher: MATCHERS[event], hooks: [ourHook(event, command)] }];
          continue;
        }

        if (before.some((g) => g?.matcher && Array.isArray(g?.hooks) && g.hooks.some((h) => isOurCommand(String(h?.command ?? ""))))) {
          next[event] = [...withoutOurs(event), { hooks: [ourHook(event, command)] }];
          continue;
        }

        let replaced = false;
        const inPlace = before.map((group) =>
          Array.isArray(group?.hooks)
            ? {
                ...group,
                hooks: group.hooks.map((hook) => {
                  if (replaced || !isOurCommand(String(hook?.command ?? ""))) return hook;
                  replaced = true;
                  return { ...hook, type: "command", command };
                })
              }
            : group
        );
        if (replaced) {
          next[event] = inPlace
            .map((group) =>
              Array.isArray(group?.hooks)
                ? { ...group, hooks: group.hooks.filter((hook) => hook.command === command || !isOurCommand(String(hook?.command ?? ""))) }
                : group
            )
            .filter((group) => !Array.isArray(group?.hooks) || group.hooks.length > 0);
          continue;
        }

        const entries = withoutOurs(event);
        if (entries.length > 0 && Array.isArray(entries[0].hooks) && !entries[0].matcher) {
          entries[0] = { ...entries[0], hooks: [...entries[0].hooks, { type: "command", command }] };
        } else {
          entries.push({ hooks: [{ type: "command", command }] });
        }
        next[event] = entries;
      }
      settings.hooks = next;
      return writeJsonIfChanged(path, settings);
    }
  });
}

const CODEX_HOOK_EVENTS = [
  ["SessionStart", "session-start", "startup|resume|compact", "Recalling project memory", 30],
  ["PreCompact", "pre-compact", "manual|auto", "Saving compact memory checkpoint", 60],
  ["PostCompact", "post-compact", "manual|auto", "Refreshing compact memory", 45],
  ["UserPromptSubmit", "user-prompt-submit", null, "Recalling relevant memory", 10],
  ["Stop", "stop", null, "Capturing memory", 60]
];

export function planCodexHookFile(path, config, actions) {
  const hooks = config.hooks && typeof config.hooks === "object" ? config.hooks : {};

  const commandFor = (event) => `agent-memory-hook ${event} --host codex`;

  const isOurCommand = (command) =>
    runsOurBin(command) ||
    /\.agent-memory[\/]hooks[\/]/.test(command) ||
    /\.codex[\/]hooks[\/](session-start|pre-compact|post-compact|stop)\.mjs/.test(command);

  const withoutOurs = (event) =>
    (Array.isArray(hooks[event]) ? hooks[event] : [])
      .map((group) =>
        Array.isArray(group?.hooks)
          ? { ...group, hooks: group.hooks.filter((h) => !isOurCommand(String(h?.command ?? ""))) }
          : group
      )
      .filter((group) => !Array.isArray(group?.hooks) || group.hooks.length > 0);

  const wrong = CODEX_HOOK_EVENTS.filter(([event, cli, , , timeout]) => {
    const entries = Array.isArray(hooks[event]) ? hooks[event] : [];
    const ours = entries
      .flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : []))
      .filter((h) => isOurCommand(String(h?.command ?? "")));
    return ours.length !== 1 || ours[0].command !== commandFor(cli) || ours[0].timeout !== timeout;
  });
  if (wrong.length === 0) return;

  const stale = CODEX_HOOK_EVENTS.some(([event]) => {
    const before = Array.isArray(hooks[event]) ? hooks[event] : [];
    return JSON.stringify(before) !== JSON.stringify(withoutOurs(event));
  });

  actions.push({
    label: `.codex/hooks.json: ${stale ? "rewire" : "add"} ${wrong.length} Codex lifecycle hook(s)`,
    apply: () => {
      const next = { ...hooks };
      for (const [event, cli, matcher, statusMessage, timeout] of CODEX_HOOK_EVENTS) {
        const foreign = withoutOurs(event);
        const entry = {
          ...(matcher ? { matcher } : {}),
          hooks: [{ type: "command", command: commandFor(cli), statusMessage, timeout }]
        };
        next[event] = [...foreign, entry];
      }
      return writeJsonIfChanged(path, { ...config, hooks: next });
    }
  });
}

export const HOOK_EVENT_NAMES = HOOK_EVENTS.map(([event]) => event);
export const CODEX_HOOK_EVENT_NAMES = CODEX_HOOK_EVENTS.map(([event]) => event);
