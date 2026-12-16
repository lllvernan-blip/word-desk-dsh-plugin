#!/usr/bin/env node
// Build & verify deliverable .tgz (dereferencing symlinks via temp staging dir).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DIST = join(ROOT, 'dist')
const MAX_PACKED_BYTES = 7 * 1024 * 1024
const FORBIDDEN = [
  /^package\/(?:test|\.demo-video|\.github|\.git|node_modules|scripts|dist)\//,
  /^package\/assets\/wd\/audio-neural\/failures\.json$/,
  /^package\/package-lock\.json$/,
]

const log = (msg) => process.stdout.write(msg + '\n')
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit', ...opts })

function walk(dir, prefix = '') {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const rel = prefix ? prefix + '/' + name : name
    const st = statSync(full)
    if (st.isDirectory()) out.push(...walk(full, rel))
    else if (st.isFile()) out.push(rel)
  }
  return out
}

function copyMaterialized(src, dst) {
  const st = statSync(src)
  if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true })
    for (const name of readdirSync(src)) copyMaterialized(join(src, name), join(dst, name))
  } else if (st.isFile()) {
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(src, dst)
  }
}

function expectedFiles(manifest) {
  const files = new Set(['package.json'])
  for (const entry of manifest.files ?? []) {
    const clean = entry.replace(/\/+$/, '')
    const full = join(ROOT, clean)
    if (!existsSync(full)) throw new Error('package.json files entry does not exist: ' + entry)
    if (statSync(full).isDirectory()) {
      for (const rel of walk(full)) files.add(clean + '/' + rel.split(sep).join('/'))
    } else files.add(clean)
  }
  return files
}

function readTar(gz) {
  const buffer = gunzipSync(gz), entries = new Map()
  let offset = 0, pendingPath = ''
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every(b => b === 0)) break
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim()
    const size = sizeText ? parseInt(sizeText, 8) : 0
    const type = String.fromCharCode(header[156])
    const bodyStart = offset + 512, name = prefix ? prefix + '/' + rawName : rawName
    if (type === 'x') {
      const m = /(?:^|\n)\d+ path=([^\n]+)\n/.exec(buffer.subarray(bodyStart, bodyStart + size).toString('utf8'))
      pendingPath = m ? m[1] : ''
    } else if (type === '0' || type === '\0') {
      entries.set(pendingPath || name, size)
      pendingPath = ''
    }
    offset = bodyStart + Math.ceil(size / 512) * 512
  }
  return entries
}

function npm(args, opts = {}) {
  const cli = process.env.npm_execpath
  if (cli && cli.endsWith('.js')) return run(process.execPath, [cli, ...args], opts)
  return run(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, opts)
}

function main() {
  if (!process.argv.includes('--skip-tests')) {
    log('• running the test suites')
    run(process.execPath, ['test/sw-baseline.mjs'])
    run(process.execPath, ['--test', 'test/web-data.mjs', 'test/web-scene.mjs'])
  }

  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  mkdirSync(DIST, { recursive: true })
  for (const name of readdirSync(DIST)) {
    if (/^word-desk-dsh-plugin-.*\.tgz$/.test(name)) rmSync(join(DIST, name), { force: true })
  }

  // Stage files into a temporary directory with dereferenced symlinks so the tarball contains real files.
  const stage = mkdtempSync(join(tmpdir(), 'wd-pack-'))
  let result, bytes
  try {
    for (const rel of ['package.json', ...(manifest.files ?? []).map(f => f.replace(/\/+$/, ''))]) {
      copyMaterialized(join(ROOT, rel), join(stage, rel))
    }
    log('• packing with npm pack')
    const output = npm(['pack', '--pack-destination', DIST, '--json'], {
      cwd: stage, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    })
    const packed = JSON.parse(output)
    result = Array.isArray(packed) ? packed[0] : packed
    bytes = readFileSync(join(DIST, result.filename))
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }

  const tarball = join(DIST, result.filename)
  const entries = readTar(bytes)
  const expected = expectedFiles(manifest)
  const missing = [...expected].filter(name => !entries.has('package/' + name))
  const extra = [...entries.keys()].map(name => name.replace(/^package\//, '')).filter(name => !expected.has(name))

  const problems = []
  if (missing.length) problems.push('missing from tarball: ' + missing.join(', '))
  if (extra.length) problems.push('unexpected files in tarball: ' + extra.join(', '))
  for (const name of entries.keys()) {
    if (FORBIDDEN.some(re => re.test(name))) problems.push('machine-local or forbidden path packed: ' + name)
  }
  if (bytes.length > MAX_PACKED_BYTES) {
    problems.push(`packed size ${bytes.length} exceeds the ${MAX_PACKED_BYTES}-byte budget`)
  }
  const required = [
    'lib/index.js', 'lib/client.js', 'cordis.patch.yml', 'icon.svg', 'locale/en.json', 'locale/zh.json',
    'assets/wd/index.html', 'assets/wd/app.js', 'assets/wd/env.js', 'assets/wd/scene.js',
    'assets/wd/sw.js', 'assets/wd/content/manifest.json', 'assets/wd/audio-neural/index.json',
  ]
  for (const name of required) if (!entries.has('package/' + name)) problems.push('required file missing: ' + name)
  const sensePath = 'assets/wd/content/pronunciation/'
  const senses = JSON.parse(readFileSync(join(ROOT, sensePath, 'sources.json'), 'utf8'))
  if (!entries.has('package/' + sensePath + 'sources.json')) problems.push('sense audio attribution missing')
  for (const row of senses) if (entries.get('package/' + sensePath + row.name) !== row.bytes) problems.push('sense audio missing or truncated: ' + row.name)
  const audioPath = 'assets/wd/audio-neural/'
  const idx = JSON.parse(readFileSync(join(ROOT, audioPath, 'index.json'), 'utf8'))
  const pronunciations = Object.keys(idx.words).length
  const shardSizes = idx.packs.map(pack => entries.get('package/' + audioPath + pack))
  const shardOffsets = idx.packs.map(() => 0)
  if (pronunciations !== 3400) problems.push('unexpected pronunciation word count: ' + pronunciations)
  for (const [word, [p, start, count]] of Object.entries(idx.words)) {
    if (start !== shardOffsets[p] || count <= 0 || !shardSizes[p] || start + count > shardSizes[p]) {
      problems.push('bad pronunciation slice: ' + word)
      break
    }
    shardOffsets[p] += count
  }
  if (shardOffsets.some((end, i) => end !== shardSizes[i])) problems.push('audio index does not cover all packed bytes')

  if (problems.length) {
    for (const p of problems) log('✖ ' + p)
    process.exitCode = 1
    return
  }

  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const unpacked = [...entries.values()].reduce((s, n) => s + n, 0)
  const report = {
    name: manifest.name, version: manifest.version, file: result.filename,
    packedBytes: bytes.length, unpackedBytes: unpacked, entries: entries.size,
    pronunciations, pronunciationPacks: idx.packs.length, sha256, builtAt: new Date().toISOString(),
  }
  writeFileSync(join(DIST, `${result.filename}.sha256`), `${sha256}  ${result.filename}\n`)
  writeFileSync(join(DIST, 'pack-report.json'), JSON.stringify(report, null, 2) + '\n')
  writeFileSync(join(DIST, 'install-notes-zh.txt'),
    `Word Desk 插件安装说明（发给对方）\n\n你会收到一个文件：\n  ${result.filename}\n\n不要解压它。按下面四步操作：\n\n` +
    `1. 把这个 tgz 保存到电脑上，例如「下载」文件夹。\n2. 打开 DSH 桌面端 → 左侧「插件」→ 右上「添加插件」→「安装第三方插件」。\n` +
    `3. 在“包名或地址”里粘贴 tgz 的完整路径（Windows 按住 Shift 右键「复制文件地址」并去掉两端引号；macOS 按住 Option 右键「拷贝 … 为路径名」）。\n` +
    `4. 点「安装」→ 完成后点「立即启用」。若提示重启或刷新，按提示做一次。如有旧版 Word Desk 请先移除，不要和 GitHub 安装混用。\n\n` +
    `第一次打开会自动使用 DSH 默认模型；若提示没有可用模型，打开「插件」→ Word Desk → word-desk-bridge 选择 provider / model 保存即可。\n\n` +
    `文件核对（可选）：\n  sha256 ${sha256}\n  ${result.filename}\n`)

  log(`\n✔ ${tarball}\n  ${(bytes.length / 1024 / 1024).toFixed(2)} MB packed · ${(unpacked / 1024 / 1024).toFixed(2)} MB unpacked · ${entries.size} files`)
  log(`  ${pronunciations} pronunciation clips verified in ${idx.packs.length} shards\n  sha256 ${sha256}\n  checksum ${join(DIST, `${result.filename}.sha256`)}`)
}

main()
