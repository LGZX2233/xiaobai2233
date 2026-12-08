// Locations shared by the migrated bridge verification files.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const TESTS = dirname(dirname(fileURLToPath(import.meta.url)));
let candidate = TESTS;
while (!existsSync(join(candidate, ".git"))) {
  const parent = dirname(candidate);
  if (parent === candidate) throw new Error("Project Kernel workspace root was not found");
  candidate = parent;
}
export const WORKSPACE_ROOT = candidate;
export const KERNEL_ROOT = join(WORKSPACE_ROOT, "project-package", "kernel");
const localPython = join(WORKSPACE_ROOT, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
export const PYTHON = process.env.PYTHON || (existsSync(localPython) ? localPython : "python");
export const runtimeModule = (name) => pathToFileURL(join(KERNEL_ROOT, "bridge", "protocol", name)).href;
