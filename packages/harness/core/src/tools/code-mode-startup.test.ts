/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 起動時の許可設定（--tools / coreTools / disallowedTools）と
// CodeMode ツールの組み合わせを検証するテスト。
// - CodeMode（モデルが書いたスクリプトでツールをまとめて呼ぶツール）と、その相棒の
//   CodeModeWait（実行中スクリプトの完了待ち）は常にペアで公開される必要がある。
// - permissions/settings/startup-rules.ts の permissionRulesFromStartup() が作る deny ルールと、
//   tool-registry.ts の getModelFunctionDeclarations()（モデルに渡すツール一覧）を組み合わせて確認する。
// - 実際の設定は test-utils/config.ts の makeFakeConfig() で作り、vi.spyOn で一部のゲッターだけ差し替える。
import { afterEach, expect, it, vi } from 'vitest';
import { CodeModeTool, CodeModeWaitTool } from './code-mode.js';
import { ToolRegistry } from './tool-registry.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { permissionRulesFromStartup } from '../permissions/settings/startup-rules.js';
import { buildModelStreamTools } from '../qoder/tools/function-declarations.js';
import { requestPrefixFacts } from '../utils/requestPrefixDiagnostics.js';

// 【補足】各テスト後に vi.spyOn で差し替えたメソッドを元に戻し、テスト間で状態が漏れないようにする。
afterEach(() => vi.restoreAllMocks());

// 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest に相当）。
// `as const` で配列要素をリテラル型 'on' | 'only' に固定し、getCodeModeExposure の戻り値型に合わせている。
// 検証内容: coreTools: ['CodeMode'] のように CodeMode だけを明示的に許可した場合でも、
// 相棒の CodeModeWait が deny されず、モデルには 2 つとも公開されること。
// これが無いと、スクリプトを開始できても完了を待つ手段がなく CodeMode が使い物にならない。

it.each(['on', 'only'] as const)(
  'retains the CodeMode companion for an explicit allowlist in %s mode',
  (mode) => {
    const config = makeFakeConfig();
    const deny =
      permissionRulesFromStartup({ coreTools: ['CodeMode'] }).deny.cliArg ?? [];
    vi.spyOn(config, 'getExcludeTools').mockReturnValue(new Set(deny));
    vi.spyOn(config, 'getCodeModeExposure').mockReturnValue(mode);
    const registry = new ToolRegistry(config, true);
    registry.registerTool(new CodeModeTool(config));
    registry.registerTool(new CodeModeWaitTool(config));
    expect(
      registry
        .getModelFunctionDeclarations()
        .map((tool) => tool.name)
        .sort(),
    ).toEqual(['CodeMode', 'CodeModeWait']);
  },
);

// 【補足】逆に、ユーザーが disallowedTools で CodeModeWait を明示的に禁止した場合は、
// 上記の「相棒を自動で残す」処理がその禁止を上書きしてはいけないことを確認する（明示的な指定が優先）。
it('preserves an explicit companion denial even when CodeMode is allowlisted', () => {
  const deny = permissionRulesFromStartup({
    coreTools: ['CodeMode'],
    disallowedTools: ['CodeModeWait'],
  }).deny.cliArg;
  expect(deny).toContain('CodeModeWait');
});

// 【補足】--tools を空（coreTools: []）で起動した場合は、全ツールが deny されるため、
// 後から CodeMode が有効化されても CodeMode/CodeModeWait は公開されず、ツール一覧は空配列のままであることを検証する。
// tools_bytes: 2 は JSON の "[]"（2 バイト）を意味し、ハッシュも空配列の SHA-256 に固定されている。
it.each(['on', 'only'] as const)(
  'keeps --tools empty when CodeMode %s becomes enabled for a later session',
  (mode) => {
    const config = makeFakeConfig();
    const deny =
      permissionRulesFromStartup({ coreTools: [] }).deny.cliArg ?? [];
    vi.spyOn(config, 'getExcludeTools').mockReturnValue(new Set(deny));
    vi.spyOn(config, 'getCodeModeExposure').mockReturnValue(mode);
    const registry = new ToolRegistry(config, true);
    registry.registerTool(new CodeModeTool(config));
    registry.registerTool(new CodeModeWaitTool(config));
    const tools = buildModelStreamTools(
      registry.getModelFunctionDeclarations(),
    );
    // A failure reports only a digest and size, never the schema descriptions.
    // 失敗時に報告するのはハッシュ（digest）とサイズだけで、スキーマの説明文そのものは出さない。
    // 【補足】requestPrefixFacts は utils/requestPrefixDiagnostics.ts にある診断用関数で、
    // リクエスト先頭部分（ツール定義など）の同一性をハッシュで比較するために使う（プロンプトキャッシュの診断向け）。
    const facts = requestPrefixFacts({ messages: [], tools });
    expect({
      hash: facts['tools_sha256'],
      bytes: facts['tools_bytes'],
    }).toEqual({
      hash: '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
      bytes: 2,
    });
  },
);
