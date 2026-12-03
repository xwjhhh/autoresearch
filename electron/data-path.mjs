import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve, win32 } from "node:path";

export function resolveDefaultDataRoot({ isDev, sourceDirectory, executablePath, documentsPath, envPath }) {
  if (envPath) return resolve(envPath);
  if (isDev) return join(resolve(sourceDirectory, ".."), "data");

  let current = dirname(resolve(executablePath));
  while (true) {
    if (existsSync(join(current, ".autoresearch-root"))) return join(current, "data");
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return join(documentsPath, "AutoResearch");
}

export function resolveDefaultEnvironmentRoot({ dataRoot, isolated = false, platform = process.platform, pathExists = existsSync }) {
  if (isolated || platform !== "win32" || !pathExists("D:\\")) return join(dataRoot, "Environments");
  let workspace = dataRoot;
  try { workspace = realpathSync.native(dataRoot); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const key = win32.resolve(workspace).toLowerCase();
  const workspaceId = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return win32.join("D:\\AutoResearch\\Environments", workspaceId);
}
