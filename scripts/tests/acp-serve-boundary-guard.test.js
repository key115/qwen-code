/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: eslint.config.js に定義された「アーキテクチャ境界」ルールの回帰テスト。
// packages/cli/src/acp-integration/（ACP = Agent Client Protocol 連携。IDE などから CLI を
// エージェントとして呼ぶための層）は、packages/cli/src/serve/（デーモン/HTTP サーバー層）の内部を
// import してはならない（Issue #8084）。共有したいロジックは packages/cli/src/runtime/ に置く方針。
// このテストは ESLint の Node API でコード片を実際に lint し、違反が正しく検出されるかを確かめる。
// ESLint 設定を書き換えたときに境界チェックがすり抜けるようになっていないかを守るのが目的。
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

// 【補足】リポジトリルートを cwd として ESLint を生成するので、本物の eslint.config.js が使われる。
const eslint = new ESLint({ cwd: root });

// Static imports are reported by no-restricted-imports; dynamic import() is
// reported by no-restricted-syntax because the former never sees it.
//
// 日本語
// 静的 import は no-restricted-imports ルールが報告し、動的 import() は
// no-restricted-syntax ルールが報告する（前者のルールは動的 import() を検査できないため）。
// 【補足】そのため、この 2 つのルール ID による報告だけを「境界違反」として数える。
const BOUNDARY_RULES = new Set([
  'no-restricted-imports',
  'no-restricted-syntax',
]);

// 【補足】与えたコード 1 行を、acp-integration 配下に置かれた架空のファイル（boundary-probe.ts）
// として lint し、境界ルールの違反報告だけを返す。filePath を指定することで、
// eslint.config.js の files: ['packages/cli/src/acp-integration/**'] に一致させている
// （ファイル自体はディスク上に存在しなくてよい）。
async function restrictedReports(statement) {
  const filePath = join(
    root,
    'packages/cli/src/acp-integration/boundary-probe.ts',
  );
  const [result] = await eslint.lintText(`${statement}\n`, { filePath });
  return result.messages.filter((m) => BOUNDARY_RULES.has(m.ruleId));
}

// Bare-directory specifiers resolve to packages/cli/src/serve/index.ts, a
// barrel re-exporting the full daemon surface — they must be caught by the
// same guard that blocks deep serve/ internals (#8084).
//
// 日本語
// ディレクトリだけを指定した import（'../serve'）は packages/cli/src/serve/index.ts に解決される。
// これはデーモンの機能をまるごと再エクスポートするバレル（barrel）ファイルなので、
// serve/ の深い内部パスを禁止しているのと同じガードで検出されなければならない（#8084）。
// 【補足】it.each は配列の各要素でテストを繰り返す。%s がテスト名の中で要素に置き換わる。
it.each(['../serve', '../../serve'])(
  'blocks the bare barrel specifier %s from acp-integration',
  async (specifier) => {
    const reports = await restrictedReports(
      `import { createServeApp } from '${specifier}';`,
    );
    expect(reports).toHaveLength(1);
    expect(reports[0].message).toContain('acp-integration');
  },
);

// 【補足】import だけでなく `export { ... } from` による再エクスポートでも境界を越えられるので、それも禁止されることを確認。
it('blocks a bare barrel re-export from acp-integration', async () => {
  const reports = await restrictedReports(
    `export { createServeApp } from '../serve';`,
  );
  expect(reports).toHaveLength(1);
});

// 【補足】従来から禁止していた serve/ の具体的なファイル指定も、引き続き検出されること。
it('still blocks deep serve/ internals from acp-integration', async () => {
  const reports = await restrictedReports(
    `import { createServeApp } from '../serve/index.js';`,
  );
  expect(reports).toHaveLength(1);
});

// 【補足】型だけの import/export（import type）は実行時には消えるが、モジュール間の依存としては
// 残るため、これも境界違反として扱うことを確認する。
it('blocks type-only imports and re-exports from serve/ from acp-integration', async () => {
  expect(
    await restrictedReports(`import type { ServeAppDeps } from '../serve';`),
  ).toHaveLength(1);
  expect(
    await restrictedReports(`export type { ServeAppDeps } from '../serve';`),
  ).toHaveLength(1);
});

// 【補足】動的 import()（実行時にモジュールを読み込む構文）でも境界を越えられないこと。
// こちらは no-restricted-syntax 側のルールで検出される。
it('blocks a dynamic import() of serve/ from acp-integration', async () => {
  const reports = await restrictedReports(
    `async function probe() { await import('../serve/index.js'); }`,
  );
  expect(reports).toHaveLength(1);
  expect(reports[0].message).toContain('acp-integration');
});

// 【補足】大文字小文字違い（Serve/）でのすり抜けも防げているかの確認。
// macOS/Windows のように大文字小文字を区別しないファイルシステムでは '../Serve' でも同じファイルに解決されるため。
it('blocks a case-variant dynamic import() of Serve/ from acp-integration', async () => {
  const reports = await restrictedReports(
    `async function probe() { await import('../Serve/index.js'); }`,
  );
  expect(reports).toHaveLength(1);
});

// 【補足】逆方向の確認: 許可された共有層 runtime/ からの import は、静的でも動的でも報告されないこと
// （ルールが広すぎて正当なコードまで弾かないことを保証する）。
it('allows neutral runtime/ contracts from acp-integration', async () => {
  expect(
    await restrictedReports(
      `import { something } from '../runtime/contracts.js';`,
    ),
  ).toHaveLength(0);
  expect(
    await restrictedReports(
      `async function probe() { await import('../runtime/contracts.js'); }`,
    ),
  ).toHaveLength(0);
  // A computed specifier (not a string literal) has no source.value, so the
  // dynamic guard must not reject it — the import target is unknowable at
  // lint time.
  //
  // 日本語
  // 文字列リテラルではなく変数で指定した import 先には source.value（静的に分かる値）が無い。
  // lint 時点では読み込み先が分からないので、動的 import のガードはこれを違反にしてはならない。
  expect(
    await restrictedReports(
      `async function probe() { const target = '../runtime/contracts.js'; await import(target); }`,
    ),
  ).toHaveLength(0);
});
