/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-exposure.ts のテスト。「あるエージェントからツールがどう見えるか
// （公開方法 = exposure）」を決める関数群を検証する。公開方法は次の 5 種類:
//   - declared: モデルにツール定義として送る（通常のツール呼び出し）
//   - inline:   CodeMode（モデルがスクリプトを書いて複数ツールをまとめて呼ぶ方式）経由でのみ呼べ、
//               シグネチャは CodeMode の説明文に埋め込む
//   - deferred: CodeMode 経由でのみ呼べ、スクリプト内の探索（discovery）で見つける
//   - meta:     CodeMode の無いエージェントが mcp_call 経由で呼ぶ
//   - hidden:   宣言もされず呼べもしない
// ツール定義をすべてモデルに送るとプロンプト（コンテキストウィンドウ）を圧迫するため、
// 一部を後回し（deferred）にしてトークンを節約するのが狙い。
// 設定 `codeMode.deferredTools` には名前や `*` パターンを書き、先頭 `!` で「宣言のまま残す」指定になる。
import { describe, expect, it } from 'vitest';
import type { ToolExposureHints } from '../codemode/types.js';
import {
  ineffectiveDeferredNames,
  patternsMayDeferMcp,
  readDeferredToolPatterns,
  resolveExposure,
  resolveMcpRegistration,
  type ExposureTool,
} from './tool-exposure.js';

// 【補足】テスト用のツール（名前と公開ヒント exposureHints だけ持つ）を作るヘルパー。
// mcp は「MCP サーバー docs のツール」であることを示す名前空間ヒント。
const tool = (
  name: string,
  exposureHints: ToolExposureHints = {},
): ExposureTool => ({ name, exposureHints });
const mcp = { namespace: { kind: 'mcp', server: 'docs' } } as const;

// （訳）エージェントの種類: on/only は CodeMode を持つ（only は CodeMode 専用）。meta は CodeMode を
// 持たないが mcp_call を宣言している。bare はどちらも持たない。
// Agent views: on/only have CodeMode; meta lacks it but declares mcp_call; bare has neither.
const agents = {
  on: { codeMode: 'on', metaCall: false },
  only: { codeMode: 'only', metaCall: false },
  meta: { metaCall: true },
  bare: { metaCall: false },
} as const;

// 【補足】resolveExposure は「最初に一致した規則で決まる」単一の判定関数。各行の意味:
// [説明, ツール, deferredTools のパターン, mcpViaCodeMode（MCP を CodeMode 経由にするか）, エージェント種別, 期待値]
// 代表的な規則: modelOnly（スクリプトからは呼べない）なら常に declared /
// pinned（固定指定）はパターンより優先 / `!` の除外は include より優先 / `*` はワイルドカード
// （名前全体に一致させる。正規表現の特殊文字は文字どおりに扱う）。
describe('resolveExposure', () => {
  it.each([
    ['model-only stays declared', tool('Agent', { modelOnly: true }), ['Agent'], true, 'only', 'declared'],
    ['model-only MCP tools stay declared', tool('mcp__docs__a', { ...mcp, modelOnly: true }), [], true, 'on', 'declared'],
    ['tools without a structured result are inlined', tool('NotebookEdit'), [], false, 'only', 'inline'],
    ['meta tools are hidden from CodeMode agents', tool('mcp_call', { metaTool: 'mcp' }), [], true, 'on', 'hidden'],
    ['meta tools serve agents without CodeMode', tool('mcp_call', { metaTool: 'mcp' }), ['*'], true, 'meta', 'declared'],
    ['pinned beats patterns and modes', tool('mcp__docs__a', { ...mcp, pinned: true }), ['*'], true, 'on', 'declared'],
    ['!name beats an earlier include', tool('ImageGen', { defaultDeferred: true }), ['*', '!ImageGen'], false, 'on', 'declared'],
    ['!pattern beats the tool default', tool('ImageGen', { defaultDeferred: true }), ['!Image*'], false, 'on', 'declared'],
    ['include by exact name', tool('Read'), ['Read'], false, 'on', 'deferred'],
    ['include by wildcard', tool('mcp__docs__search', mcp), ['mcp__docs__*'], false, 'on', 'deferred'],
    ['wildcards anchor the whole name', tool('mcp__docs__search', mcp), ['docs*'], false, 'on', 'declared'],
    ['regex characters are literal', tool('a.b'), ['a?b'], false, 'on', 'declared'],
    ['CodeMode defers MCP tools', tool('mcp__docs__a', mcp), [], true, 'on', 'deferred'],
    ['explicit exclusions keep MCP tools declared', tool('mcp__docs__a', mcp), ['!mcp__docs__*'], true, 'on', 'declared'],
    ['CodeMode leaves built-ins declared', tool('Read'), [], true, 'on', 'declared'],
    ['server opt-in is a default', tool('mcp__docs__a', { ...mcp, defaultDeferred: true }), [], false, 'on', 'deferred'],
    ['tool default applies without settings', tool('ImageGen', { defaultDeferred: true }), [], false, 'on', 'deferred'],
    ['only inlines built-ins', tool('Read'), [], false, 'only', 'inline'],
    ['only discovers MCP tools, even pinned ones', tool('mcp__docs__a', { ...mcp, pinned: true }), [], true, 'only', 'deferred'],
    ['only discovers deferred built-ins', tool('ImageGen', { defaultDeferred: true }), [], true, 'only', 'deferred'],
    ['without CodeMode deferred MCP goes through mcp_call', tool('mcp__docs__a', mcp), [], true, 'meta', 'meta'],
    ['without mcp_call deferred MCP stays declared', tool('mcp__docs__a', mcp), [], true, 'bare', 'declared'],
    ['without CodeMode deferred built-ins stay declared', tool('ImageGen', { defaultDeferred: true }), [], false, 'meta', 'declared'],
    ['otherwise declared', tool('Read'), [], false, 'meta', 'declared'],
  ] as const)('%s', (_label, subject, patterns, mcpViaCodeMode, agent, expected) => {
    expect(
      resolveExposure(subject, { patterns, mcpViaCodeMode, ...agents[agent] }),
    ).toBe(expected);
  });
});

// 【補足】MCP ツールの登録方法を決める関数のテスト。各行: [CodeMode 設定, lazy 設定, 期待 mode, 期待 mcpViaCodeMode]。
// CodeMode があればスクリプトが全 MCP ツールを探索・呼び出すので常に 'full' 登録。
// lazy（遅延登録: mcp_call 経由）の希望が効くのは CodeMode が無いときだけ。
describe('resolveMcpRegistration', () => {
  it.each([
    [undefined, false, 'full', false],
    [undefined, true, 'lazy', false],
    ['on', false, 'full', true],
    ['on', true, 'full', true],
    ['only', false, 'full', true],
    ['only', true, 'full', true],
  ] as const)(
    'CodeMode %s with lazy=%s registers %s',
    (codeMode, lazy, mode, mcpViaCodeMode) => {
      expect(resolveMcpRegistration(codeMode, lazy)).toEqual({
        mode,
        mcpViaCodeMode,
      });
    },
  );
});

// 【補足】設定値 codeMode.deferredTools を扱う補助関数のテスト。
describe('deferredTools settings helpers', () => {
  // 【補足】設定ファイルは手書きされるため、配列でない値や文字列以外の要素は無視する（例外にしない）。
  it('reads only string entries and tolerates malformed settings', () => {
    expect(readDeferredToolPatterns(undefined)).toEqual([]);
    expect(readDeferredToolPatterns({ deferredTools: 'ImageGen' })).toEqual([]);
    expect(
      readDeferredToolPatterns({ deferredTools: ['ImageGen', 1, '!Read'] }),
    ).toEqual(['ImageGen', '!Read']);
  });

  it.each([
    [['ImageGen'], false],
    [['!mcp__*'], false],
    [['mcp__docs__*'], true],
    [['mcp__docs__search'], true],
    [['m*'], true],
    [['*'], true],
  // 【補足】↑ MCP サーバー接続前でも、パターンが MCP ツール（mcp__ で始まる名前）に一致しうるかを判定する。
  // 'm*' や '*' も一致しうるので true、'!mcp__*'（除外指定）は false。表示文言の切り替えに使われる。
  ] as const)('detects patterns that may defer MCP tools: %j', (patterns, expected) => {
    expect(patternsMayDeferMcp(patterns)).toBe(expected);
  });

  // 【補足】設定に完全一致で書かれた名前のうち、modelOnly（スクリプトから呼べない）ツールを報告する。
  // こうした指定は効果が無い（後回しにできない）ので、ユーザーへの警告に使う【推測】。
  // ワイルドカード・除外指定・未登録の名前は対象外。
  it('reports exact names of tools that scripts cannot call', () => {
    expect(
      ineffectiveDeferredNames(
        ['TaskStop', 'ImageGen', 'Task*', '!TaskStop', 'Missing'],
        [tool('TaskStop', { modelOnly: true }), tool('ImageGen')],
      ),
    ).toEqual(['TaskStop']);
  });
});
