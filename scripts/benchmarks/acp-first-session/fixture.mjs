/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP 初回セッション起動ベンチマーク（scripts/benchmarks/acp-first-session/）の
// 第 1 段階。計測用の「使い捨て」の HOME / ワークスペースを新規ディレクトリに生成する。
// 使い方: `node fixture.mjs <新規出力ディレクトリ> <ビルド済み dist ディレクトリ>`
// 生成した fixture.json を run.mjs に渡すと、run.mjs が daemon.mjs を起動して計測する。
// 設計の背景は docs/design/acp-first-session-startup.md。
// 生成するもの（すべて合成データで、実ユーザーの環境とは等価でないことを明示している）:
//   - 拡張機能（extension）14 個。うち 5 個は UserPromptSubmit フックを持つ
//   - スキル（SKILL.md + 参照用 JSON 40 個）を拡張内に 73 個、単体で 17 個、計 90 個
//   - settings.json（OpenAI 互換のダミーモデル、テレメトリ無効）と trustedFolders.json
// 「拡張やスキルが多い重い環境」でも初回セッション作成が速いかを再現性高く測るための土台。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const [output, build] = process.argv.slice(2);
// 【補足】以下の assert は前提条件のチェック。出力先は「まだ存在しない」「ビルドディレクトリの外」であり、
// ビルドには cli.js があること。過去の結果が混ざったり、ビルド成果物を汚したりするのを防ぐ。
// realpathSync でシンボリックリンクを解決し、パスの比較を正確にしている。
assert(output && build, 'usage: node fixture.mjs fresh-output frozen-dist');
const outputPath = path.resolve(output);
const root = path.join(
  fs.realpathSync(path.dirname(outputPath)),
  path.basename(outputPath),
);
const buildDir = fs.realpathSync(path.resolve(build));
assert(!fs.existsSync(root), 'output must be a fresh directory');
assert(
  !root.startsWith(`${buildDir}${path.sep}`),
  'output must be outside the build',
);
assert(
  fs.existsSync(path.join(buildDir, 'cli.js')),
  'build must contain cli.js',
);
// 【補足】バンドル後の dist/chunks/ から、ファイル名が `<prefix><ハッシュ>.js` のモジュールを 1 つだけ探す。
// daemon.mjs が `qwen serve` の内部関数（runQwenServe など）を直接 import するために、
// そのチャンクの実パスを fixture.json に記録しておく。
const chunks = path.join(buildDir, 'chunks');
const moduleFile = (prefix) => {
  const names = fs
    .readdirSync(chunks)
    .filter((name) => new RegExp(`^${prefix}[A-Z0-9]+\\.js$`).test(name));
  assert.equal(names.length, 1, `expected one ${prefix} module`);
  return path.join(chunks, names[0]);
};
const serveModule = moduleFile('run-qwen-serve-');
const fastPathModule = moduleFile('fast-path-');
fs.mkdirSync(root, { mode: 0o700 });
const workspace = path.join(root, 'workspace');
const home = path.join(root, 'home');
const qwenHome = path.join(home, '.qwen');
fs.mkdirSync(workspace);
fs.mkdirSync(path.join(root, 'tmp'));
// 【補足】inventory には「リソース」として作ったファイルのサイズと SHA-256 を記録し、
// synthetic-manifest.json に書き出す（どんな負荷で計測したかを後から検証できるようにするため）。
// put(相対パス, 内容, resource) はディレクトリを作りつつファイルを書く小ヘルパー。
const inventory = [];
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const put = (relativePath, content, resource = false) => {
  const file = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (resource) {
    inventory.push({
      relativePath,
      bytes: Buffer.byteLength(content),
      sha256: createHash('sha256').update(content).digest('hex'),
    });
  }
};
// 【補足】addSkill(): スキル 1 個分を生成する。SKILL.md（フロントマター付き）と、
// references/ 配下に 64 レコードずつの JSON を 40 ファイル作り、スキル読み込み時の I/O 負荷を再現する。
let skillCount = 0;
const addSkill = (base, name) => {
  const index = ++skillCount;
  put(
    `${base}/SKILL.md`,
    `---\nname: ${name}\ndescription: Review synthetic scenario ${index} using local examples.\nuser-invocable: true\n---\n# ${name}\n\nRead local examples, compare the expected result, and explain discrepancies.\n`,
    true,
  );
  for (let example = 0; example < 40; example++) {
    const records = Array.from({ length: 64 }, (_, item) => ({
      scenario: index,
      example,
      item,
      input: { left: index * 101 + item, right: example * 13 + item },
      expectedSum: index * 101 + example * 13 + item * 2,
    }));
    put(
      `${base}/references/group-${example % 4}/example-${example}.json`,
      json(records),
      true,
    );
  }
};
// 【補足】拡張機能を 14 個作る。各拡張は qwen-extension.json（マニフェスト）、QWEN.md（コンテキストファイル）、
// commands/review.md（スラッシュコマンド）と 5〜6 個のスキルを持つ。
// 先頭 5 個にはプロンプト送信時に何もしない（`{}` を出力するだけの）フックを登録する。
// `${extensionPath}` はここではテンプレートリテラルではなく通常の文字列で、拡張読み込み時に CLI 側で置換される。
for (let suite = 1; suite <= 14; suite++) {
  const name = `benchmark-suite-${suite}`;
  const base = `home/.qwen/extensions/${name}`;
  const manifest = { name, version: '1.0.0', contextFileName: 'QWEN.md' };
  if (suite <= 5) {
    manifest.hooks = {
      UserPromptSubmit: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: 'node "${extensionPath}/hooks/noop.mjs"',
            },
          ],
        },
      ],
    };
    put(`${base}/hooks/noop.mjs`, "process.stdout.write('{}\\n');\n", true);
  }
  put(`${base}/qwen-extension.json`, json(manifest), true);
  put(
    `${base}/QWEN.md`,
    `# Synthetic suite ${suite}\n\nUse local examples and state assumptions.\n`,
    true,
  );
  put(
    `${base}/commands/review.md`,
    `---\ndescription: Review generic scenario ${suite}.\n---\nSummarize the supplied example.\n`,
    true,
  );
  for (let item = 1; item <= (suite <= 3 ? 6 : 5); item++) {
    addSkill(`${base}/skills/example-${item}`, `example-${item}`);
  }
}
// 【補足】拡張に属さない単体スキルを 17 個作る。16 個はユーザー（home/.qwen）、最後の 1 個はワークスペース側。
for (let item = 1; item <= 17; item++) {
  const base = item === 17 ? 'workspace/.qwen' : 'home/.qwen';
  addSkill(`${base}/skills/standalone-${item}`, `benchmark-standalone-${item}`);
}
assert.equal(skillCount, 90);
put(
  'home/.qwen/settings.json',
  json({
    $version: 4,
    security: { auth: { selectedType: 'openai' } },
    model: { name: 'benchmark-model' },
    telemetry: { enabled: false },
    privacy: { usageStatisticsEnabled: false },
    disableAllHooks: false,
    mcp: { allowed: [] },
  }),
);
// 【補足】ワークスペースを信頼済みフォルダーに登録し、起動時の信頼確認で止まらないようにする。
put('home/.qwen/trustedFolders.json', json({ [workspace]: 'TRUST_FOLDER' }));
// 【補足】workload は計測条件の要約。run.mjs と結果 summary.json にそのまま引き継がれる。
// resources: 31 = 拡張 14 + 単体スキル 17。
const workload = {
  synthetic: true,
  equivalentToPrivateWorkload: false,
  resources: 31,
  extensions: 14,
  standaloneSkills: 17,
  skills: skillCount,
  promptHooks: 5,
  sessionStartHooks: 0,
  mcpServers: 0,
  nativeActivationPreseeded: false,
  resourceFiles: inventory.length,
  resourceBytes: inventory.reduce((sum, file) => sum + file.bytes, 0),
};
put('synthetic-manifest.json', json({ ...workload, inventory }));
// 【補足】fixture.json は run.mjs / daemon.mjs が読む設定ファイル。各種パス（HOME、ワークスペース、
// tmp、runtime ディレクトリ、CLI 本体、serve モジュール）を絶対パスで渡す。
put(
  'fixture.json',
  json({
    root,
    buildDir,
    cliEntry: path.join(buildDir, 'cli.js'),
    serveModule,
    fastPathModule,
    workspace,
    home,
    qwenHome,
    tmp: path.join(root, 'tmp'),
    runtime: path.join(root, 'runtime'),
    workload,
  }),
);
console.log(JSON.stringify(workload));
