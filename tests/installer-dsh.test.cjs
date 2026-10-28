const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  parseOptions,
  renderDshPatchBlock,
  renderDshDisableBlock,
  dshBundleInstalled,
  updateDshPatch,
  removeDshPatch,
  listDshProfiles,
  resolveDshProfiles,
} = require("../bin/agent-session-titles.cjs");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "session-titles-dsh-"));
}

function writePatch(content) {
  const directory = tempDir();
  const file = path.join(directory, "cordis.patch.yml");
  if (content !== undefined) {
    fs.writeFileSync(file, content);
  }
  return file;
}

test("renderDshPatchBlock 包含禁用行、相对路径和语言", () => {
  const block = renderDshPatchBlock("../../plugins/dsh-session-titles/lib/index.js", "en");
  assert.match(block, /# >>> agent-session-titles \(managed\) >>>/);
  assert.match(block, /- id: session-title-llm\n  disabled: true/);
  assert.match(block, /- id: optional-session-title-all-prompts\n  disabled: true/);
  assert.match(block, /name: "\.\.\/\.\.\/plugins\/dsh-session-titles\/lib\/index\.js"/);
  assert.match(block, /language: en/);
  assert.match(block, /# <<< agent-session-titles \(managed\) <<</);
});

test("renderDshDisableBlock 只禁用内置 provider，不插入插件行", () => {
  const block = renderDshDisableBlock();
  assert.match(block, /- id: session-title-llm\n  disabled: true/);
  assert.match(block, /- id: optional-session-title-all-prompts\n  disabled: true/);
  assert.doesNotMatch(block, /insert:/);
  assert.doesNotMatch(block, /agent-session-titles"/);
});

test("dshBundleInstalled 识别 profile bundle 安装", () => {
  const home = tempDir();
  fs.writeFileSync(
    path.join(home, "package.json"),
    JSON.stringify({ dependencies: { "dsh-session-titles": "link:../plugins/dsh-session-titles" } }),
  );
  assert.equal(dshBundleInstalled(home), true);

  const other = tempDir();
  fs.writeFileSync(
    path.join(other, "package.json"),
    JSON.stringify({ dsh: { profile: { bundles: ["dsh-session-titles"] } } }),
  );
  assert.equal(dshBundleInstalled(other), true);

  const direct = tempDir();
  fs.writeFileSync(path.join(direct, "package.json"), JSON.stringify({ dependencies: {} }));
  assert.equal(dshBundleInstalled(direct), false);
  assert.equal(dshBundleInstalled(tempDir()), false);
});

test("updateDshPatch 把默认空序列替换成受管块", () => {
  const file = writePatch("# profile patch\n[]\n");
  const block = renderDshPatchBlock("../../plugins/dsh-session-titles/lib/index.js", "zh");
  const result = updateDshPatch(file, block);
  assert.equal(result.changed, true);
  assert.ok(result.backup);
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /# profile patch/);
  assert.match(text, /agent-session-titles \(managed\)/);
  assert.doesNotMatch(text, /^\[\]$/m);
});

test("updateDshPatch 在已有序列末尾追加并可重复替换", () => {
  const file = writePatch("- id: ui-chat\n  config:\n    enabled: true\n");
  const block = renderDshPatchBlock("../../plugins/dsh-session-titles/lib/index.js", "zh");
  updateDshPatch(file, block);
  const first = fs.readFileSync(file, "utf8");
  assert.match(first, /ui-chat/);
  assert.equal((first.match(/agent-session-titles \(managed\)/g) ?? []).length, 2);

  const updated = renderDshPatchBlock("../../plugins/dsh-session-titles/lib/index.js", "en");
  updateDshPatch(file, updated);
  const second = fs.readFileSync(file, "utf8");
  assert.equal((second.match(/# >>> agent-session-titles/g) ?? []).length, 1);
  assert.match(second, /language: en/);
  assert.doesNotMatch(second, /language: zh/);
});

test("updateDshPatch 拒绝非序列文件", () => {
  const file = writePatch("foo: bar\n");
  assert.throws(
    () => updateDshPatch(file, renderDshPatchBlock("../../plugins/dsh-session-titles/lib/index.js", "zh")),
    /不是顶层 YAML 序列/,
  );
});

test("updateDshPatch 拒绝已存在的同名行", () => {
  const file = writePatch("- id: agent-session-titles\n  name: ../../plugins/dsh-session-titles/lib/index.js\n");
  assert.throws(
    () => updateDshPatch(file, renderDshPatchBlock("../../plugins/dsh-session-titles/lib/index.js", "zh")),
    /已存在 agent-session-titles 行/,
  );
});

test("removeDshPatch 恢复空序列并保留其它条目", () => {
  const file = writePatch("# profile patch\n[]\n");
  const block = renderDshPatchBlock("../../plugins/dsh-session-titles/lib/index.js", "zh");
  updateDshPatch(file, block);
  const result = removeDshPatch(file);
  assert.equal(result.changed, true);
  const text = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(text, /agent-session-titles \(managed\)/);
  assert.match(text, /^\[\]$/m);

  const other = writePatch("- id: ui-chat\n  config:\n    enabled: true\n");
  updateDshPatch(other, block);
  removeDshPatch(other);
  const otherText = fs.readFileSync(other, "utf8");
  assert.match(otherText, /ui-chat/);
  assert.doesNotMatch(otherText, /agent-session-titles \(managed\)/);
});

test("listDshProfiles 与 resolveDshProfiles", () => {
  const home = tempDir();
  fs.mkdirSync(path.join(home, "profiles", "desktop"), { recursive: true });
  fs.mkdirSync(path.join(home, "profiles", "web"), { recursive: true });
  fs.writeFileSync(path.join(home, "profiles", "desktop", "cordis.patch.yml"), "[]\n");
  fs.writeFileSync(path.join(home, "profiles", "web", "cordis.patch.yml"), "[]\n");
  fs.mkdirSync(path.join(home, "profiles", "empty"), { recursive: true });

  assert.deepEqual(listDshProfiles(home), ["desktop", "web"]);
  assert.deepEqual(resolveDshProfiles(home, []), ["desktop", "web"]);
  assert.deepEqual(resolveDshProfiles(home, ["web"]), ["web"]);
  assert.throws(() => resolveDshProfiles(home, ["missing"]), /不存在/);
  assert.throws(() => resolveDshProfiles(tempDir(), []), /未找到可用的 DSH profile/);
});

test("parseOptions 支持 DSH 参数并保持旧语义", () => {
  const dshOnly = parseOptions(["--dsh"]);
  assert.equal(dshOnly.target, "none");
  assert.equal(dshOnly.dsh, true);

  const all = parseOptions(["--all"]);
  assert.equal(all.target, "both");
  assert.equal(all.dsh, true);

  const profile = parseOptions(["--dsh-profile", "web"]);
  assert.equal(profile.target, "none");
  assert.deepEqual(profile.dshProfiles, ["web"]);
  assert.equal(profile.dsh, true);

  const combined = parseOptions(["--dsh", "--codex"]);
  assert.equal(combined.target, "codex");
  assert.equal(combined.dsh, true);

  const remove = parseOptions(["--remove-dsh", "--dsh-profile", "web"]);
  assert.equal(remove.removeDsh, true);
  assert.deepEqual(remove.dshProfiles, ["web"]);

  assert.throws(() => parseOptions(["--remove-dsh", "--lang", "en"]), /不能与其它安装参数/);
  assert.throws(() => parseOptions(["--dsh", "--remove-dsh"]), /不能与其它安装参数/);
  assert.throws(() => parseOptions(["--dsh", "--all"]), /不能与/);
  assert.throws(() => parseOptions(["--dsh-profile"]), /需要一个 profile/);
  assert.equal(parseOptions([]).target, "auto");
  assert.equal(parseOptions(["--both"]).target, "both");
});
