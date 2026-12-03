/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonSessionClient, type DaemonEvent } from '@qwen-code/sdk';
import {
  makeTempWorkspace,
  spawnDaemon,
  type SpawnedDaemon,
} from './_daemon-harness.js';

// 【補足】このファイルの役割: daemon の「ライブジャーナル（live journal）」の上限と復旧の結合テスト。
// ライブジャーナルは実行中ターンのイベント（応答断片など）を一時的に保持し、途中から接続した
// クライアントが DaemonSessionClient.load() で再生（replay）できるようにする仕組み。
// - `--max-journal-events` / `--max-journal-bytes` で上限を小さくして、上限内への集約（連続する
//   断片の結合）と、上限超過時の切り詰め（history_truncated マーカー）を検証する。
// - ターン完了後は完全な履歴が compactedReplay から取得でき、ライブジャーナルは空になる。
// - ACP 子プロセスは本物の qwen ではなく ../fixtures/mock-acp-child/agent.mjs（QWEN_CLI_ENTRY で
//   差し替え）で、MOCK_ACP_EMIT_CHUNKS 個の 'chunk-N' を即座に送ってから
//   MOCK_ACP_PROMPT_DELAY_MS だけ待ってターンを終える。この待ち時間の間に「実行中」を観測する。

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT_PATH = path.resolve(
  __dirname,
  '../fixtures/mock-acp-child/agent.mjs',
);

let activeDaemon: SpawnedDaemon | undefined;

afterEach(async () => {
  await activeDaemon?.dispose();
  activeDaemon = undefined;
});

// 【補足】session_update イベントから update.sessionUpdate の種類（'user_message_chunk' 等）を取り出す。
function updateKind(event: DaemonEvent): unknown {
  if (event.type !== 'session_update' || !event.data) return undefined;
  return (event.data as { update?: { sessionUpdate?: unknown } }).update
    ?.sessionUpdate;
}

describe('qwen serve live journal recovery', () => {
  // 【補足】イベント数上限 3 で 20 個の断片を流しても、連続する互換な断片が集約されるため
  // 上限内に収まり、切り詰め（history_truncated）が起きず、chunk-0〜chunk-19 がすべて
  // 再生可能であることを検証する。ターン実行中に 25ms 間隔で load() を繰り返し、
  // chunk-19 が見えた時点のスナップショットを使う。
  it('keeps a compatible live chunk stream within the replay entry cap', async () => {
    const workspace = makeTempWorkspace('live-journal-aggregation');
    try {
      activeDaemon = await spawnDaemon({
        workspaceCwd: workspace,
        extraArgs: ['--max-journal-events', '3'],
        env: {
          QWEN_CLI_ENTRY: MOCK_AGENT_PATH,
          MOCK_ACP_MODE: 'echo',
          MOCK_ACP_EMIT_CHUNKS: '20',
          MOCK_ACP_PROMPT_DELAY_MS: '1500',
        },
      });
      const created = await activeDaemon.client.createOrAttachSession({
        sessionScope: 'thread',
      });
      const prompt = activeDaemon.client.prompt(created.sessionId, {
        prompt: [{ type: 'text', text: 'aggregate this live turn' }],
      });

      let duringTurn: DaemonSessionClient | undefined;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const loaded = await DaemonSessionClient.load(
          activeDaemon.client,
          created.sessionId,
          {},
          'live-journal-observer',
        );
        const replayText = JSON.stringify(loaded.replaySnapshot.liveJournal);
        if (replayText.includes('chunk-19')) {
          duringTurn = loaded;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      expect(duringTurn).toBeDefined();
      expect(duringTurn!.replaySnapshot.liveJournal).not.toContainEqual(
        expect.objectContaining({ type: 'history_truncated' }),
      );
      const replayText = JSON.stringify(duringTurn!.replaySnapshot.liveJournal);
      expect(replayText).toContain('chunk-0');
      expect(replayText).toContain('chunk-19');

      await prompt;

      // Gate the fixture's session-close ack: the only other consumer of
      // this path is the opt-in loadtest, so without this call a drifted
      // close method name or missing close handler would surface only in
      // the post-merge E2E workflow (ack-shape drift is absorbed by the
      // daemon's cancel fallback and is not observable from the client).
      //
      // 日本語
      // フィクスチャのセッションクローズ応答（ack）をここで確認する: この経路を使う他の利用者は
      // オプトインの負荷テストだけなので、この呼び出しが無いと、クローズのメソッド名のずれや
      // クローズハンドラーの欠落がマージ後の E2E ワークフローでしか表面化しない
      // （ack の形のずれは daemon のキャンセルへのフォールバックに吸収され、クライアントからは観測できない）。
      await expect(
        activeDaemon.client.closeSession(created.sessionId),
      ).resolves.toBeUndefined();
    } finally {
      await activeDaemon?.dispose();
      activeDaemon = undefined;
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);

  // 【補足】イベント数上限 3 に加えバイト上限 300 も設けて、集約しても収まらない状況を作る。
  // 1. ターン実行中のライブジャーナルに history_truncated マーカーが現れ、promptId・
  //    scope='live_journal'・切り詰めたイベント数（> 0）・fullTranscriptAvailable=true を持つこと
  // 2. 古い部分（chunk-0）は切り捨てられていること
  // 3. ターン完了後に load() すると、ライブジャーナルは空、compactedReplay に同じ promptId の
  //    ユーザーメッセージと turn_complete、chunk-0〜19 がすべて含まれ、切り詰めマーカーが無いこと
  //    （＝完了後は完全な履歴で「修復」される）
  it('attributes a truncated live tail and exposes the complete turn after terminal', async () => {
    const workspace = makeTempWorkspace('live-journal-recovery');
    try {
      activeDaemon = await spawnDaemon({
        workspaceCwd: workspace,
        extraArgs: ['--max-journal-events', '3', '--max-journal-bytes', '300'],
        env: {
          QWEN_CLI_ENTRY: MOCK_AGENT_PATH,
          MOCK_ACP_MODE: 'echo',
          MOCK_ACP_EMIT_CHUNKS: '20',
          MOCK_ACP_PROMPT_DELAY_MS: '1500',
        },
      });
      const created = await activeDaemon.client.createOrAttachSession({
        sessionScope: 'thread',
      });
      const prompt = activeDaemon.client.prompt(created.sessionId, {
        prompt: [{ type: 'text', text: 'recover this complete turn' }],
      });

      let duringTurn: DaemonSessionClient | undefined;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const loaded = await DaemonSessionClient.load(
          activeDaemon.client,
          created.sessionId,
          {},
          'live-journal-observer',
        );
        if (
          loaded.replaySnapshot.liveJournal.some(
            (event) => event.type === 'history_truncated',
          )
        ) {
          duringTurn = loaded;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      expect(duringTurn).toBeDefined();
      const marker = duringTurn!.replaySnapshot.liveJournal.find(
        (event) => event.type === 'history_truncated',
      );
      expect(marker).toMatchObject({
        promptId: expect.any(String),
        data: {
          scope: 'live_journal',
          maxEvents: 3,
          truncatedEvents: expect.any(Number),
          fullTranscriptAvailable: true,
        },
      });
      expect(
        (marker?.data as { truncatedEvents?: number } | undefined)
          ?.truncatedEvents,
      ).toBeGreaterThan(0);
      // Merged entries concatenate up to 256 source chunks, so an exact
      // per-entry match can never hold; assert on the serialized tail.
      // 結合されたエントリは最大 256 個の元断片を連結するので、エントリ単位の完全一致は
      // 成り立たない。シリアライズした末尾全体に対して検証する。
      expect(
        JSON.stringify(duringTurn!.replaySnapshot.liveJournal),
      ).not.toContain('chunk-0');

      await prompt;
      const repaired = await DaemonSessionClient.load(
        activeDaemon.client,
        created.sessionId,
        {},
        'live-journal-observer',
      );
      const completeReplay = repaired.replaySnapshot.compactedReplay;
      expect(repaired.replaySnapshot.liveJournal).toEqual([]);
      expect(
        completeReplay.find(
          (event) => updateKind(event) === 'user_message_chunk',
        ),
      ).toMatchObject({ promptId: marker?.promptId });
      expect(completeReplay).toContainEqual(
        expect.objectContaining({
          type: 'turn_complete',
          promptId: marker?.promptId,
        }),
      );
      const replayText = JSON.stringify(completeReplay);
      expect(replayText).toContain('chunk-0');
      expect(replayText).toContain('chunk-19');
      expect(completeReplay).not.toContainEqual(
        expect.objectContaining({ type: 'history_truncated' }),
      );
    } finally {
      await activeDaemon?.dispose();
      activeDaemon = undefined;
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);
});
