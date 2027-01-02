import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

export const CJK_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;

export const ALLOWLIST = [
  {
    file: "apps/desktop/src/lib/generationContext.ts",
    pattern: /chars\?\|characters/,
    reason: "Character-count annotation stripping regex, not UI copy",
  },
  {
    file: "crates/core/src/draft/output_contract.rs",
    pattern: /(这是|以下是|下面是|标题|字数|字符数|共|字|（|）|【|】|：)/,
    reason: "CV-133 CJK narration/title/character-count annotation matchers, not UI copy",
  },
  {
    file: "crates/core/src/draft_lint.rs",
    pattern: /'[。，；：！？、]'/,
    reason: "CJK punctuation delimiters for sentence and repeated-punctuation parsing",
  },
  {
    file: "crates/core/src/publish.rs",
    pattern: /'[。，]'/,
    reason: "CJK sentence-ending punctuation for URL boundary scanning",
  },
  {
    file: "crates/core/src/deai/guard.rs",
    pattern: /^\s*"(绕过|规避|检测分|水印|判定|ai 概率|通过检测|这是 ai 写的)",\s*$/,
    reason: "Internal banned-claim guard term table",
  },
  {
    file: "apps/desktop/src/lib/draftMedia.ts",
    pattern: /(图片\|海报\|封面|视频\|短片\|分镜|音乐\|配乐\|歌曲|语音\|旁白\|配音|重做\|改一下\|优化)/,
    reason: "Multilingual keyword detection for content form inference",
  },
  {
    file: "apps/desktop/src/lib/pluginPresets.ts",
    pattern: /(双11|双12|年货节|春节|冬至|中秋|苹方)/,
    reason: "Festival name and CJK font family preset matchers",
  },
  {
    file: "apps/desktop/src/components/dialogs/communityDialog.tsx",
    pattern: /生图\|生成图\|视觉\|视频/,
    reason: "Multilingual template keyword detection regex",
  },
  {
    file: "apps/desktop/src/components/views/home.tsx",
    pattern: /(banned:\s*\[|tags\.add\("#|s\.includes\("咖啡"\)|s\.includes\("攝影"\)|s\.includes\("故事"\))/,
    reason: "Platform banned-word list and Traditional Chinese hashtag suggestions",
  },
  {
    file: "apps/desktop/src/components/views/studio.tsx",
    pattern: /(tags\.add\("#|s\.includes\("咖啡"\)|s\.includes\("攝影"\)|s\.includes\("故事"\))/,
    reason: "Multilingual keyword detection and Traditional Chinese hashtag suggestions",
  },
  {
    file: "apps/desktop/src/lib/workflowRunner.ts",
    pattern: /export const LEGACY_STEP_PAUSED_SENTINEL = "步骤已暂停";/,
    reason: "Backward-compatible reader for legacy saved paused-step sentinel",
  },
  {
    file: "apps/desktop/src/lib/topicLoop/contract.ts",
    pattern: /"候选"|"已选中"|"已确认骨架"|"成品草稿"|"已发布"/,
    reason: "Internal topic-loop gate state enum values",
  },
  {
    file: "apps/desktop/src/lib/topicLoop/gate.ts",
    pattern: /"候选"|"已选中"|"已确认骨架"|"成品草稿"|"已发布"/,
    reason: "Internal topic-loop gate state transitions",
  },
  {
    file: "apps/desktop/src/lib/topicLoop/premiumVisual.ts",
    pattern: /"已确认骨架"|"成品草稿"/,
    reason: "Internal topic-loop gate state checks",
  },
  {
    file: "apps/desktop/src/lib/topicLoop/topicDiscovery.ts",
    pattern: /status:\s*"候选"/,
    reason: "Internal topic-loop gate state enum value",
  },
  {
    file: "apps/desktop/src/lib/topicLoop/viralTeardown.ts",
    pattern: /"候选"|"已选中"|"已确认骨架"|"成品草稿"/,
    reason: "Internal topic-loop gate state enum values",
  },
];

export function stripCommentsAndCfgTests(source, ext) {
  if (ext === ".html") {
    return source.replace(/<!--[\s\S]*?-->/g, (m) => "\n".repeat((m.match(/\n/g) ?? []).length));
  }
  const isRust = ext === ".rs";
  if (isRust) {
    const cfgTestRe = /#\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+[a-zA-Z0-9_]+\s*\{/g;
    const ranges = [];
    let match;
    while ((match = cfgTestRe.exec(source)) !== null) {
      let depth = 1;
      let j = match.index + match[0].length;
      while (j < source.length && depth > 0) {
        const ch = source[j];
        if (ch === "/" && source[j + 1] === "/") {
          while (j < source.length && source[j] !== "\n") j += 1;
        } else if (ch === "/" && source[j + 1] === "*") {
          j += 2;
          let cd = 1;
          while (j < source.length && cd > 0) {
            if (source[j] === "/" && source[j + 1] === "*") { cd += 1; j += 2; }
            else if (source[j] === "*" && source[j + 1] === "/") { cd -= 1; j += 2; }
            else j += 1;
          }
        } else if (ch === '"') {
          j += 1;
          while (j < source.length) {
            if (source[j] === "\\") j += 2;
            else if (source[j] === '"') { j += 1; break; }
            else j += 1;
          }
        } else {
          if (ch === "{") depth += 1;
          else if (ch === "}") depth -= 1;
          j += 1;
        }
      }
      ranges.push([match.index, j]);
    }
    if (ranges.length > 0) {
      let cursor = 0;
      let rebuilt = "";
      for (const [start, end] of ranges) {
        rebuilt += source.slice(cursor, start);
        rebuilt += "\n".repeat((source.slice(start, end).match(/\n/g) ?? []).length);
        cursor = end;
      }
      rebuilt += source.slice(cursor);
      source = rebuilt;
    }
  }

  const out = [];
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (isRust && source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          if (source[i] === "\n") out.push("\n");
          i += 1;
        }
      }
      continue;
    }
    if (!isRust && ch === "/") {
      const prev = out.slice().reverse().find((c) => !/\s/.test(c));
      if (!prev || "(=,:![&|?;+-*%^~`".includes(prev)) {
        out.push("/");
        i += 1;
        let inClass = false;
        while (i < len && source[i] !== "\n") {
          const rc = source[i];
          if (rc === "\\") {
            out.push(rc, source[i + 1] ?? "");
            i += 2;
            continue;
          }
          if (rc === "[") inClass = true;
          else if (rc === "]") inClass = false;
          else if (rc === "/" && !inClass) {
            out.push("/");
            i += 1;
            break;
          }
          out.push(rc);
          i += 1;
        }
        continue;
      }
    }
    if (ch === '"' || (!isRust && ch === "'")) {
      const q = ch;
      out.push(q);
      i += 1;
      while (i < len) {
        if (source[i] === "\\") {
          out.push(source[i], source[i + 1] ?? "");
          i += 2;
        } else if (source[i] === q) {
          out.push(q);
          i += 1;
          break;
        } else {
          out.push(source[i]);
          i += 1;
        }
      }
      continue;
    }
    if (isRust && ch === "r" && (next === '"' || next === "#")) {
      let hashes = 0;
      let j = i + 1;
      while (source[j] === "#") { hashes += 1; j += 1; }
      if (source[j] === '"') {
        const closing = `"${"#".repeat(hashes)}`;
        out.push(source.slice(i, j + 1));
        i = j + 1;
        while (i < len) {
          if (source.startsWith(closing, i)) {
            out.push(closing);
            i += closing.length;
            break;
          }
          out.push(source[i]);
          i += 1;
        }
        continue;
      }
    }
    // Strip `/* */` comments inside JS/TS template strings while keeping real strings.
    if (!isRust && ch === "`") {
      out.push("`");
      i += 1;
      while (i < len) {
        if (source[i] === "\\") {
          out.push(source[i], source[i + 1] ?? "");
          i += 2;
        } else if (source[i] === "`") {
          out.push("`");
          i += 1;
          break;
        } else if (source[i] === "/" && source[i + 1] === "*") {
          i += 2;
          while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
            if (source[i] === "\n") out.push("\n");
            i += 1;
          }
          i += 2;
        } else {
          out.push(source[i]);
          i += 1;
        }
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

export function scanSourceForCjk(relPath, content) {
  const ext = path.extname(relPath);
  const stripped = stripCommentsAndCfgTests(content, ext);
  const violations = [];
  const lines = stripped.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!CJK_PATTERN.test(line)) continue;
    const allowed = ALLOWLIST.some((entry) => entry.file === relPath && entry.pattern.test(line));
    if (!allowed) {
      violations.push({ file: relPath, line: i + 1, text: line.trim() });
    }
  }
  return violations;
}

function collectMountedRustTestFiles(files) {
  const excluded = new Set();
  const modRe = /#\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([a-zA-Z0-9_]+)\s*;/g;
  for (const file of files) {
    if (!file.endsWith(".rs")) continue;
    const text = fs.readFileSync(file, "utf8");
    let m;
    while ((m = modRe.exec(text)) !== null) {
      const modName = m[1];
      const dir = path.dirname(file);
      const stem = path.basename(file, ".rs");
      excluded.add(path.join(dir, `${modName}.rs`));
      excluded.add(path.join(dir, stem, `${modName}.rs`));
    }
  }
  return excluded;
}

function walkFiles(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "target" || entry.name === "dist") continue;
      walkFiles(full, exts, out);
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function isExcludedTestFile(abs, rel, mountedTests) {
  return (
    mountedTests.has(abs) ||
    rel.includes("/tests/") ||
    rel.includes("/__tests__/") ||
    /\.test\./.test(rel) ||
    rel.endsWith("/tests.rs") ||
    rel.endsWith("/test_support.rs")
  );
}

function runSelfTest() {
  const failCase = scanSourceForCjk("apps/desktop/src/fake.tsx", "export const label = '保存';");
  if (failCase.length !== 1) throw new Error("Self-test failed: expected CJK UI copy to be detected");
  const commentCase = scanSourceForCjk("apps/desktop/src/fake.tsx", "// 中文注释\n/* 块注释 */\nexport const ok = 'Save';");
  if (commentCase.length !== 0) throw new Error("Self-test failed: comments should be ignored");
  const cssCase = scanSourceForCjk("apps/desktop/src/fake.css.ts", "export const css = `/* 中文注释 */ .a { content: '保存'; }`;");
  if (cssCase.length !== 1) throw new Error("Self-test failed: CSS string literal should still be checked");
  const rustTestCase = scanSourceForCjk("crates/core/src/fake.rs", 'pub fn ok() {}\n#[cfg(test)]\nmod tests { const S: &str = "测试"; }');
  if (rustTestCase.length !== 0) throw new Error("Self-test failed: #[cfg(test)] mod should be ignored");
  const allowCase = scanSourceForCjk("apps/desktop/src/lib/workflowRunner.ts", 'export const LEGACY_STEP_PAUSED_SENTINEL = "步骤已暂停";');
  if (allowCase.length !== 0) throw new Error("Self-test failed: allowlisted entry should pass");
  const excludedCases = [
    ["/repo/apps/desktop/tests/foo.test.tsx", "apps/desktop/tests/foo.test.tsx"],
    ["/repo/apps/desktop/src/lib/__tests__/bar.test.ts", "apps/desktop/src/lib/__tests__/bar.test.ts"],
    ["/repo/crates/core/src/draft/tests.rs", "crates/core/src/draft/tests.rs"],
    ["/repo/crates/core/src/mounted_tests.rs", "crates/core/src/mounted_tests.rs"],
  ];
  const mounted = new Set(["/repo/crates/core/src/mounted_tests.rs"]);
  for (const [abs, rel] of excludedCases) {
    if (!isExcludedTestFile(abs, rel, mounted)) {
      throw new Error(`Self-test failed: expected test file ${rel} to be excluded`);
    }
  }
  if (isExcludedTestFile("/repo/apps/desktop/src/App.tsx", "apps/desktop/src/App.tsx", mounted)) {
    throw new Error("Self-test failed: production file should not be excluded");
  }
}

function checkCapabilitiesAndHtml() {
  const html = fs.readFileSync(path.join(REPO_ROOT, "apps/desktop/index.html"), "utf8");
  if (!/<html[^>]*\blang=["']en["']/i.test(html)) {
    throw new Error('apps/desktop/index.html must declare <html lang="en">');
  }
  const capPath = path.join(REPO_ROOT, "apps/desktop/src-tauri/host/capabilities/default.json");
  if (!fs.existsSync(capPath)) {
    throw new Error("Missing apps/desktop/src-tauri/host/capabilities/default.json");
  }
  const cap = JSON.parse(fs.readFileSync(capPath, "utf8"));
  const tauriConf = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "apps/desktop/src-tauri/host/tauri.conf.json"), "utf8"),
  );
  const expectedLabel = tauriConf.app?.windows?.[0]?.label ?? "main";
  if (JSON.stringify(cap.windows) !== JSON.stringify([expectedLabel])) {
    throw new Error(`Capability windows mismatch: got ${JSON.stringify(cap.windows)}, expected [${expectedLabel}]`);
  }
  const expectedPerms = [
    "core:event:allow-listen",
    "core:event:allow-unlisten",
    "core:window:allow-internal-toggle-maximize",
    "core:window:allow-minimize",
    "core:window:allow-start-dragging",
  ];
  const actualPerms = [...(cap.permissions ?? [])].sort();
  if (JSON.stringify(actualPerms) !== JSON.stringify(expectedPerms)) {
    throw new Error(`Capability permissions mismatch: got ${JSON.stringify(actualPerms)}`);
  }
}

function main() {
  runSelfTest();
  checkCapabilitiesAndHtml();

  const candidates = [];
  walkFiles(path.join(REPO_ROOT, "apps/desktop/src"), [".ts", ".tsx"], candidates);
  candidates.push(path.join(REPO_ROOT, "apps/desktop/index.html"));
  walkFiles(path.join(REPO_ROOT, "apps/desktop/src-tauri/crates/bridge/src"), [".rs"], candidates);
  walkFiles(path.join(REPO_ROOT, "apps/desktop/src-tauri/host/src"), [".rs"], candidates);
  const cratesDir = path.join(REPO_ROOT, "crates");
  for (const crateName of fs.readdirSync(cratesDir)) {
    walkFiles(path.join(cratesDir, crateName, "src"), [".rs"], candidates);
  }

  const mountedTests = collectMountedRustTestFiles(candidates);
  const violations = [];
  for (const abs of candidates) {
    const rel = path.relative(REPO_ROOT, abs).replace(/\\/g, "/");
    if (isExcludedTestFile(abs, rel, mountedTests)) {
      continue;
    }
    const content = fs.readFileSync(abs, "utf8");
    violations.push(...scanSourceForCjk(rel, content));
  }

  if (violations.length > 0) {
    console.error("English UI regression check failed:");
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line}: ${v.text}`);
    }
    process.exit(1);
  }
  console.log("English UI guard passed (0 violations, html lang=en, capabilities minimal).");
}

main();
