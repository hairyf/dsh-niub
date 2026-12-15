import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const VENDOR_DIR = fileURLToPath(new URL('../vendor/', import.meta.url))
export const NIU_PATH = join(VENDOR_DIR, 'niu.exe')
export const EXEC_DEFAULTS = {
  timeoutMs: 120_000,
  maxTimeoutMs: 600_000,
  stdoutMaxBytes: 64_000,
  maxSpillBytes: 64 * 1024 * 1024,
  graceMs: 3_000,
} as const

const WINUX = join(VENDOR_DIR, 'winuxcmd')
const WINUX_READY = join(WINUX, '.complete')
const WINUX_LS = join(WINUX, 'usr', 'bin', 'ls.exe')
const WINUX_ARCHIVE = join(VENDOR_DIR, 'winuxcmd.tar.gz')

export function ensureVendoredCommands(): string | undefined {
  if (existsSync(WINUX_READY) && existsSync(WINUX_LS))
    return WINUX
  try {
    for (const entry of readdirSync(VENDOR_DIR)) {
      if (entry.startsWith('winuxcmd.expand-'))
        rmSync(join(VENDOR_DIR, entry), { recursive: true, force: true })
    }
  }
  catch {}
  if (!existsSync(WINUX_ARCHIVE))
    return undefined
  const staging = join(VENDOR_DIR, `winuxcmd.expand-${process.pid}-${Date.now()}`)
  try {
    mkdirSync(staging, { recursive: true })
    const root = process.env.SystemRoot ?? process.env.windir
    const systemTar = root === undefined ? undefined : join(root, 'System32', 'tar.exe')
    const tar = systemTar !== undefined && existsSync(systemTar) ? systemTar : 'tar'
    execFileSync(tar, ['-xzf', WINUX_ARCHIVE, '-C', staging], { stdio: 'ignore', windowsHide: true })
    if (!existsSync(join(staging, 'usr', 'bin', 'ls.exe'))) return undefined
    writeFileSync(join(staging, '.complete'), `${WINUX_ARCHIVE}\n`)
    if (!(existsSync(WINUX_READY) && existsSync(WINUX_LS))) {
      rmSync(WINUX, { recursive: true, force: true })
      renameSync(staging, WINUX)
    }
    rmSync(staging, { recursive: true, force: true })
  }
  catch {
    rmSync(staging, { recursive: true, force: true })
  }
  return existsSync(WINUX_READY) && existsSync(WINUX_LS) ? WINUX : undefined
}

export function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim()
  const quoted = trimmed.length >= 2 && ((trimmed[0] === '"' && trimmed.at(-1) === '"') || (trimmed[0] === '\'' && trimmed.at(-1) === '\''))
  return quoted ? trimmed.slice(1, -1).trim() : trimmed
}

function pathKey(path: string): string {
  return normalize(path).replaceAll('/', '\\').toLowerCase()
}

const CLEARED_ENV_KEYS = ['PWD', 'OLDPWD', 'MSYSTEM', 'MSYS2_PATH_TYPE', 'BASH_ENV', 'ENV', 'CDPATH', 'GLOBIGNORE', 'POSIXLY_CORRECT', 'SHELLOPTS', 'BASHOPTS', 'BASH_COMPAT', 'BASH_XTRACEFD', 'PS4', 'PROMPT_COMMAND', 'IFS'] as const

export function composeEnv(inherited: NodeJS.ProcessEnv, dshEnv: Record<string, string>): NodeJS.ProcessEnv {
  const dirs = [VENDOR_DIR, WINUX, join(WINUX, 'bin'), join(WINUX, 'usr', 'bin'), join(WINUX, 'usr', 'local', 'bin')].filter(existsSync)
  const seen = new Set<string>(), parts: string[] = []
  for (const raw of [...dirs, ...(inherited.PATH ?? inherited.Path ?? '').split(';')]) {
    const entry = stripMatchingQuotes(raw)
    const key = pathKey(entry)
    if (entry.length === 0 || seen.has(key)) continue
    seen.add(key)
    parts.push(entry)
  }
  const path = parts.join(';')
  const env: NodeJS.ProcessEnv = { NO_COLOR: '1', TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat', CHERE_INVOKING: '1', PATH: path }
  for (const key of CLEARED_ENV_KEYS)
    env[key] = undefined
  for (const key of Object.keys(inherited)) {
    if (/^BASH_FUNC_/i.test(key))
      env[key] = undefined
  }
  return { ...env, ...dshEnv }
}

function isWindowsAbsolute(path: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('\\\\')
}

function assertDirectory(path: string): string {
  const absolute = normalize(path)
  let stats
  try {
    stats = statSync(absolute)
  }
  catch {
    throw new Error(`workdir does not exist or is not accessible: ${absolute}`)
  }
  if (!stats.isDirectory())
    throw new Error(`workdir is not a directory: ${absolute}`)
  return absolute
}

export function resolveWorkdir(requested: string | undefined, sessionCwd: string | undefined): string {
  const base = sessionCwd !== undefined && sessionCwd.length > 0 ? sessionCwd : process.cwd()
  if (requested === undefined || requested.trim().length === 0)
    return assertDirectory(base)
  const value = stripMatchingQuotes(requested)
  if (isWindowsAbsolute(value))
    return assertDirectory(value)
  if (/^[a-zA-Z]:/.test(value))
    throw new Error(`workdir ${JSON.stringify(value)} is drive-relative; use an absolute path such as C:\\... or a path relative to the session cwd`)
  if (value.startsWith('/')) {
    let mapped: string | undefined
    if (value === '~' || value.startsWith('~/')) mapped = resolve(homedir(), value.slice(2).replaceAll('/', '\\'))
    else if (value === '/tmp' || value.startsWith('/tmp/')) mapped = resolve(tmpdir(), value.slice(5).replaceAll('/', '\\'))
    else {
      const match = /^\/(?:cygdrive\/)?([a-zA-Z])(?:\/(.*))?$/.exec(value)
      if (match?.[1] !== undefined)
        mapped = `${match[1].toUpperCase()}:\\${(match[2] ?? '').replaceAll('/', '\\')}`
    }
    if (mapped === undefined)
      throw new Error(`workdir ${JSON.stringify(value)} is an absolute POSIX path without a drive mapping; use a Windows path (C:\\...), /c, /d, /tmp, or ~`)
    return assertDirectory(mapped)
  }
  return assertDirectory(resolve(base, value))
}
