import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as util from 'node:util';

const ROOT = dirname(fileURLToPath(import.meta.url));
const LOCAL = 'http://127.0.0.1:8080';
const PACKAGE = 'agent-memory-plugin';
const WINDOWS = process.platform === 'win32';
const URL_SETTING = 'MEMORY_API_URL';
const KEY_SETTING = 'MEMORY_API_KEY';
const KEY = /^[\w-]{43}$/;
const HOST_TOOLS = {
  'agent-memory-install': 'install-host.mjs',
  'agent-memory-doctor': 'memory-doctor.mjs',
};

class SetupError extends Error {}

function onPath(name, { cwd, env }) {
  for (const part of (env.PATH || env.Path || '').split(delimiter)) {
    const folder = part.trim().replace(/^"|"$/g, '');
    // A relative PATH entry or the clone itself can contain a lookalike command.
    if (!isAbsolute(folder) || resolve(folder).toLowerCase() === cwd.toLowerCase()) continue;
    const file = join(folder, name);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, WINDOWS ? constants.F_OK : constants.X_OK);
      return file;
    } catch {
      // Try the next PATH entry.
    }
  }
  throw new Error(`Could not find ${name} on PATH.`);
}

function execute(file, args, options) {
  return new Promise((done, fail) => {
    execFile(file, args, { ...options, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') return fail(error);
      done({ code: error?.code ?? 0, stdout, stderr });
    });
  });
}

// Run the JS entry points behind npm's Windows .cmd shims using Node. No cmd.exe,
// shell quoting or current-folder lookup is needed, even for paths with spaces.
export async function runCommand(command, args, options) {
  if (command === 'npm' && WINDOWS) {
    const shim = onPath('npm.cmd', options);
    const cli = join(dirname(shim), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (!existsSync(cli)) throw new Error('Could not find npm next to npm.cmd. Reinstall Node.js with npm.');
    return execute(process.execPath, [cli, ...args], options);
  }
  if (Object.hasOwn(HOST_TOOLS, command)) {
    const modules = await runCommand('npm', ['root', '-g'], options);
    if (modules.code) return modules;
    const folder = modules.stdout.trim();
    if (!isAbsolute(folder)) throw new Error('npm did not report an absolute global package folder.');
    const script = join(folder, PACKAGE, 'scripts', 'memory', HOST_TOOLS[command]);
    return execute(process.execPath, [script, ...args], options);
  }
  const file = isAbsolute(command) ? command : onPath(WINDOWS ? `${command}.exe` : command, options);
  return execute(file, args, options);
}

function read(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new SetupError(`Could not read ${path}. Check its permissions and try again.`);
  }
}

function assignment(line) {
  const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
  if (!match) return [];
  return [match[1], match[2].replace(/^(["'])(.*)\1$/, '$2')];
}

function isSecretSetting(name) {
  return /key|token|secret|password/i.test(name);
}

function dotenvEntries(raw) {
  // Node 20.12 added a parser for quoted and multiline dotenv values.
  try {
    if (util.parseEnv) return Object.entries(util.parseEnv(raw));
  } catch {
    // Also protect values we can read when another line has invalid syntax.
  }
  const entries = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(?:'([^']*)'|"([^"]*)"|([^\r\n]*))/gm;
  return [...raw.matchAll(entries)].map(([, name, single, double, unquoted]) =>
    [name, single ?? double ?? unquoted.replace(/[ \t]+#.*$/, '').trim()]);
}

function isLocal(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && ['127.0.0.1:8080', 'localhost:8080'].includes(url.host)
      && !url.username && !url.password && /^\/*$/.test(url.pathname) && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function memoryFiles(home, env) {
  const inDir = (folder) => folder && join(folder, 'memory.env');
  const primary = resolve(env.AGENT_MEMORY_ENV || inDir(env.AGENT_MEMORY_HOME) || join(home, '.agent-memory', 'memory.env'));
  const paths = [inDir(join(home, '.codex')), inDir(env.CODEX_HOME), env.CODEX_MEMORY_ENV,
    inDir(join(home, '.claude')), inDir(env.CLAUDE_HOME), inDir(env.CLAUDE_CONFIG_DIR), env.CLAUDE_MEMORY_ENV,
    inDir(join(home, '.agent-memory')), inDir(env.AGENT_MEMORY_HOME), primary];
  const others = paths.filter(Boolean).map((path) => resolve(path)).filter((path) => path !== primary);
  return [...new Set([...others, primary])].map((path) => {
    const raw = read(path) ?? '';
    const entries = raw.split(/\r?\n/).map(assignment).filter(([name]) => name);
    const urls = entries.filter(([name, value]) => name === URL_SETTING && value).map(([, value]) => value);
    const savedKey = Object.fromEntries(entries)[KEY_SETTING];
    return { path, raw, entries, savedKey, local: urls.length > 0 && urls.every(isLocal), foreign: urls.some((url) => !isLocal(url)) };
  });
}

function changeCredentials(raw, key) {
  const newline = raw.includes('\r\n') ? '\r\n' : '\n';
  let kept = raw.split(/(?<=\n)/).filter((line) => ![URL_SETTING, KEY_SETTING].includes(assignment(line)[0])).join('');
  if (!key) return kept;
  if (kept && !kept.endsWith('\n')) kept += newline;
  return kept + `${URL_SETTING}=${LOCAL}${newline}${KEY_SETTING}=${key}${newline}`;
}

// Create an empty file first. Windows ignores POSIX mode bits, so set a private
// ACL before any credentials reach the file. Keep the path out of PowerShell code.
const PRIVATE_ACL = `
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$current = Get-Acl -LiteralPath $env:TEAM_MEMORY_PRIVATE_FILE
$rules = $current.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
if ($current.AreAccessRulesProtected -and $rules.Count -eq 1 -and $rules[0].IdentityReference -eq $sid -and
    $rules[0].FileSystemRights -eq 'FullControl' -and $rules[0].AccessControlType -eq 'Allow') { exit 0 }
$acl = New-Object Security.AccessControl.FileSecurity
$acl.SetAccessRuleProtection($true, $false)
$acl.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
Set-Acl -LiteralPath $env:TEAM_MEMORY_PRIVATE_FILE -AclObject $acl
`;

async function save(path, raw, secure, restrict) {
  const target = existsSync(path) ? realpathSync(path) : path;
  const mode = secure ? 0o600 : statSync(target).mode & 0o777;
  const temp = `${target}.${randomUUID()}.tmp`;
  let created = false;
  try {
    if (secure) mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(temp, '', { flag: 'wx', mode });
    created = true;
    if (secure) await restrict(temp);
    writeFileSync(temp, raw);
    renameSync(temp, target);
  } finally {
    if (created) rmSync(temp, { force: true });
  }
}

function programName(path) {
  return typeof path === 'string' ? path.split(/[\\/]/).pop() : '';
}

function pluginScript(path, suffix, bin) {
  if (typeof path !== 'string') return false;
  const portable = path.replaceAll('\\', '/');
  if (!portable.endsWith(`/${suffix}`) || !(isAbsolute(path) || win32.isAbsolute(path))) return false;
  const dir = portable.slice(0, -suffix.length);
  // A moved installation can leave an absolute path. If the folder still
  // exists, check its manifest before removing an entry that points there.
  if (!existsSync(dir)) return true;
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return pkg.name === PACKAGE && pkg.bin?.[bin] === suffix;
  } catch {
    return false;
  }
}

function ourServer(argv = []) {
  const [program, first, second] = argv;
  const name = programName(program);
  const bin = (path) => /^agent-memory-mcp(?:\.cmd)?$/i.test(programName(path));
  if (bin(program)) return true;
  if (/^cmd(?:\.exe)?$/i.test(name)) return /^\/c$/i.test(first) && bin(second);
  if (!/^node(?:\.exe)?$/i.test(name) && program !== process.execPath) return false;
  const script = first === '--' ? second : first;
  return pluginScript(script, 'integrations/mcp/memory-server.mjs', 'agent-memory-mcp');
}

function ourHook(entry, event) {
  if (entry?.type !== 'command' || typeof entry.command !== 'string') return false;
  const cli = event.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
  if (!['session-start', 'pre-compact', 'post-compact', 'user-prompt-submit', 'pre-tool-use', 'subagent-start', 'stop'].includes(cli)) return false;
  const parts = [...entry.command.trim().matchAll(/"([^"\n]+)"|'([^'\n]+)'|([^\s"']+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
  const [program, ...args] = parts;
  const bin = /^agent-memory-hook(?:\.(?:cmd|ps1|exe))?$/i.test(programName(program));
  const node = /^node(?:\.exe)?$/i.test(programName(program)) || program === process.execPath;
  if (!bin && !(node && pluginScript(args.shift(), 'integrations/hook-cli.mjs', 'agent-memory-hook'))) return false;
  return [cli, `${cli} --host codex`, `${cli} --host claude`, `${cli} --host claude-code`].includes(args.join(' '));
}

function removeHooks(config) {
  let changed = false;
  for (const [event, groups] of Object.entries(config.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    const keep = [];
    for (const group of groups) {
      const hooks = Array.isArray(group?.hooks) ? group.hooks.filter((hook) => !ourHook(hook, event)) : undefined;
      if (!hooks || hooks.length === group.hooks.length) keep.push(group);
      else {
        changed = true;
        if (hooks.length) keep.push({ ...group, hooks });
      }
    }
    if (keep.length) config.hooks[event] = keep;
    else if (groups.length) delete config.hooks[event];
  }
  return changed;
}

function removeServer(config, openCode) {
  const servers = openCode ? (Object.hasOwn(config.mcp ?? {}, 'memory') ? config.mcp : config.mcp?.servers) : config.mcpServers;
  const entry = servers?.memory;
  const argv = openCode
    ? ((!entry?.type || entry.type === 'local') && Array.isArray(entry?.command) ? entry.command : [])
    : (typeof entry?.command === 'string' && (!entry.type || entry.type === 'stdio')
      ? [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])] : []);
  if (!ourServer(argv)) return false;
  delete servers.memory;
  return true;
}

function tomlString(token) {
  if (token?.startsWith("'")) return token.slice(1, -1);
  if (token?.startsWith('"')) {
    try { return JSON.parse(token); } catch { return undefined; }
  }
}

function removeCodexServer(raw) {
  // Inspect whole statements so comments and multiline TOML strings cannot
  // look like a table header. Keep other tables and their exact text.
  const lexer = /"""(?:\\[\s\S]|[^\\])*?""""{0,2}|'''[\s\S]*?''''{0,2}|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|#[^\n]*|\n|[ \t\r\uFEFF]+|[\w-]+|[^]/g;
  const spans = [];
  let tokens = [];
  let start, end, depth = 0, table = [], command, args = [], count = 0;
  function statement() {
    if (!tokens.length) return;
    if (tokens[0] === '[') {
      const array = tokens[1] === '[';
      const keys = tokens.slice(array ? 2 : 1, array ? -2 : -1);
      table = keys.filter((_, i) => i % 2 === 0).map((part) => tomlString(part) ?? part);
      if (!array && table.length === 2 && table[0] === 'mcp_servers' && table[1] === 'memory') count++;
    } else if (table.length === 2 && table[0] === 'mcp_servers' && table[1] === 'memory' && tokens[1] === '=') {
      if (tokens[0] === 'command') command = tomlString(tokens[2]);
      if (tokens[0] === 'args' && tokens[2] === '[') args = tokens.slice(3, -1).filter((part) => part !== ',').map(tomlString);
    }
    if (table[0] === 'mcp_servers' && table[1] === 'memory') spans.push([start, end]);
    tokens = [];
  }
  for (const match of raw.matchAll(lexer)) {
    const [token] = match;
    if (token === '\n' && depth === 0) statement();
    if (/^[\s#]/.test(token)) continue;
    if (!tokens.length) start = match.index;
    tokens.push(token);
    end = match.index + token.length;
    if (token === '[' || token === '{') depth++;
    if (token === ']' || token === '}') depth--;
  }
  statement();
  if (depth !== 0 || count !== 1 || !ourServer([command, ...args])) return raw;
  for (const [from, to] of spans.reverse()) raw = raw.slice(0, from) + raw.slice(to);
  return raw;
}

async function unregister(home, env) {
  const claude = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const codex = env.CODEX_HOME || join(home, '.codex');
  const planner = [
    [join(home, '.claude.json'), removeServer],
    [join(claude, '.claude.json'), removeServer],
    [join(claude, 'settings.json'), removeHooks],
    [join(codex, 'hooks.json'), removeHooks],
    [join(home, '.cursor', 'mcp.json'), removeServer],
    [join(home, '.config', 'opencode', 'opencode.json'), (config) => removeServer(config, true)],
  ];
  if (env.OPENCODE_CONFIG_DIR) planner.push([join(env.OPENCODE_CONFIG_DIR, 'opencode.json'), (config) => removeServer(config, true)]);
  for (const [path, edit] of planner) {
    const raw = read(path);
    if (!raw) continue;
    let config;
    try { config = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { continue; }
    if (config && typeof config === 'object' && !Array.isArray(config) && edit(config)) {
      await save(path, `${JSON.stringify(config, null, 2)}\n`, false);
    }
  }
  const file = join(codex, 'config.toml');
  const raw = read(file);
  if (raw) {
    const next = removeCodexServer(raw);
    if (next !== raw) await save(file, next, false);
  }
}

// This call runs inside the API container. Only the one new key reaches its
// stdout; the root key stays in the container and is never a command argument.
const ROTATE = `
const key = require('node:fs').readFileSync('/data/root-key', 'utf8').trim();
fetch('http://127.0.0.1:8080/v1/admin/users/owner/rotate', {
  method: 'POST', redirect: 'error', headers: { 'x-memory-api-key': key }, signal: AbortSignal.timeout(30000)
}).then(async (response) => {
  const result = await response.json();
  if (!response.ok || !result.apiKey) {
    console.error(String(result.error || 'The server did not return a new key.').split(key).join('[redacted]'));
    process.exitCode = 1;
  } else console.log(result.apiKey);
}).catch(() => { console.error('Could not ask the server to rotate the key.'); process.exitCode = 1; });`;

export async function main(argv, deps = {}) {
  const {
    run = runCommand, fetch: request = globalThis.fetch, sleep: wait = sleep, now = Date.now,
    home = homedir(), env = process.env, nodeVersion = process.versions.node, root = ROOT,
    log = console.log, error = console.error,
  } = deps;
  const uninstall = argv.includes('--uninstall');
  const deleteData = argv.includes('--delete-data');
  const replace = argv.includes('--replace');
  const redacted = new Set();
  function clean(message) {
    let text = String(message ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
    for (const value of [...redacted].sort((a, b) => b.length - a.length)) {
      text = text.replaceAll(value, '[redacted]');
    }
    return text.replace(/[\w-]{43,}/g, '[redacted]').trim();
  }
  const childEnv = { ...env };
  delete childEnv[URL_SETTING];
  delete childEnv[KEY_SETTING];
  const options = { cwd: resolve(root), env: childEnv };
  const compose = ['compose', '-p', 'agent-memory', '-f', 'docker-compose.yml'];
  const dockerOptions = { ...options, env: { ...childEnv, MEMORY_API_BIND: '127.0.0.1', MEMORY_API_PORT: '8080' } };

  async function probe(command, args) {
    try {
      const result = await run(command, args, options);
      return result.code === 0 ? result.stdout.trim() : null;
    } catch { return null; }
  }

  async function step(label, command, args, opts = options) {
    let result;
    try { result = await run(command, args, opts); }
    catch (cause) { throw new SetupError(`${label} could not start.\n${clean(cause?.message)}`); }
    if (result.code !== 0) throw new SetupError(`${label} failed.\n${clean(`${result.stdout}\n${result.stderr}`)}`);
    return result;
  }

  async function restrict(path) {
    if (!WINDOWS) return chmodSync(path, 0o600);
    const windowsDir = env.SystemRoot || join(win32.parse(home).root, 'Windows');
    const executable = join(windowsDir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    await step('Setting private file permissions', executable, ['-NoProfile', '-NonInteractive', '-Command', PRIVATE_ACL], {
      ...options, env: { ...childEnv, TEAM_MEMORY_PRIVATE_FILE: path },
    });
  }

  const localRequest = (path, headers) => request(`${LOCAL}${path}`, {
    headers, redirect: 'error', signal: AbortSignal.timeout(3000),
  });

  try {
    if (argv.some((flag) => !['--uninstall', '--delete-data', '--replace'].includes(flag)) ||
        (deleteData && !uninstall) || (replace && uninstall)) {
      throw new SetupError('Use node setup.mjs [--replace] or node setup.mjs --uninstall [--delete-data].');
    }
    if (env[KEY_SETTING] !== undefined) {
      throw new SetupError('Clear MEMORY_API_KEY in your environment, then run the setup command again.');
    }
    if (!uninstall && env[URL_SETTING] && !isLocal(env[URL_SETTING])) {
      throw new SetupError('Your environment points to another Team Memory server. Clear MEMORY_API_URL and MEMORY_API_KEY in your environment before switching.');
    }
    if (!(Number(nodeVersion.split('.')[0]) >= 20)) throw new SetupError('Install Node.js 20 or newer, then run node setup.mjs again.');
    if (await probe('git', ['--version']) === null) throw new SetupError('Install Git, then run node setup.mjs again.');
    if (await probe('docker', ['--version']) === null) throw new SetupError('Install Docker, then run node setup.mjs again.');
    const version = /^(?:Docker Compose version\s+)?v?(\d+)\.(\d+)(?:\.|$)/i.exec(await probe('docker', ['compose', 'version', '--short']) ?? '');
    if (!version || Number(version[1]) < 2 || (Number(version[1]) === 2 && Number(version[2]) < 26)) {
      throw new SetupError('Install Docker Compose 2.26 or newer, then run node setup.mjs again.');
    }
    if (await probe('docker', ['info', '--format', '{{.ServerVersion}}']) === null) {
      throw new SetupError('Start Docker Desktop or Docker Engine, then run node setup.mjs again.');
    }

    const files = memoryFiles(home, env);
    const primary = files.at(-1);
    const foreign = files.filter((file) => file.foreign);
    for (const [, value] of files.flatMap((file) => file.entries)) if (value && value !== LOCAL) redacted.add(value);
    for (const [name, value] of Object.entries(env)) {
      if (value && (isSecretSetting(name) || name === URL_SETTING)) redacted.add(value);
    }
    for (const [name, value] of dotenvEntries(read(join(root, '.env')) ?? '')) {
      if (!isSecretSetting(name)) continue;
      for (const line of value.split(/\r?\n/)) if (line) redacted.add(line);
    }

    if (uninstall) {
      await step('Stopping Team Memory', 'docker', [...compose, 'down', ...(deleteData ? ['-v'] : [])], dockerOptions);
      await unregister(home, env);
      await step('Removing the Team Memory tools', 'npm', ['uninstall', '-g', PACKAGE]);
      if (deleteData) {
        for (const file of files.filter((file) => file.local)) {
          await save(file.path, changeCredentials(file.raw), true, restrict);
        }
      }
      log(deleteData ? 'Team Memory was removed and its local data was deleted.' : 'Team Memory was removed. Its saved data and key are still on this computer.');
      return 0;
    }

    if (foreign.length && !replace) {
      throw new SetupError('Team Memory is set up for another server. To switch to this computer and back up your settings, run node setup.mjs --replace.');
    }

    await step('Starting Team Memory', 'docker', [...compose, 'up', '-d', '--build'], dockerOptions);
    const deadline = now() + 180_000;
    let ready = false;
    do {
      const health = await localRequest('/health').catch(() => null);
      if (health?.ok) { ready = true; break; }
      await wait(1000);
    } while (now() < deadline);
    if (!ready) throw new SetupError(`Team Memory did not start at ${LOCAL}. Check the Team Memory containers in Docker, then run node setup.mjs again.`);

    let key;
    let keyCheckForbidden = false;
    if (!replace) {
      // Only try a key from a file explicitly tied to this server. A 403 may
      // mean the key needs a project scope that /v1/me does not supply.
      for (const file of files.toReversed()) {
        if (!file.local || !file.savedKey) continue;
        const answer = await localRequest('/v1/me', { 'x-memory-api-key': file.savedKey }).catch(() => null);
        if (answer?.ok || answer?.status === 403) {
          key = file.savedKey;
          keyCheckForbidden = answer.status === 403;
          break;
        }
        if (answer?.status !== 401) throw new SetupError('Team Memory could not check the saved key. Try node setup.mjs again.');
      }
    }

    const targets = files.filter((file) => file === primary || file.foreign || (replace && file.local && file.savedKey));
    const updates = targets.filter((file) => !key || !file.local || file.savedKey !== key);
    // Back up the original before a rotation can invalidate any saved key.
    for (const file of updates) {
      if (file.foreign || file.savedKey) await save(`${file.path}.bak-${randomUUID()}`, file.raw, true, restrict);
    }
    if (!key) {
      const first = await step('Creating the Team Memory key', 'docker', [...compose, 'run', '--rm', '-T', 'first-key'], dockerOptions);
      let result = first;
      if (first.stdout.split(/\r?\n/).some((line) => line.trim() === 'a key for "owner" already exists; no new key was created')) {
        result = await step('Replacing the Team Memory key', 'docker', [...compose, 'exec', '-T', 'api', 'node', '-e', ROTATE], dockerOptions);
      }
      key = result.stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => KEY.test(line));
      if (!key) throw new SetupError(`Team Memory did not return a key.\n${clean(`${result.stdout}\n${result.stderr}`)}`);
    }
    redacted.add(key);
    for (const file of targets) {
      if (updates.includes(file)) {
        await save(file.path, changeCredentials(file.raw, key), true, restrict);
      } else if (WINDOWS || (statSync(file.path).mode & 0o777) !== 0o600) {
        await restrict(file.path);
      }
    }

    await step('Installing the Team Memory tools', 'npm', ['i', '-g', '.']);
    await step('Connecting your agents', 'agent-memory-install', []);
    try {
      await step('Checking the Team Memory installation', 'agent-memory-doctor', []);
    } catch (cause) {
      if (keyCheckForbidden && cause instanceof SetupError) {
        throw new SetupError(`${cause.message}\nSetup kept your saved key. To make a new local key, run node setup.mjs --replace.`);
      }
      throw cause;
    }
    log(`Team Memory is running on this computer and the agent tools are installed.\nYour key is stored in ${primary.path}.\nRestart your agent.\nTry saying "Save to team memory: I like short answers."`);
    return 0;
  } catch (cause) {
    error(cause instanceof SetupError ? cause.message : 'Team Memory could not finish updating its files. Check permissions and try again.');
    return 1;
  }
}

function isScript(path) {
  if (!path) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(path)).href;
  } catch {
    return false;
  }
}

if (isScript(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
