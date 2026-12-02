/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: capability.ts（ワークスペース／セッション用エージェントが呼べるツールの
// 範囲＝能力境界 (capability boundary) を決め、ツール実行直前に判定するガード関数を作るモジュール）の単体テスト。
// - AGENT_TOOL_CLASSIFICATION / classifyAgentTool: 読み取り専用の上限（コアツールごとに allow/deny）
// - createAgentToolInvocationGuard: 上限を適用するガード（Agent Host や紐付けの無い agent セッション用）
// - buildSessionAgentToolConfig / createSessionAgentToolInvocationGuard: session-agents 用。全ツール可だが
//   定義の許可リスト・拒否リストで絞り込める（書き込み等は通常の承認フローを通る）
// 本体の利用者: packages/core/src/config/config.ts、packages/cli/src/acp-integration/session/Session.ts、
// workspace-agents/persona.ts。
import { describe, expect, it } from 'vitest';
import { ToolNames } from '../../tools/tool-names.js';
import {
  buildSessionAgentToolConfig,
  classifyAgentTool,
  createAgentToolInvocationGuard,
  createSessionAgentToolInvocationGuard,
  AGENT_TOOL_CLASSIFICATION,
} from './capability.js';

describe('agent capability boundary', () => {
  // 【補足】検証内容: 分類表のキー集合が ToolNames の全値と完全一致すること。新しいツールを追加したのに
  // 分類を忘れると、このテストが失敗して気付ける（網羅性のガード）。
  it('classifies every core tool exactly once', () => {
    expect(new Set(Object.keys(AGENT_TOOL_CLASSIFICATION))).toEqual(
      new Set(Object.values(ToolNames)),
    );
  });

  // 【補足】検証内容: 表に無いツール（MCP ツール等）は拒否 (deny) すること（フェイルクローズ: 不明なら安全側）。
  // `__proto__` のようなプロトタイプ由来のキーで表の検索をすり抜けられないことも確認する。
  it('fails closed for tools outside the classification table', () => {
    expect(classifyAgentTool('mcp__server__read')).toBe('deny');
    expect(classifyAgentTool('__proto__')).toBe('deny');
  });

  // 【補足】検証内容: 定義なしなら tools: ['*']（全ツール）。定義がある場合は、tools と executionAllowedTools の
  // 積集合を実行許可リストにし（SHELL は tools に無いので除外）、disallowedTools の重複を除くこと。
  it('gives a session agent every tool unless a definition narrows it', () => {
    expect(buildSessionAgentToolConfig()).toEqual({ tools: ['*'] });
    expect(
      buildSessionAgentToolConfig({
        tools: [ToolNames.READ_FILE, ToolNames.EDIT],
        executionAllowedTools: [ToolNames.READ_FILE, ToolNames.SHELL],
        disallowedTools: [ToolNames.SHELL, ToolNames.SHELL],
      }),
    ).toEqual({
      tools: [ToolNames.READ_FILE, ToolNames.EDIT],
      executionAllowedTools: [ToolNames.READ_FILE],
      disallowedTools: [ToolNames.SHELL],
    });
  });

  // 【補足】検証内容: session-agents 用ガードは、許可リストが無ければ書き込み系 (EDIT) も許可し、
  // 許可リスト (READ_FILE のみ) があればそれ以外を拒否すること。
  // AbortController().signal は中断シグナル (AbortSignal)。ガードの入力に必須なのでダミーを渡している。
  it('lets a session agent call writes unless its allowlist excludes them', async () => {
    const base = {
      callId: 'call-1',
      signal: new AbortController().signal,
      args: {},
      cwd: process.cwd(),
    };
    await expect(
      createSessionAgentToolInvocationGuard()({
        ...base,
        toolName: ToolNames.EDIT,
      }),
    ).resolves.toEqual({ allowed: true });
    await expect(
      createSessionAgentToolInvocationGuard(
        undefined,
        new Set([ToolNames.READ_FILE]),
      )({ ...base, toolName: ToolNames.EDIT }),
    ).resolves.toEqual(expect.objectContaining({ allowed: false }));
  });

  // 【補足】検証内容: 拒否リストだけの定義では実行許可リストは作られず (undefined)、拒否リストに挙げた
  // ツールと、'mcp__secrets' に前方一致する MCP ツール (mcp__secrets__read) だけを拒否すること。
  // `as const` は配列をリテラル型の読み取り専用タプルとして扱わせ、[ツール名, 期待値] の型を保つための指定。
  it("denies a session agent its definition's disallowedTools", async () => {
    const base = {
      callId: 'call-1',
      signal: new AbortController().signal,
      args: {},
      cwd: process.cwd(),
    };
    // A deny-only definition: every tool but write_file and one MCP server.
    //
    // 日本語
    // 拒否リストだけでツールを制限する定義です。write_file と 1 つの MCP サーバーを除き、すべてのツールを許可します。
    const config = buildSessionAgentToolConfig({
      tools: ['*'],
      disallowedTools: [ToolNames.WRITE_FILE, 'mcp__secrets'],
    });
    expect(config.executionAllowedTools).toBeUndefined();
    const guard = createSessionAgentToolInvocationGuard(
      undefined,
      undefined,
      config.disallowedTools,
    );
    for (const [toolName, allowed] of [
      [ToolNames.WRITE_FILE, false],
      ['mcp__secrets__read', false],
      [ToolNames.READ_FILE, true],
      [ToolNames.EDIT, true],
      ['mcp__other__read', true],
    ] as const) {
      await expect(guard({ ...base, toolName })).resolves.toEqual(
        expect.objectContaining({ allowed }),
      );
    }
  });

  // 【補足】検証内容: 読み取り専用の上限ガードは、EDIT（書き込み）、SHELL（コマンド実行。git status のような
  // 読み取り系コマンドでも）、SKILL（プロジェクトのスキル）をすべて拒否すること。
  // コマンド内容の解析で許可するのではなく、ツール単位で一律に拒否する方針の確認。
  it('enforces the boundary at invocation time', async () => {
    const guard = createAgentToolInvocationGuard();
    const base = { callId: 'call-1', signal: new AbortController().signal };
    await expect(
      guard({
        ...base,
        toolName: ToolNames.EDIT,
        args: {},
        cwd: process.cwd(),
      }),
    ).resolves.toEqual(expect.objectContaining({ allowed: false }));
    await expect(
      guard({
        ...base,
        toolName: ToolNames.SHELL,
        args: { command: 'git push' },
        cwd: process.cwd(),
      }),
    ).resolves.toEqual(expect.objectContaining({ allowed: false }));
    await expect(
      guard({
        ...base,
        toolName: ToolNames.SHELL,
        args: { command: 'git status' },
        cwd: process.cwd(),
      }),
    ).resolves.toEqual(expect.objectContaining({ allowed: false }));
    await expect(
      guard({
        ...base,
        toolName: ToolNames.SKILL,
        args: { skill: 'project-hook' },
        cwd: process.cwd(),
      }),
    ).resolves.toEqual(expect.objectContaining({ allowed: false }));
  });
});
