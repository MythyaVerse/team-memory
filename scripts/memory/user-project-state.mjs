import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function userMemoryHome() {
  const home = homedir();
  return process.env.AGENT_MEMORY_HOME || (home ? join(home, ".agent-memory") : "");
}

function assertOutsideProject(root, home) {
  const path = relative(root, home);
  if (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)) {
    throw new Error("agent-memory home is inside the project folder");
  }
}

function resolveDirectory(path) {
  try {
    return realpathSync.native(path);
  } catch (error) {
    const parent = dirname(path);
    if (error?.code !== "ENOENT" || parent === path) throw error;
    return join(resolveDirectory(parent), basename(path));
  }
}

function projectStateLocation(repoRoot) {
  const root = realpathSync.native(repoRoot);
  const normalized = process.platform === "win32" ? root.replaceAll("\\", "/").toLowerCase() : root;
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  const configuredHome = userMemoryHome();
  if (!configuredHome) throw new Error("agent-memory home is unavailable");
  const home = resolveDirectory(resolve(configuredHome));
  const userHome = homedir();
  const outsideProjectRequired = dirname(root) !== root &&
    (!userHome || relative(root, resolveDirectory(resolve(userHome))) !== "");
  if (outsideProjectRequired) assertOutsideProject(root, home);
  return { home, folders: ["projects", hash] };
}

export function userProjectStatePath(repoRoot, ...parts) {
  const { home, folders } = projectStateLocation(repoRoot);
  return join(home, ...folders, ...parts);
}

export function userProjectStateFolder(repoRoot, parts, create = false) {
  const { home, folders } = projectStateLocation(repoRoot);
  if (create) mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!lstatSync(home).isDirectory()) throw new Error(`not a plain directory: ${home}`);
  let folder = home;
  for (const name of [...folders, ...parts]) {
    folder = join(folder, name);
    if (create) {
      try {
        mkdirSync(folder, { mode: 0o700 });
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
    }
    if (!lstatSync(folder).isDirectory()) throw new Error(`not a plain directory: ${folder}`);
  }
  return folder;
}

export function plainTarget(file) {
  try {
    const stat = lstatSync(file);
    return stat.isFile() && stat.nlink <= 1;
  } catch (error) {
    return error?.code === "ENOENT";
  }
}

export function writeAtomic(file, text, mode) {
  if (!plainTarget(file)) throw new Error(`not a plain file: ${file}`);
  const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  let written = false;
  try {
    writeFileSync(temp, text, { flag: "wx", mode });
    written = true;
    renameSync(temp, file);
  } catch (error) {
    if (written || error?.code !== "EEXIST") {
      try {
        unlinkSync(temp);
      } catch {
      }
    }
    throw error;
  }
}
