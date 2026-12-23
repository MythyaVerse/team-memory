#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const EVENTS = {
  "session-start": "claude/hooks/session-start.mjs",
  "pre-compact": "claude/hooks/pre-compact.mjs",
  "post-compact": "claude/hooks/post-compact.mjs",
  "user-prompt-submit": "claude/hooks/user-prompt-submit.mjs",
  "pre-tool-use": "claude/hooks/pre-tool-use.mjs",
  "subagent-start": "claude/hooks/subagent-start.mjs",
  stop: "claude/hooks/stop.mjs"
};

const args = process.argv.slice(2);
const hostFlag = args.find((a) => a === "--host" || a.startsWith("--host="));
let host = "";
if (hostFlag === "--host") {
  host = args[args.indexOf("--host") + 1] || "";
} else if (hostFlag) {
  host = hostFlag.slice("--host=".length);
}

const positional = args.filter((a, i) => {
  if (a.startsWith("--")) return false;
  return !(i > 0 && args[i - 1] === "--host");
});
const event = positional[0];

const helpRequested = args.includes("--help") || args.includes("-h");
if (!event || helpRequested) {
  console.error(`usage: agent-memory-hook <${Object.keys(EVENTS).join("|")}> [--host <name>]`);
  console.error("");
  console.error("Intended as a lifecycle hook command, e.g.:");
  console.error('  Claude Code  { "type": "command", "command": "agent-memory-hook stop" }');
  console.error('  Codex        { "type": "command", "command": "agent-memory-hook stop --host codex" }');
  process.exit(helpRequested ? 0 : 64);
}

const relative = EVENTS[event];
if (!relative) {
  console.error(`unknown hook event "${event}"; expected one of ${Object.keys(EVENTS).join(", ")}`);
  process.exit(64);
}

const target = join(PLUGIN_ROOT, "integrations", relative);
if (!existsSync(target)) {
  console.error(`hook implementation is missing: ${target}`);
  console.error("The plugin install looks incomplete; reinstall with:");
  console.error("  npm i -g <path to your agent-memory-plugin checkout>");
  process.exit(2);
}

process.env.AGENT_MEMORY_HOOK_REPO_ROOT =
  process.env.AGENT_MEMORY_HOOK_REPO_ROOT || process.env.CLAUDE_PROJECT_DIR || process.cwd();
if (host) process.env.AGENT_MEMORY_HOOK_HOST = host;
process.env.AGENT_MEMORY_PLUGIN_ROOT = process.env.AGENT_MEMORY_PLUGIN_ROOT || PLUGIN_ROOT;

const { claimHookEvent, ignoredIdentityNotice, memoryProjectInitialized, memoryProjectPresent, readStdin } =
  await import("./claude/hooks/lib.mjs");
const skip = () => {
  if (["stop", "pre-compact", "post-compact"].includes(event)) process.stdout.write("{}");
};
if (!memoryProjectPresent() || (!memoryProjectInitialized() && event !== "session-start")) {
  skip();
  const notice = event === "session-start" ? ignoredIdentityNotice() : "";
  if (notice) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: notice } }));
} else if (!claimHookEvent(event, await readStdin())) {
  skip();
} else {
  await import(pathToFileURL(target).href);
}
