#!/usr/bin/env node
/**
 * Build the one file we hand to someone else: `npm pack` respects package.json
 * "files", then this script proves the tarball contains every shipped asset and
 * nothing machine-local before publishing a SHA-256 next to it.
 *
 *   npm run pack:plugin             # run all tests, pack, verify
 *   npm run pack:plugin -- --skip-tests
 *
 * The output is a single `.tgz` a person can paste into DSH's Add plugin dialog.
 * Git, SSH keys and registry publishing are not involved.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DIST = join(ROOT, 'dist')
const MIN_PACKED_BYTES = 8 * 1024 * 1024
const MAX_PACKED_BYTES = 25 * 1024 * 1024
const FORBIDDEN = [
  /^package\/(?:test|\.demo-video|\.github|\.git|node_modules|scripts|dist)\//,
  /^package\/assets\/wd\/audio-neural\/failures\.json$/,
  /^package\/package-lock\.json$/,
]

function log(message) {
  process.stdout.write(message + '\n')
}

function walk(dir, prefix = '') {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    const rel = prefix ? prefix + '/' + entry.name : entry.name
    if (entry.isDirectory()) out.push(...walk(full, rel))
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

/** Expand package.json "files" into the exact expected member list. */
function expectedFiles(manifest) {
  const files = new Set(['package.json'])
  for (const entry of manifest.files ?? []) {
    const clean = entry.replace(/\/+$/, '')
    const full = join(ROOT, clean)
    if (!existsSync(full)) throw new Error('package.json files entry does not exist: ' + entry)
    if (statSync(full).isDirectory()) {
      for (const rel of walk(full)) files.add(clean + '/' + rel.split(sep).join('/'))
    } else {
      files.add(clean)
    }
  }
  return files
}

/** Read a gzip-compressed tar without a dependency. Handles ustar prefixes and PAX paths. */
function readTar(gz) {
  const buffer = gunzipSync(gz)
  const entries = new Map()
  let offset = 0
  let pendingPath = ''
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim()
    const size = sizeText ? parseInt(sizeText, 8) : 0
    const type = String.fromCharCode(header[156])
    const bodyStart = offset + 512
    const body = buffer.subarray(bodyStart, bodyStart + size)
    const name = prefix ? prefix + '/' + rawName : rawName
    if (type === 'x') {
      const match = /(?:^|\n)\d+ path=([^\n]+)\n/.exec(body.toString('utf8'))
      pendingPath = match ? match[1] : ''
    } else if (type === '0' || type === '\0') {
      entries.set(pendingPath || name, size)
      pendingPath = ''
    }
    offset = bodyStart + Math.ceil(size / 512) * 512
  }
  return entries
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { cwd: ROOT, stdio: 'inherit', ...options })
}

/** Run npm without depending on a `npm` shim being on PATH (Windows included). */
function npm(args, options = {}) {
  const cli = process.env.npm_execpath
  if (cli && cli.endsWith('.js')) return run(process.execPath, [cli, ...args], options)
  return run(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, options)
}

function runTests() {
  log('• running the test suites')
  run(process.execPath, ['test/sw-baseline.mjs'])
  run(process.execPath, ['--test', 'test/web-data.mjs', 'test/web-scene.mjs'])
}

function main() {
  const skipTests = process.argv.includes('--skip-tests')
  if (!skipTests) runTests()

  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  mkdirSync(DIST, { recursive: true })
  for (const name of readdirSync(DIST)) {
    if (/^word-desk-dsh-plugin-.*\.tgz$/.test(name)) rmSync(join(DIST, name), { force: true })
  }

  log('• packing with npm pack')
  const output = npm(['pack', '--pack-destination', DIST, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  const packed = JSON.parse(output)
  const result = Array.isArray(packed) ? packed[0] : packed
  const tarball = join(DIST, result.filename)
  const bytes = readFileSync(tarball)

  const entries = readTar(bytes)
  const expected = expectedFiles(manifest)
  const missing = [...expected].filter((name) => !entries.has('package/' + name))
  const extra = [...entries.keys()]
    .map((name) => name.replace(/^package\//, ''))
    .filter((name) => !expected.has(name))

  const problems = []
  if (missing.length > 0) problems.push('missing from tarball: ' + missing.join(', '))
  if (extra.length > 0) problems.push('unexpected files in tarball: ' + extra.join(', '))
  for (const name of entries.keys()) {
    const rule = FORBIDDEN.find((pattern) => pattern.test(name))
    if (rule) problems.push('machine-local or forbidden path packed: ' + name)
  }
  if (bytes.length < MIN_PACKED_BYTES || bytes.length > MAX_PACKED_BYTES) {
    problems.push(`packed size ${bytes.length} is outside ${MIN_PACKED_BYTES}..${MAX_PACKED_BYTES}`)
  }

  const required = [
    'lib/index.js', 'lib/client.js', 'cordis.patch.yml', 'icon.svg',
    'locale/en.json', 'locale/zh.json',
    'assets/wd/index.html', 'assets/wd/app.js', 'assets/wd/scene.js',
    'assets/wd/sw.js', 'assets/wd/content/manifest.json',
    'assets/wd/audio-neural/index.json',
  ]
  for (const name of required) {
    if (!entries.has('package/' + name)) problems.push('required file missing: ' + name)
  }
  const mp3 = [...entries.keys()].filter((name) => name.startsWith('package/assets/wd/audio-neural/words/') && name.endsWith('.mp3'))
  if (mp3.length < 3000) problems.push(`too few pronunciation files: ${mp3.length}`)

  if (problems.length > 0) {
    for (const problem of problems) log('✖ ' + problem)
    process.exitCode = 1
    return
  }

  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const unpacked = [...entries.values()].reduce((sum, size) => sum + size, 0)
  const report = {
    name: manifest.name,
    version: manifest.version,
    file: result.filename,
    packedBytes: bytes.length,
    unpackedBytes: unpacked,
    entries: entries.size,
    pronunciationFiles: mp3.length,
    sha256,
    builtAt: new Date().toISOString(),
  }
  writeFileSync(join(DIST, `${result.filename}.sha256`), `${sha256}  ${result.filename}\n`)
  writeFileSync(join(DIST, 'pack-report.json'), JSON.stringify(report, null, 2) + '\n')
  writeFileSync(join(DIST, 'install-notes-zh.txt'), `Word Desk 插件安装说明（发给对方）

你会收到一个文件：
  ${result.filename}

不要解压它。按下面四步操作：

1. 把这个 tgz 保存到电脑上，例如「下载」文件夹。
2. 打开 DSH 桌面端 → 左侧「插件」→ 右上「添加插件」→「安装第三方插件」。
3. 在“包名或地址”里粘贴 tgz 的完整路径：
   - Windows：在文件资源管理器里按住 Shift 右键点这个 tgz →「复制文件地址」，回到 DSH 粘贴；如果两端有英文引号，删掉引号。
   - macOS：在访达里按住 Option 右键点这个 tgz →「拷贝 … 为路径名」，再粘贴。
   Windows 示例：C:\\Users\\你的名字\\Downloads\\${result.filename}
   如果粘贴后提示路径不存在，先把 tgz 放到 D:\\WordDesk\\ 这类简单路径（不要带引号）再复制一次。
4. 点「安装」→ 完成后点「立即启用」。若提示重启或刷新，按提示做一次。

如果插件列表里已经有一个异常或旧版的 Word Desk，先把它移除，再按上面步骤安装 tgz；
不要和 GitHub 安装混用。

第一次打开 Word Desk 时，它会自动使用这台 DSH 当前的默认模型。
如果提示没有可用模型：打开「插件」→ Word Desk → word-desk-bridge 这一行，
在 provider / model 下拉里选一个可用的组合，点「保存」。下拉是空的，
说明这台 DSH 还没登录模型账号，先到 DSH 设置里登录模型，再回来点「重新读取」。
全程不需要输入命令，也不需要修改任何配置文件。

为什么不要用 GitHub 地址安装：
pnpm 对 GitHub 默认走 HTTPS；如果这台机器的 git 只能通过 SSH 连 GitHub，
会在下载插件前报 ERR_PNPM_GIT_RESOLVE_FAILED。tgz 安装只读本地文件，
不经过 Git 和网络。

文件核对（可选）：
  sha256 ${sha256}
  ${result.filename}
`)

  log('')
  log(`✔ ${tarball}`)
  log(`  ${(bytes.length / 1024 / 1024).toFixed(2)} MB packed · ${(unpacked / 1024 / 1024).toFixed(2)} MB unpacked · ${entries.size} files`)
  log(`  ${mp3.length} pronunciation MP3s verified`)
  log(`  sha256 ${sha256}`)
  log(`  checksum ${join(DIST, `${result.filename}.sha256`)}`)
}

main()
