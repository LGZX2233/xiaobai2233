import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repository = fileURLToPath(new URL('../../../', import.meta.url))
const pythonPath = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']
const probe = 'import sys; assert sys.version_info >= (3, 12); import mcp, project_kernel.interfaces.headless.mcp'
let verifiedPython

/** Resolve the host-owned defaults of an installed local bundle. */
export function applyLocalBundleDefaults(input) {
  if (input?.autoConfigure !== true) return input
  const { autoConfigure, ...config } = input
  if (config.enabled !== true) return config

  const repoRoot = config.repoRoot ?? repository
  const hasCatalog = existsSync(join(repoRoot, 'project-package', 'extensions', 'hannes-workbench', 'client', 'catalog.json'))
  const hasCheckout = existsSync(join(repoRoot, 'project-package', 'kernel', 'pyproject.toml'))
  const hasReleaseBundle = existsSync(join(repoRoot, 'xiaobai-bundle.json'))
  if (!hasCatalog || (!hasCheckout && !hasReleaseBundle)) {
    throw new Error('The xiaobai DSH bundle requires a local link to a complete xiaobai checkout or unpacked release bundle.')
  }

  const dshHome = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'))
  const projectDataRoot = config.projectDataRoot ?? join(dshHome, 'xiaobai-data')
  const pythonExecutable = config.pythonExecutable ?? compatiblePython(repoRoot, dshHome)
  const decisionRouting = config.decisionRouting ?? true
  return { ...config, repoRoot, projectDataRoot, pythonExecutable, decisionRouting }
}

function compatiblePython(repoRoot, dshHome) {
  const override = process.env.XIAOBAI_DSH_PYTHON
  const candidates = override ? [override] : [
    join(dshHome, 'xiaobai-data', 'runtime', ...pythonPath),
    join(repoRoot, '.venv', ...pythonPath),
  ]
  if (candidates.includes(verifiedPython) && existsSync(verifiedPython)) return verifiedPython
  for (const candidate of candidates) {
    if (!isAbsolute(candidate) || !existsSync(candidate)) continue
    const result = spawnSync(candidate, ['-B', '-c', probe], {
      cwd: repoRoot, stdio: 'ignore', timeout: 10_000, windowsHide: true,
    })
    if (result.status === 0) {
      verifiedPython = candidate
      return candidate
    }
  }
  throw new Error('xiaobai requires Python 3.12 with project-kernel[mcp]. Run install-dsh-plugin.ps1 to prepare it or set XIAOBAI_DSH_PYTHON to a configured interpreter.')
}
