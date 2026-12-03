/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./a2a-sessions.ts の createA2ASessionPort()（core の A2A サーバーが使う
// A2ASessionPort の CLI デーモン側実装）の単体テスト。
// ブリッジ（AcpSessionBridge）とオーケストレーター（SessionAgentOrchestrator）は vi.fn() の偽物で置き換え、
// 次の点を検証する: セッション生成時の引数、破棄時のトランスクリプト削除条件、オーケストレーター不在時や
// ブリッジ差し替え後の 'unavailable'、オーケストレーターのエラー（HTTP ステータス）→ A2ASessionError の種別変換、
// 実行中ランと記録済み返信の読み取り、トランスクリプトが読めない場合の reject。
// 結合テスト版は ./a2a-sessions.integration.test.ts。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { A2ASessionError } from '@qwen-code/qwen-code-core/agents/workspace-agents/a2a-server.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  createA2ASessionPort,
  type A2AOrchestrator,
  type A2ASessionBridge,
  type A2ATranscriptRecord,
} from './a2a-sessions.js';
import { SessionAgentError } from './orchestrator.js';

// 【補足】テスト全体で使う固定のセッション ID（UUID 形式）。
const SESSION = '11111111-2222-4333-8444-555555555555';

// 【補足】テスト対象のポートと偽物の依存を組み立てるヘルパー。
// - orchestrator: null を渡すと「オーケストレーター無し」（undefined）になる。部分オブジェクトを渡すと、
//   既定の偽メソッド（mention / snapshot / cancel）をスプレッド構文 `...` で上書きする。
// - records: loadRecords（テスト用差し込み口）が返すトランスクリプトのレコード。
// - transcriptsIn: 指定すると loadRecords を使わず、実ディスク上の runtimeBaseDir から読む。
// `as unknown as T` は、偽物オブジェクトを本物の型として渡すための二段キャスト。
// 既定ではオーケストレーターの bridge に同じ偽ブリッジを入れており、ポート側の
// 「同じブリッジ上で動いているか」（Object.is）のチェックに合格する。
function setup(
  options: {
    orchestrator?: Partial<A2AOrchestrator> | null;
    records?: A2ATranscriptRecord[];
    /** Read transcripts this service writes, instead of the test seam. （テスト用差し込み口の代わりに、このサービスが書くトランスクリプトを実際に読む。） */
    transcriptsIn?: string;
  } = {},
) {
  const bridge = {
    spawnOrAttach: vi.fn(async () => ({
      sessionId: SESSION,
      workspaceCwd: '/ws',
      attached: false,
    })),
    updateSessionMetadata: vi.fn(() => ({})),
    killSession: vi.fn(async () => true),
  };
  const orchestrator =
    options.orchestrator === null
      ? undefined
      : ({
          bridge,
          mention: vi.fn(async () => ({
            recordId: 'rec_1',
            runs: [{ runId: 'sr_1', agentId: 'ag_lead', status: 'queued' }],
          })),
          snapshot: vi.fn(async () => []),
          cancel: vi.fn(async () => true),
          ...options.orchestrator,
        } as unknown as A2AOrchestrator);
  const port = createA2ASessionPort({
    workspaceCwd: '/ws',
    bridge: bridge as unknown as A2ASessionBridge,
    orchestrator,
    ...(options.transcriptsIn !== undefined
      ? { runtimeBaseDir: options.transcriptsIn }
      : { loadRecords: async () => options.records }),
  });
  return { bridge, orchestrator, port };
}

describe('A2A session port', () => {
  // 【補足】createSession が spawnOrAttach をスレッドスコープ・sourceType 'default'・
  // sourceId 'a2a:<callerId>' で呼び、表示名（displayName）を設定し、生成された ID を返すことを確認する。
  it('creates a listed chat session attributed to the caller', async () => {
    const { bridge, port } = setup();

    await expect(
      port.createSession({
        callerId: 'share_1',
        agentId: 'ag_lead',
        title: 'A2A · share_1',
      }),
    ).resolves.toBe(SESSION);
    expect(bridge.spawnOrAttach).toHaveBeenCalledWith({
      workspaceCwd: '/ws',
      sessionScope: 'thread',
      // `default`, so WebShell lists it and the owner can answer approvals.
      // `default` なので WebShell に一覧表示され、所有者が承認に答えられる。
      sourceType: 'default',
      sourceId: 'a2a:share_1',
    });
    expect(bridge.updateSessionMetadata).toHaveBeenCalledWith(SESSION, {
      displayName: 'A2A · share_1',
      titleSource: 'auto',
    });
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // discardSession は requireZeroAttaches: true で killSession を呼び、実際に終了できたとき（true）だけ
  // SessionService.removeSession でトランスクリプトを削除することを確認する。誰かがアタッチ中で
  // 終了できなかったセッションの記録を消してしまわないための検証。
  // removeSession はプロトタイプに spyOn して差し替え、finally で必ず元に戻す。
  it.each([true, false])(
    'removes the transcript only when the session was killed (killed: %s)',
    async (killed) => {
      const { bridge, port } = setup();
      bridge.killSession.mockResolvedValue(killed);
      const removeSession = vi
        .spyOn(SessionService.prototype, 'removeSession')
        .mockResolvedValue(true);
      try {
        await port.discardSession(SESSION);
        expect(bridge.killSession).toHaveBeenCalledWith(SESSION, {
          requireZeroAttaches: true,
        });
        if (killed) {
          expect(removeSession).toHaveBeenCalledWith(SESSION);
        } else {
          expect(removeSession).not.toHaveBeenCalled();
        }
      } finally {
        removeSession.mockRestore();
      }
    },
  );

  // 【補足】オーケストレーターが無い（コラボレーション機能の起動中・無効時）場合、createSession が
  // kind: 'unavailable' で拒否し、セッションを生成しないことを確認する。後半では、オーケストレーターの
  // bridge が現在のブリッジと別物（置き換え前の古いもの）の場合も、mention / cancel が拒否され、
  // liveRun は例外ではなく undefined を返すことを確認する。
  it('is unavailable without the workspace orchestrator', async () => {
    const missing = setup({ orchestrator: null });
    await expect(
      missing.port.createSession({
        callerId: 'share_1',
        agentId: 'ag_lead',
        title: 't',
      }),
    ).rejects.toMatchObject({ kind: 'unavailable' });
    expect(missing.bridge.spawnOrAttach).not.toHaveBeenCalled();

    // One left over from a replaced bridge is not this runtime's.
    // 置き換えられたブリッジから残ったオーケストレーターは、このランタイムのものではない。
    const stale = setup({ orchestrator: { bridge: {} as never } });
    await expect(
      stale.port.mention(SESSION, { text: '@lead hi', clientMessageId: 'a' }),
    ).rejects.toBeInstanceOf(A2ASessionError);
    await expect(stale.port.cancel(SESSION, 'sr_1')).rejects.toMatchObject({
      kind: 'unavailable',
    });
    await expect(stale.port.liveRun(SESSION, 'sr_1')).resolves.toBeUndefined();
  });

  // 【補足】オーケストレーターの SessionAgentError の変換規則を確認する:
  // 4xx（400）→ kind 'refused'、503 → kind 'unavailable'（再試行可能）、
  // それ以外（502）→ 元の SessionAgentError のまま（内部エラーとして呼び出し元には詳細を伝えない）。
  it('maps orchestrator refusals', async () => {
    const refused = setup({
      orchestrator: {
        mention: vi.fn(async () => {
          throw new SessionAgentError(400, 'no_agents_mentioned', 'none');
        }),
      },
    });
    await expect(
      refused.port.mention(SESSION, { text: 'x', clientMessageId: 'a' }),
    ).rejects.toMatchObject({ kind: 'refused' });

    const stopping = setup({
      orchestrator: {
        mention: vi.fn(async () => {
          throw new SessionAgentError(503, 'orchestrator_stopped', 'stop');
        }),
      },
    });
    await expect(
      stopping.port.mention(SESSION, { text: 'x', clientMessageId: 'a' }),
    ).rejects.toMatchObject({ kind: 'unavailable' });

    const broken = setup({
      orchestrator: {
        mention: vi.fn(async () => {
          throw new SessionAgentError(502, 'record_write_failed', 'io');
        }),
      },
    });
    await expect(
      broken.port.mention(SESSION, { text: 'x', clientMessageId: 'a' }),
    ).rejects.toBeInstanceOf(SessionAgentError);
  });

  // 【補足】liveRun はオーケストレーターのスナップショットから該当ランの状態を返し、
  // スナップショットに無いラン（sr_2）では undefined になること。recordedReply はトランスクリプトの
  // agent_message レコードから runId が一致する返信を探し、timestamp をエポックミリ秒の `at` に変換して
  // 返すこと、返信が無いラン（sr_1）では undefined になることを確認する。
  // `as const` はリテラル型（'run' など）として推論させ、ユニオン型のフィールドに代入できるようにするため。
  it('reads live runs from the snapshot and replies from the transcript', async () => {
    const { port } = setup({
      orchestrator: {
        snapshot: vi.fn(async () => [
          {
            type: 'run' as const,
            sessionId: SESSION,
            runId: 'sr_1',
            author: { agentId: 'ag_lead', name: 'lead' },
            status: 'awaiting_approval' as const,
            activityAt: 5,
          },
        ]),
      },
      records: [
        {
          subtype: 'agent_message',
          timestamp: '2026-10-06T00:00:00.000Z',
          systemPayload: {
            displayText: 'Done.',
            author: { agentId: 'ag_lead', name: 'lead' },
            runId: 'sr_2',
            status: 'completed',
          },
        },
      ],
    });

    await expect(port.liveRun(SESSION, 'sr_1')).resolves.toEqual({
      status: 'awaiting_approval',
      activityAt: 5,
    });
    await expect(port.liveRun(SESSION, 'sr_2')).resolves.toBeUndefined();
    await expect(port.recordedReply(SESSION, 'sr_2')).resolves.toEqual({
      at: Date.parse('2026-10-06T00:00:00.000Z'),
      payload: expect.objectContaining({ displayText: 'Done.' }),
    });
    await expect(port.recordedReply(SESSION, 'sr_1')).resolves.toBeUndefined();
  });

  // 【補足】実ディスクのトランスクリプトを使い、「ファイルが無い」と「あるが読めない」を区別することを検証する。
  // 1. トランスクリプトが無ければ recordedReply は undefined（まだ返信が無い）。
  // 2. 互いを指すシンボリックリンクのループ（ELOOP）でトランスクリプトを解決不能にすると、
  //    undefined ではなく 'could not be read' で reject する。
  // Windows ではシンボリックリンク作成に権限が必要なため skipIf でスキップしている。
  it.skipIf(process.platform === 'win32')(
    'rejects a reply lookup when the transcript cannot be read',
    async () => {
      const runtimeBaseDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'a2a-port-'),
      );
      try {
        const transcript = new SessionService('/ws', {
          runtimeBaseDir,
        }).getSessionTranscriptPath(SESSION);
        const { port } = setup({ transcriptsIn: runtimeBaseDir });

        // No transcript at all: nothing recorded a reply for the run.
        // トランスクリプトがまったく無い: そのランの返信を記録したものは何もない。
        await expect(
          port.recordedReply(SESSION, 'sr_1'),
        ).resolves.toBeUndefined();

        // A transcript that is there but cannot be resolved is not "no reply":
        // the caller settles a finished run on that answer, so the lookup has
        // to reject instead of failing a completed task for good.
        //
        // 日本語
        // 存在するが解決できないトランスクリプトは「返信無し」ではない: 呼び出し元はその答えに基づいて
        // 終了したランを確定させるので、完了済みのタスクを永久に失敗扱いにしないよう、
        // 検索は reject しなければならない。
        await fs.mkdir(path.dirname(transcript), { recursive: true });
        const loop = path.join(runtimeBaseDir, 'loop');
        await fs.symlink(loop, transcript);
        await fs.symlink(transcript, loop);

        await expect(port.recordedReply(SESSION, 'sr_1')).rejects.toThrow(
          /could not be read/,
        );
      } finally {
        await fs.rm(runtimeBaseDir, { recursive: true, force: true });
      }
    },
  );
});
