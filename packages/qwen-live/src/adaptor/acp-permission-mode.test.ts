/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Client } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import { LiveLogger } from '../logger.js';
import { AcpAdaptor, type AcpConnectionLike } from './acp-adaptor.js';

// 【補足】このファイルの役割: AcpAdaptor（acp-adaptor.ts）が ACP セッション作成時に
// 「承認を求める」権限モード（permission mode）を選ぶ処理のテスト。
// - Codex のように既定モードが自動承認（'agent'）のエージェントでも、音声で権限確認するために
//   'read-only'（名前 'Ask for approval'）へ切り替えることを確認する。
// - モード切替後も、実際のファイル編集の権限要求が permission_request イベントとして転送され、
//   回答が返るまでエージェント側が待たされることを確認する。
// 実プロセスは起動せず、connect オプションに偽の ACP 接続（AcpConnectionLike）を渡して検証する。

// 【補足】テスト用の「リグ（rig: 試験装置一式）」を組み立てるヘルパー。
// - availableModes: Codex が広告（advertise）するモード一覧を模したもの。'default' は含まないので、
//   AcpAdaptor は 2 番目の候補である 'read-only' + 'Ask for approval' を選ぶはず。
// - setSessionMode: vi.fn() で呼び出しを記録するモック。存在しない modeId なら JSON-RPC の
//   Invalid params（-32602）を投げ、本物のエージェントの挙動を真似る。
// - connect: AcpAdaptor が子プロセスに接続する代わりに呼ぶフック。渡された Client（エージェント→クライアント
//   方向の呼び出し口。requestPermission など）を保存しておき、テストからエージェント役として呼べるようにする。
// - warn: logger.warn をスパイして出力を抑止し、「警告が出ていないこと」を検証できるようにする。
// `let client!: Client;` の `!` は「後で必ず代入される」と TypeScript に伝える明確な代入アサーション
// （definite assignment assertion）。Java の未初期化ローカル変数エラーを回避するイメージ。

function createModeRig() {
  let client!: Client;
  let currentModeId = 'agent';
  const availableModes = [
    { id: 'read-only', name: 'Ask for approval' },
    { id: 'agent', name: 'Approve for me' },
    { id: 'agent-full-access', name: 'Full access' },
  ];
  const setSessionMode = vi.fn(async (params: Record<string, unknown>) => {
    const mode = availableModes.find((entry) => entry.id === params['modeId']);
    if (!mode) {
      throw Object.assign(new Error('Invalid params'), { code: -32602 });
    }
    currentModeId = mode.id;
    return {};
  });
  const connection: AcpConnectionLike = {
    initialize: async () => ({ agentCapabilities: {}, authMethods: [] }),
    authenticate: async () => ({}),
    newSession: async () => ({
      sessionId: 'codex-modes-session',
      modes: { currentModeId, availableModes },
    }),
    prompt: async () => ({ stopReason: 'end_turn' }),
    cancel: async () => {},
    extMethod: async () => ({}),
    setSessionMode,
  };
  const logger = new LiveLogger();
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const adaptor = new AcpAdaptor({
    name: 'codex',
    command: 'unused-test-fixture',
    defaultCwd: '/fixture',
    logger,
    connect: async (value) => {
      client = value;
      return connection;
    },
  });
  return {
    adaptor,
    client: () => client,
    currentModeId: () => currentModeId,
    setSessionMode,
    warn,
  };
}

// 【補足】ACP の権限モード互換性のテスト群。
describe('ACP permission mode compatibility', () => {
  // 【補足】セッション作成時に setSessionMode がちょうど 1 回、'read-only' で呼ばれ、警告も出ないことを確認する。
  // 自動承認モードのままだと、ユーザーに確認せずにファイル編集などが実行されてしまうため重要。
  // finally で adaptor.close() を呼び、テストごとにアダプターの資源を確実に解放する。
  it('selects the advertised Codex asking mode instead of its automated default', async () => {
    const rig = createModeRig();
    try {
      const handle = await rig.adaptor.createSession();

      expect(handle).toEqual({
        id: 'codex-modes-session',
        adaptor: 'codex',
      });
      expect(rig.setSessionMode).toHaveBeenCalledExactlyOnceWith({
        sessionId: handle.id,
        modeId: 'read-only',
      });
      expect(rig.currentModeId()).toBe('read-only');
      expect(rig.warn).not.toHaveBeenCalled();
    } finally {
      await rig.adaptor.close();
    }
  });

  // 【補足】エージェント役として client.requestPermission() を呼び、次を確認する:
  // 1. アダプターのイベントストリームに permission_request（requestId 'perm-1'）が届く。
  // 2. その時点ではまだ応答が返っていない（answered=false）= ユーザーの回答待ちで止まっている。
  // 3. respondPermission(..., 'deny') すると、reject_once の選択肢 'cancel' が選ばれた結果がエージェントに返る。
  // events(handle)[Symbol.asyncIterator]() は非同期イテレーター（Java の Iterator の非同期版）を取り出し、
  // next() で次のイベントを 1 件ずつ await できるようにしている。
  it('still forwards an actual file permission request and waits for its answer', async () => {
    const rig = createModeRig();
    try {
      const handle = await rig.adaptor.createSession();
      const events = rig.adaptor.events(handle)[Symbol.asyncIterator]();
      let answered = false;
      const response = rig
        .client()
        .requestPermission({
          sessionId: handle.id,
          toolCall: {
            toolCallId: 'edit-1',
            title: 'Edit fixture.txt',
            kind: 'edit',
          },
          options: [
            { optionId: 'accept', name: 'Yes', kind: 'allow_once' },
            { optionId: 'cancel', name: 'No', kind: 'reject_once' },
          ],
        })
        .then((value) => {
          answered = true;
          return value;
        });

      const event = await events.next();
      expect(event.value).toMatchObject({
        type: 'permission_request',
        requestId: 'perm-1',
        title: 'Edit fixture.txt',
      });
      expect(answered).toBe(false);
      await rig.adaptor.respondPermission(handle, 'perm-1', 'deny');
      expect(await response).toEqual({
        outcome: { outcome: 'selected', optionId: 'cancel' },
      });
    } finally {
      await rig.adaptor.close();
    }
  });
});
