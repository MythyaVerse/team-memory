import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

const PLUGIN_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MCP_PATH = "integrations/mcp/memory-server.mjs";
const readPackage = (root) => JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const executableName = (path) => (typeof path === "string" ? path.split(/[\\/]/).pop() : "");
const isMcpBin = (program) => /^agent-memory-mcp(?:\.cmd)?$/i.test(executableName(program));

export function jsonServerArgv(entry) {
  if (typeof entry?.command !== "string" || (entry.type && entry.type !== "stdio")) return [];
  return [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])];
}

export function openCodeServerArgv(entry) {
  return Array.isArray(entry?.command) && (!entry.type || entry.type === "local") ? entry.command : [];
}

export function openCodeServerMap(mcp) {
  if (!mcp || typeof mcp !== "object") return {};
  if (Object.hasOwn(mcp, "memory")) return mcp;
  return mcp.servers && typeof mcp.servers === "object" ? mcp.servers : {};
}

export function nodeServerArg(argv) {
  const [program, first, second] = argv;
  if (program !== process.execPath && !/^node(?:\.exe)?$/i.test(executableName(program))) return undefined;
  const script = first === "--" ? second : first;
  return typeof script === "string" ? script : undefined;
}

export function isOurServer(argv, cwd = process.cwd()) {
  const [program, option, command] = argv;
  if (isMcpBin(program)) return true;
  if (/^cmd(?:\.exe)?$/i.test(executableName(program))) return /^\/c$/i.test(option) && isMcpBin(command);

  const arg = nodeServerArg(argv);
  if (!arg) return false;
  const script = arg.replace(/\\/g, "/");
  if (/^(?:\.\/)?\.agent-memory\/mcp\/memory-server\.mjs$/.test(script)) return true;
  if (isAbsolute(arg) && script.endsWith("/.codex/mcp/memory-server.mjs")) return true;
  if (script !== MCP_PATH && !script.endsWith(`/${MCP_PATH}`)) return false;

  const root = resolve(cwd, dirname(dirname(dirname(arg))));
  if (isAbsolute(arg) && !existsSync(arg) && !existsSync(join(root, "package.json"))) return true;
  if (relative(PLUGIN_ROOT, root) === "") return true;
  try {
    const name = readPackage(PLUGIN_ROOT).name;
    const pkg = readPackage(root);
    return pkg.name === name && pkg.bin?.["agent-memory-mcp"] === MCP_PATH;
  } catch {
    return false;
  }
}

export const foreignMemoryNote = (label) => `${label}: the "memory" entry belongs to another server and was left alone. Rename it to use that name for Agent Memory.`;

function tomlString(token) {
  if (/^'[^'\n]*'$/.test(token)) return token.slice(1, -1);
  if (!token.startsWith('"')) return undefined;
  try {
    return JSON.parse(token);
  } catch {
    return undefined;
  }
}

const tomlKeys = (tokens) => tokens.filter((_, i) => i % 2 === 0).map((key) => tomlString(key) ?? key);

function* tomlStatements(text) {
  const tokens = /"""(?:\\[\s\S]|[^\\])*?""""{0,2}|'''[\s\S]*?''''{0,2}|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|#[^\n]*|\n|[ \t\r\uFEFF]+|[\w-]+|[^]/g;
  let line = 0;
  let start = 0;
  let depth = 0;
  let statement = [];
  for (const [token] of text.matchAll(tokens)) {
    if (token === "\n" && depth === 0 && statement.length) {
      yield { line: start, tokens: statement };
      statement = [];
    }
    if (!/^[\s#]/.test(token)) {
      if (statement.length === 0) start = line;
      statement.push(token);
      if (token === "[" || token === "{") depth += 1;
      if (token === "]" || token === "}") depth -= 1;
    }
    line += (token.match(/\n/g) ?? []).length;
  }
  if (statement.length) yield { line: start, tokens: statement };
}

export function readCodexMemory(text) {
  const tables = [];
  let table = { keys: [] };
  let memory;
  let opaque = false;
  let command;
  let args = [];
  for (const { line, tokens } of tomlStatements(text)) {
    if (tokens[0] === "[") {
      table.end = line;
      const array = tokens[1] === "[";
      const keys = tomlKeys(array ? tokens.slice(2, -2) : tokens.slice(1, -1));
      table = { keys, start: line, array };
      tables.push(table);
      if (!array && keys.length === 2 && keys[0] === "mcp_servers" && keys[1] === "memory") {
        if (memory) opaque = true;
        memory = table;
      }
      continue;
    }

    const equals = tokens.indexOf("=");
    if (equals === -1) continue;
    const keys = [...table.keys, ...tomlKeys(tokens.slice(0, equals))];
    if (keys[0] !== "mcp_servers") continue;
    if (keys.length === 1 || (table !== memory && keys[1] === "memory" && table.keys.length < 2)) opaque = true;
    if (table !== memory || keys.length !== 3) continue;
    if (keys[2] === "command") command = tomlString(tokens[equals + 1] ?? "");
    if (keys[2] === "args") args = tokens.slice(equals + 2, -1).filter((token) => token !== ",").map(tomlString);
  }
  const nested = tables.filter(({ keys }) => keys[0] === "mcp_servers" && keys[1] === "memory");
  return {
    exists: opaque || nested.length > 0,
    table: opaque ? undefined : memory,
    envTables: nested.filter(({ keys, array }) => !array && keys.length === 3 && keys[2] === "env"),
    argv: !opaque && command ? [command, ...args] : []
  };
}

export function codexWindowsCommand(pluginRoot) {
  const quoted = (path) => `'${path.replace(/['\u{2018}-\u{201B}]/gu, "$&$&")}'`;
  const powershell = join(process.env.SystemRoot || join("C:/", "Windows"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const run = `& ${quoted(process.execPath)} ${quoted(join(pluginRoot, "integrations", "hook-cli.mjs"))}`;
  return (event) => `${powershell} -NoProfile -Command "${run} ${event} --host codex"`;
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

export function planCodexHookFile(path, config, actions, { windowsCommand } = {}) {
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
    if (ours.length !== 1 || ours[0].command !== commandFor(cli) || ours[0].timeout !== timeout) return true;
    return Boolean(windowsCommand) && (ours[0].commandWindows !== windowsCommand(cli) || "command_windows" in ours[0]);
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
          hooks: [{
            type: "command",
            command: commandFor(cli),
            ...(windowsCommand ? { commandWindows: windowsCommand(cli) } : {}),
            statusMessage,
            timeout
          }]
        };
        next[event] = [...foreign, entry];
      }
      return writeJsonIfChanged(path, { ...config, hooks: next });
    }
  });
}

export const HOOK_EVENT_NAMES = HOOK_EVENTS.map(([event]) => event);
export const CODEX_HOOK_EVENT_NAMES = CODEX_HOOK_EVENTS.map(([event]) => event);
