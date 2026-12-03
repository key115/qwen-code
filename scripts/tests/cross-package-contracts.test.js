/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

// 【補足】このファイルの役割: パッケージをまたいで共有される定数・型の「定義元は 1 か所」
// 「利用側は定義元から import する」という契約（contract）を固定するテスト。
// 同じ定数が複数パッケージにコピー定義されると、片方だけ値が変わって食い違う事故が起きるため、
// git grep で定義箇所を数え、各利用ファイルの import 文を確認する。

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

// 【補足】`git grep -l -E <正規表現>` で packages 配下からパターンに一致するファイル一覧を返す。
// --untracked で未コミットの新規ファイルも対象にする（新しく重複定義を足した場合も検出するため）。
function definitionFiles(pattern) {
  return execFileSync(
    'git',
    ['grep', '--untracked', '-l', '-E', pattern, '--', 'packages'],
    { cwd: root, encoding: 'utf8' },
  )
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
}

// 【補足】各シンボルの定義パターンと、唯一の定義元（owner）であるべきファイル。
// LIVE_TASK_TOOL_NAMES / LiveTaskToolName は ACP ブリッジのライブタスク用ツール名、
// MAX_SUB_SESSION_* はサブセッション作成ツールに渡すプロンプト/ワークスペース文字数の上限。
const definitions = [
  {
    symbol: 'LIVE_TASK_TOOL_NAMES',
    pattern: '^(export )?(const|let|var) LIVE_TASK_TOOL_NAMES[[:space:]]*[:=]',
    owner: 'packages/acp-bridge/src/bridgeOptions.ts',
  },
  {
    symbol: 'LiveTaskToolName',
    pattern:
      '^(export )?type LiveTaskToolName[[:space:]]*(<[^>]+>)?[[:space:]]*=',
    owner: 'packages/acp-bridge/src/bridgeOptions.ts',
  },
  {
    symbol: 'MAX_SUB_SESSION_PROMPT_CHARS',
    pattern:
      '^(export )?(const|let|var) MAX_SUB_SESSION_PROMPT_CHARS[[:space:]]*[:=]',
    owner: 'packages/core/src/tools/sub-session-constants.ts',
  },
  {
    symbol: 'MAX_SUB_SESSION_WORKSPACE_CHARS',
    pattern:
      '^(export )?(const|let|var) MAX_SUB_SESSION_WORKSPACE_CHARS[[:space:]]*[:=]',
    owner: 'packages/core/src/tools/sub-session-constants.ts',
  },
];

it.each(definitions)('$symbol has one owner', ({ pattern, owner }) => {
  expect(definitionFiles(pattern)).toEqual([owner]);
});

// 【補足】[シンボル, 利用側ファイル, import 元] の組。利用側が定義元（またはその公開サブパス）
// から import していることを確認する。
const imports = [
  [
    'LIVE_TASK_TOOL_NAMES',
    'packages/acp-bridge/src/bridgeClient.ts',
    './bridgeOptions.js',
  ],
  [
    'LIVE_TASK_TOOL_NAMES',
    'packages/cli/src/acp-integration/live/live-task-tools.ts',
    '@qwen-code/acp-bridge/bridgeOptions',
  ],
  [
    'LIVE_TASK_TOOL_NAMES',
    'packages/cli/src/serve/live/live-task-service.ts',
    '@qwen-code/acp-bridge/bridgeOptions',
  ],
  [
    'LiveTaskToolName',
    'packages/cli/src/acp-integration/live/live-task-tools.ts',
    '@qwen-code/acp-bridge/bridgeOptions',
  ],
  [
    'LiveTaskToolName',
    'packages/cli/src/serve/live/live-task-service.ts',
    '@qwen-code/acp-bridge/bridgeOptions',
  ],
  [
    'MAX_SUB_SESSION_PROMPT_CHARS',
    'packages/core/src/tools/create-sub-session.ts',
    './sub-session-constants.js',
  ],
  [
    'MAX_SUB_SESSION_PROMPT_CHARS',
    'packages/acp-bridge/src/bridgeOptions.ts',
    '@qwen-code/qwen-code-core/subSessionConstants',
  ],
  [
    'MAX_SUB_SESSION_PROMPT_CHARS',
    'packages/acp-bridge/src/bridgeClient.ts',
    './bridgeOptions.js',
  ],
  [
    'MAX_SUB_SESSION_WORKSPACE_CHARS',
    'packages/core/src/tools/create-sub-session.ts',
    './sub-session-constants.js',
  ],
  [
    'MAX_SUB_SESSION_WORKSPACE_CHARS',
    'packages/acp-bridge/src/bridgeOptions.ts',
    '@qwen-code/qwen-code-core/subSessionConstants',
  ],
  [
    'MAX_SUB_SESSION_WORKSPACE_CHARS',
    'packages/acp-bridge/src/bridgeClient.ts',
    './bridgeOptions.js',
  ],
];

// 【補足】ファイルから行コメントを除去し、import 文（`import ... ;`）を抜き出して、
// シンボル名と `from '<source>'` の両方を含む文があるかを調べる。
// source は正規表現の特殊文字をエスケープしてから埋め込んでいる。
it.each(imports)('%s is imported by %s', (symbol, path, source) => {
  const text = readFileSync(join(root, path), 'utf8');
  const escapedSource = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const statements =
    text.replace(/\/\/.*$/gm, '').match(/^import[\s\S]*?;$/gm) ?? [];
  expect(
    statements.some(
      (statement) =>
        new RegExp(`\\b${symbol}\\b`).test(statement) &&
        new RegExp(`from ['"]${escapedSource}['"]`).test(statement),
    ),
  ).toBe(true);
});

// 【補足】名前が似た 2 関数の定義場所を固定: ロケール（言語）解決用は core、
// プロンプトに埋め込む前の無害化（sanitize）用は cli。混同して片方に寄せないための確認。
it('distinguishes locale resolution from prompt sanitization', () => {
  expect(
    definitionFiles('^export function getExtensionDisplayName[(]'),
  ).toEqual(['packages/core/src/extension/i18n.ts']);
  expect(
    definitionFiles('^export function getSanitizedExtensionDisplayName[(]'),
  ).toEqual(['packages/cli/src/utils/extension-mention.ts']);
});

// 【補足】core の `./subagentRuntime` サブパス公開（package.json の exports）と、
// 実体ファイル（バレル = 再エクスポート用ファイル）、cli 側のテスト用エイリアス（vitest.config.ts）と
// TypeScript のパス設定（tsconfig.json）の 4 か所が揃っていることを確認する。
// どれか 1 つでも欠けると、ビルド・型チェック・テストのいずれかで解決に失敗する。
it('publishes the external subagent runtime through its declared subpath', () => {
  const pkg = JSON.parse(
    readFileSync(join(root, 'packages/core/package.json'), 'utf8'),
  );
  expect(pkg.exports['./subagentRuntime']).toEqual({
    types: './dist/src/subagent-runtime.d.ts',
    import: './dist/src/subagent-runtime.js',
  });
  const barrel = readFileSync(
    join(root, 'packages/core/src/subagent-runtime.ts'),
    'utf8',
  );
  expect(barrel).toContain("from './agents/runtime/subagent-executor.js'");
  expect(barrel).toContain('ExternalAgentExecutor');
  expect(barrel).toContain('AgentEventEmitter');
  const aliases = readFileSync(
    join(root, 'packages/cli/vitest.config.ts'),
    'utf8',
  );
  expect(aliases).toMatch(
    /'@qwen-code\/qwen-code-core\/subagentRuntime'\s*:\s*path\.resolve\(\s*__dirname,\s*'\.\.\/core\/src\/subagent-runtime\.ts',?\s*\)/,
  );
  const tsconfig = readFileSync(
    join(root, 'packages/cli/tsconfig.json'),
    'utf8',
  );
  expect(tsconfig).toMatch(
    /"@qwen-code\/qwen-code-core\/subagentRuntime"\s*:\s*\[\s*"\.\.\/core\/src\/subagent-runtime\.ts"\s*\]/,
  );
});
