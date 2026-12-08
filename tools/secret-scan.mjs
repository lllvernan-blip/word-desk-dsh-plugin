/*
 * 提交前扫一遍明文凭据。pre-commit 钩子调它，也可以手动跑。
 *
 *   node tools/secret-scan.mjs            只看暂存区（钩子用的就是这个）
 *   node tools/secret-scan.mjs --all      扫整个工作区里已跟踪的文件
 *   node tools/secret-scan.mjs --quiet    只在拦下来时出声
 *
 * 为什么扫暂存区而不是工作区：删掉工作区里的密钥但忘了 git add，工作区已经干净了，
 * 要提交的那一份还带着它。读 git show :路径 才看得到真正要进去的内容。
 *
 * 规则与综应练习台的 tools/rules.mjs 同源：那边是桌面版发版闸门留下的，
 * 2026-10-12 实测补过一次（原来只认十六进制尾巴，sk-proj-… 和 sk-ant-api03-… 全漏）。
 * 改这边的时候去那边同步一次，别让两份规则各说各的。
 *
 * 只读：不写文件、不联网、不改 git 状态。
 */
import { spawnSync } from "node:child_process";

const RULES = [
  { name: "服务商 API Key", re: /sk-[A-Za-z0-9_-]{16,}/ },
  { name: "GitHub 令牌", re: /(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
  { name: "PEM 私钥", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

// 演示串和测试串要显式写这个标记才放行。它只放行所在的那一行，
// 写标记的人得自己确认那一行里没有真的东西。
const ALLOW_MARK = "gate-allow";

const argv = process.argv.slice(2);
const scanAll = argv.includes("--all");
const quiet = argv.includes("--quiet");

function git(args, input) {
  const r = spawnSync("git", args, { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return null;
  return r.stdout || "";
}

// 二进制文件不读：把它们当文本逐行扫既没意义又会拖慢。
function isBinary(buf) {
  return buf.includes("\u0000");
}

function filesToScan() {
  if (scanAll) {
    const out = git(["ls-files"]);
    return out ? out.split("\n").filter(Boolean) : [];
  }
  const out = git(["diff", "--cached", "--name-only", "--diff-filter=ACMR"]);
  return out ? out.split("\n").filter(Boolean) : [];
}

function contentOf(file) {
  // 暂存区里的版本；--all 模式下暂存区没有就退到工作区。
  const staged = git(["show", `:${file}`]);
  if (staged !== null && !isBinary(staged)) return staged;
  const wt = git(["show", `HEAD:${file}`]);
  if (wt !== null && !isBinary(wt)) return wt;
  return null;
}

const files = filesToScan();
const found = [];

for (const file of files) {
  const text = contentOf(file);
  if (text === null) continue;
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    if (line.includes(ALLOW_MARK)) return;
    for (const rule of RULES) {
      if (rule.re.test(line)) {
        found.push({ file, line: i + 1, rule: rule.name });
        break;
      }
    }
  });
}

if (found.length === 0) {
  if (!quiet) console.log(`凭据扫描通过（${files.length} 个文件）`);
  process.exit(0);
}

console.error("");
console.error(`拦下了 ${found.length} 处疑似明文凭据：`);
for (const f of found) {
  console.error(`  ${f.file}:${f.line}  ${f.rule}`);
}
console.error("");
console.error("确认那是假串（演示、测试、正则本身）就在那一行加上 " + ALLOW_MARK + " 再提交；");
console.error("是真的，换成环境变量或本机密码库，别提交。");
process.exit(1);
