/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import type * as acp from '@agentclientprotocol/sdk';
import { getVersion, type Config } from '@qwen-code/core';
import type { CliArgs } from '../config/config.js';
import type { ThreadManager } from '../thread-manager/threadManager.js';
import { AcpServer } from './acpServer.js';
import { buildAvailableModes } from './acpSupport.js';
import type { AcpSessionState } from './acpSessionHost.js';

// 【補足】このファイルの役割: acpServer.ts の AcpServer における「権限モード（permission mode）の切り替え」と
// initialize 応答のバージョン情報を検証するテスト。
// 権限モードは、ツール実行時に利用者の確認を求めるか（default）、すべて自動承認するか（yolo）などの設定。
// ACP クライアント（IDE）に案内するモード名は内部名 'yolo' だが、ThreadManager.setPermissionMode() は
// SDK の通信形式の名前 'bypassPermissions' を受け付ける。AcpServer.setSessionMode() がこの境界で名前を変換する。
// どちらの名前で要求されても同じモードとして扱われ、名前の食い違いで「案内したモードが選べない」事態を防ぐのが目的。

// 【補足】認証後の起動処理は本テストに無関係なので無効化する。
vi.mock('../core/startupLifecycle.js', () => ({
  runAfterAuthAttemptStartup: vi.fn(),
}));

// 【補足】テスト用の AcpSessionState（ACP セッション 1 件分の状態）を作る。必要最小限の初期値を並べ、
// overrides で一部だけ上書きできる。`Partial<T>` は T の全プロパティを省略可能にしたユーティリティ型。
// 最後の `...overrides` が後勝ちで既定値を上書きする（スプレッド構文）。
function makeState(overrides: Partial<AcpSessionState> = {}): AcpSessionState {
  return {
    sessionId: 'session-1',
    cwd: '/workspace',
    clientCapabilities: undefined,
    mcpServers: [],
    additionalDirectories: [],
    abortController: new AbortController(),
    modelAdapter: { buildReasoningEffortOption: () => null },
    host: {},
    callContext: { signal: new AbortController().signal, host: {} },
    updateChain: Promise.resolve(),
    eventChain: Promise.resolve(),
    pendingCommands: new Map(),
    activeCommandUuid: undefined,
    toolPublisher: undefined,
    toolCallNames: new Map(),
    permissionToolCallIds: new Set(),
    modes: { availableModes: buildAvailableModes(), currentModeId: 'default' },
    models: { availableModels: [], currentModelId: 'auto' },
    configOptions: [],
    disposed: false,
    active: false,
    ...overrides,
  } as unknown as AcpSessionState;
}

// 【補足】フェイクの ThreadManager と ACP 接続で AcpServer を作り、渡されたセッション状態を
// private な sessions マップに直接登録する。setPermissionMode と connection.sessionUpdate（クライアントへの
// 通知）は vi.fn なので、呼ばれた引数を検証できる。
function fixture(state: AcpSessionState) {
  const setPermissionMode = vi.fn(async () => {});
  const config = { getPermissionMode: () => 'default' } as unknown as Config;
  const manager = {
    provideHost: vi.fn(),
    subscribe: vi.fn(),
    requireSession: () => ({ requireConfig: () => config }),
    setPermissionMode,
  } as unknown as ThreadManager;
  const connection = {
    sessionUpdate: vi.fn(async () => ({})),
  } as unknown as acp.AgentSideConnection;
  const server = new AcpServer({
    argv: {} as CliArgs,
    manager,
    managerReady: Promise.resolve(),
    connection,
  });
  (
    server as unknown as { sessions: Map<string, AcpSessionState> }
  ).sessions.set(state.sessionId, state);
  return { server, setPermissionMode, connection };
}

describe('ACP session mode switching', () => {
  // 【補足】'yolo'（内部名）でも 'bypassPermissions'（SDK 名）でも、ThreadManager には 'bypassPermissions' が渡り、
  // セッションの現在モードは内部名 'yolo' に正規化され、クライアントへ current_mode_update 通知が送られること。
  it.each(['yolo', 'bypassPermissions'])(
    'translates the advertised mode %s to the SDK wire value',
    async (modeId) => {
      const state = makeState();
      const { server, setPermissionMode, connection } = fixture(state);

      await server.setSessionMode({ sessionId: state.sessionId, modeId });

      expect(setPermissionMode).toHaveBeenCalledExactlyOnceWith(
        state.callContext,
        state.sessionId,
        { mode: 'bypassPermissions' },
      );
      expect(state.modes.currentModeId).toBe('yolo');
      expect(connection.sessionUpdate).toHaveBeenCalledWith({
        sessionId: state.sessionId,
        update: { sessionUpdate: 'current_mode_update', currentModeId: 'yolo' },
      });
    },
  );

  // 【補足】モードはセッション設定項目（config option、category: 'mode' の select）経由でも変更できる。
  // その経路（setSessionConfigOption）でも同じ変換が行われることを確認する。
  it('translates yolo when switching through the mode config option', async () => {
    const state = makeState({
      configOptions: [
        {
          type: 'select',
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          currentValue: 'default',
          options: [
            {
              value: 'yolo',
              name: 'Bypass Permissions',
              description: 'Auto-approves all tools',
            },
          ],
        },
      ],
    });
    const { server, setPermissionMode } = fixture(state);

    await server.setSessionConfigOption({
      sessionId: state.sessionId,
      configId: 'mode',
      value: 'yolo',
    });

    expect(setPermissionMode).toHaveBeenCalledExactlyOnceWith(
      state.callContext,
      state.sessionId,
      { mode: 'bypassPermissions' },
    );
    expect(state.modes.currentModeId).toBe('yolo');
  });

  // 【補足】既に yolo のセッションに 'bypassPermissions' を要求した場合、正規化後は同じモードなので
  // 何もせず即座に返る（setPermissionMode を呼ばない）こと。名前の違いだけで無駄な再設定・通知をしないための確認。
  it('keeps the no-op fast path when the session already uses yolo', async () => {
    const state = makeState({
      modes: { availableModes: buildAvailableModes(), currentModeId: 'yolo' },
    });
    const { server, setPermissionMode } = fixture(state);

    await server.setSessionMode({
      sessionId: state.sessionId,
      modeId: 'bypassPermissions',
    });

    expect(setPermissionMode).not.toHaveBeenCalled();
    expect(state.modes.currentModeId).toBe('yolo');
  });
});

// 【補足】ACP の initialize 応答では、エージェントのバージョンを agentInfo.version（core の getVersion()）で返し、
// stream-json 形式（別の出力モード）で使う独自フィールド qodercli_version は混ぜないこと。
// 【推測】プロトコルごとの応答形式が混ざって、ACP クライアントが想定外のフィールドを受け取るのを防ぐため。
it('preserves the ACP initialization version without a stream-json version field', async () => {
  const { server } = fixture(makeState());
  const response = await server.initialize({ protocolVersion: 1 });
  expect(response.agentInfo?.version).toBe(await getVersion());
  expect(response).not.toHaveProperty('qodercli_version');
  expect(response.agentInfo).not.toHaveProperty('qodercli_version');
});
