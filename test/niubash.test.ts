import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { composeEnv, ensureVendoredCommands, NIU_PATH, resolveWorkdir, VENDOR_DIR } from '../src/niubash.ts'

describe('bundled Niubash', () => {
  it('expands winuxcmd and runs bundled commands with the composed environment', () => {
    const root = ensureVendoredCommands()
    expect(root).toBe(join(VENDOR_DIR, 'winuxcmd'))
    expect(existsSync(join(root!, 'usr', 'bin', 'ls.exe'))).toBe(true)
    expect(ensureVendoredCommands()).toBe(root)
    const env = composeEnv(
      { PATH: 'C:\\Windows\\System32', BASH_ENV: 'evil.sh', 'BASH_FUNC_evil%%': '() { :; }', PWD: 'C:\\wrong', KEEP: 'yes' },
      { DSH_HOME: 'C:\\dsh-home' },
    )
    expect(env).toMatchObject({ NO_COLOR: '1', DSH_HOME: 'C:\\dsh-home', BASH_ENV: undefined, PWD: undefined, 'BASH_FUNC_evil%%': undefined })
    expect(env.KEEP).toBeUndefined()
    expect(env.PATH?.toLowerCase()).toContain(join(root!, 'usr', 'bin').toLowerCase())
    expect(env.PATH?.toLowerCase().endsWith('c:\\windows\\system32')).toBe(true)
    const result = spawnSync(
      NIU_PATH,
      ['-c', 'echo NIU_OK; echo DSH_ENV=$DSH_HOME; command -v ls >/dev/null && echo LS_OK'],
      { cwd: process.cwd(), env, encoding: 'utf8', windowsHide: true, timeout: 15_000 },
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('NIU_OK')
    expect(result.stdout).toContain('DSH_ENV=C:\\dsh-home')
    expect(result.stdout).toContain('LS_OK')
  })
})

describe('resolveWorkdir', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-niub-workdir-'))
  mkdirSync(join(root, 'sub'))
  writeFileSync(join(root, 'file.txt'), 'x')
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('accepts session-relative, Windows, and POSIX forms', () => {
    expect(resolveWorkdir(undefined, root)).toBe(normalize(root))
    expect(resolveWorkdir('sub', root)).toBe(normalize(join(root, 'sub')))
    expect(resolveWorkdir(`"${join(root, 'sub')}"`, root)).toBe(normalize(join(root, 'sub')))
    expect(resolveWorkdir(root.replaceAll('\\', '/'), root)).toBe(normalize(root))
    expect(resolveWorkdir('/tmp', root)).toBe(normalize(tmpdir()))
  })

  it('rejects missing, non-directory, and drive-relative paths', () => {
    expect(() => resolveWorkdir('missing', root)).toThrow(/does not exist/)
    expect(() => resolveWorkdir('file.txt', root)).toThrow(/not a directory/)
    expect(() => resolveWorkdir('C:foo', root)).toThrow(/drive-relative/)
  })
})
