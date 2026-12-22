import { readFileSync } from "node:fs";
import { join } from "node:path";

function readVersion(): string {
  for (const candidate of [join(__dirname, "..", "package.json"), join(__dirname, "..", "..", "package.json")]) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { name?: string; version?: string };
      if (parsed.name === "@agent-memory/service" && typeof parsed.version === "string") return parsed.version;
    } catch {
    }
  }
  return "unknown";
}

export const PACKAGE_VERSION: string = readVersion();
