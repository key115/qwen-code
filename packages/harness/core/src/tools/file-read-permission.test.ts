/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: file-read-permission.ts の canReadFileWithoutPrompt() のテスト。
// この関数は「ユーザーに確認ダイアログを出さずに Read ツールでそのファイルを読めるか」を
// 権限マネージャーに問い合わせる（scene: 'probe'、canPrompt: false）。
// 主な呼び出し元は shell-file-state.ts（シェル実行後のファイル状態を記録する処理）。
// 重要な性質: 問い合わせだけで、ask ハンドラ（確認ダイアログ）は決して呼ばない。
// 判定が曖昧・失敗なら false（安全側＝fail closed）に倒す。
import { describe, expect, it, vi } from 'vitest';
import type { PermissionMode } from '../permissions/manager/decision/index.js';
import { createPermissionManager } from '../test-utils/config.js';
import type { Config } from '../config/config.js';
import type { ToolUseContext } from './tool-types.js';
import { constrainAgentPermissions } from '../permissions/agent-tool-constraints.js';
import { canReadFileWithoutPrompt } from './file-read-permission.js';

// 【補足】テスト用の権限マネージャー・Config・エージェント・ToolUseContext を組み立てるヘルパー。
// - ask: 確認ダイアログの代わりのモック。テストでは「一度も呼ばれない」ことを検証するために使う。
// - checkerDeps: skill / MCP 関連の権限チェッカーが参照する依存を最小限のスタブで埋めている。
// - cwd '/workspace' がワークスペースで、その配下は既定で読み取り可、外（/outside 等）は既定で不可。
// - agent はサブエージェント相当の文脈（独自の permission と toolRegistry を持つ）。
// `as unknown as ToolUseContext` は、必要なフィールドだけ持つ部分オブジェクトを型に合わせるための二段キャスト。
function setup(mode: PermissionMode = 'default') {
  const ask = vi.fn(async () => ({ kind: 'approved' as const }));
  const permission: ReturnType<typeof createPermissionManager> = createPermissionManager({
    checkerDeps: {
      skill: {
        isAllowedForMainSession: () => true,
        isDisabled: () => false,
        hasOnlySafeProperties: () => false,
      },
      mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
    },
    cwd: '/workspace',
    permissionMode: mode,
    rules: { allow: {}, deny: {}, ask: {} },
    additionalDirectories: [],
    askHandler: ask,
  });
  const config = { permission, getTargetDir: () => '/workspace' } as Config;
  const agent = {
    permission,
    toolRegistry: { getTool: () => ({ name: 'Read' }) },
  };
  const context = {
    agentLoopContext: agent,
    signal: new AbortController().signal,
  } as unknown as ToolUseContext;
  return { permission, config, agent, context, ask };
}

describe('non-interactive Read permission probe', () => {
  // 【補足】共有 Config 上は Read が許可されていても、エージェント側で Read を禁止（constrainAgentPermissions で
  // disallowedTools に Read を指定）していれば、context 経由の問い合わせは false になることを確認する。
  // つまり、親の設定ではなく「今動いているエージェント」の制限が優先される。
  it('keeps agent disallowedTools even when the shared config allows Read', async () => {
    const { permission, config, agent, context, ask } = setup();
    expect(await canReadFileWithoutPrompt(config, '/workspace/file')).toBe(
      true,
    );
    agent.permission = constrainAgentPermissions(permission, ['Read']);
    expect(
      await canReadFileWithoutPrompt(config, '/workspace/file', context),
    ).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });

  // 【補足】エージェントの permissionContext で Read が ask（要確認）に設定されている場合、
  // 確認ダイアログは出せないので false を返し、ask ハンドラも呼ばないことを確認する。
  it('applies per-agent rule overrides and does not call their ask handler', async () => {
    const { config, context, ask } = setup();
    const overridden = {
      ...context,
      agentLoopContext: {
        ...context.agentLoopContext,
        permissionContext: () => ({
          rules: { allow: {}, deny: {}, ask: { session: ['Read'] } },
          canPrompt: false,
        }),
      },
    } as unknown as ToolUseContext;
    expect(
      await canReadFileWithoutPrompt(config, '/workspace/file', overridden),
    ).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });

  // 【補足】スキル（skill）が一時的に付与する読み取り許可（skillPermissionOverlay）を使えば
  // ワークスペース外も読めること、かつその許可がグローバルなルールに書き込まれない（副作用がない）ことを確認する。
  it('uses skill read grants without mutating global rules', async () => {
    const { config, permission, context } = setup();
    const withSkill = {
      ...context,
      skillPermissionOverlay: { allowedToolPatterns: ['Read(//outside/**)'] },
    };
    expect(
      await canReadFileWithoutPrompt(config, '/outside/file', withSkill),
    ).toBe(true);
    expect(permission.getRules().allow).toEqual({});
  });

  // 【補足】エージェント由来の許可（/agent/**）とスキル由来の許可（/skill/**）が両方有効になる一方、
  // エージェントの deny / ask ルール（/skill/blocked）はスキルの許可より優先されることを確認する。
  // [behavior] は計算プロパティ名で、'deny' または 'ask' のキーを動的に作っている。
  it.each(['deny', 'ask'] as const)(
    'merges agent and skill grants while retaining agent %s rules',
    async (behavior) => {
      const { config, permission, context, ask } = setup();
      const combined = {
        ...context,
        agentLoopContext: {
          ...context.agentLoopContext,
          permissionContext: () => ({
            additionalRules: {
              allow: { session: ['Read(//agent/**)'] },
              deny: {},
              ask: {},
              [behavior]: { session: ['Read(//skill/blocked)'] },
            },
          }),
        },
        skillPermissionOverlay: { allowedToolPatterns: ['Read(//skill/**)'] },
      } as unknown as ToolUseContext;

      expect(
        await canReadFileWithoutPrompt(config, '/agent/file', combined),
      ).toBe(true);
      expect(
        await canReadFileWithoutPrompt(config, '/skill/file', combined),
      ).toBe(true);
      expect(
        await canReadFileWithoutPrompt(config, '/skill/blocked', combined),
      ).toBe(false);
      expect(permission.getRules()).toEqual({ allow: {}, deny: {}, ask: {} });
      expect(ask).not.toHaveBeenCalled();
    },
  );

  // 【補足】yolo モード（すべて自動承認）でも、明示的な deny / ask ルールは尊重され、確認なしでは読めないことを確認する。
  it.each(['deny', 'ask'] as const)(
    'preserves explicit %s in yolo mode',
    async (behavior) => {
      const { permission, config, ask } = setup('yolo');
      permission.setRules({
        allow: {},
        deny: {},
        ask: {},
        [behavior]: { session: ['Read'] },
      });
      expect(await canReadFileWithoutPrompt(config, '/workspace/file')).toBe(
        false,
      );
      expect(ask).not.toHaveBeenCalled();
    },
  );

  // 【補足】許可ルールのないワークスペース外のパスは、yolo モードでのみ読める（通常モードでは false）。
  // どちらの場合もダイアログは出さない。
  it('allows an otherwise ungranted path only in yolo mode without prompting', async () => {
    const { config, ask } = setup('yolo');
    expect(await canReadFileWithoutPrompt(config, '/outside/file')).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    const normal = setup();
    expect(await canReadFileWithoutPrompt(normal.config, '/outside/file')).toBe(
      false,
    );
    expect(normal.ask).not.toHaveBeenCalled();
  });

  // 【補足】エージェントに permission が無い、または toolRegistry に Read ツールが無い場合は、
  // 判断材料がないので安全側に倒して false を返す（fail closed）。
  it('fails closed when the active context has no permission or Read tool', async () => {
    const { config, context } = setup();
    for (const agent of [
      { ...context.agentLoopContext, permission: undefined },
      {
        ...context.agentLoopContext,
        toolRegistry: { getTool: () => undefined },
      },
    ]) {
      expect(
        await canReadFileWithoutPrompt(config, '/workspace/file', {
          ...context,
          agentLoopContext: agent,
        } as unknown as ToolUseContext),
      ).toBe(false);
    }
  });
});
