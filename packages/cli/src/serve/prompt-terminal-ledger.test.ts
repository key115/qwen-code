/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import {
  SessionService,
  TURN_INTERRUPTION_HISTORY_TAIL_COUNT,
  type ChatRecord,
} from '@qwen-code/qwen-code-core';
import {
  appendPromptLedgerRecord,
  readPromptLedgerRecords,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import {
  createPromptLedgerSink,
  readRecentPromptTerminals,
  readTranscriptTailUuid,
  reconcileDanglingPromptTerminals,
  withPromptTerminals,
} from './prompt-terminal-ledger.js';

// 【補足】このファイルの役割: prompt-terminal-ledger.ts（プロンプト終端台帳の serve 層部分）のテスト。
// 台帳はセッションごとの追記専用 JSONL で、プロンプトの受付時に in_flight、終了時に終端（completed /
// interrupted / cancelled / error）を書く。デーモンが落ちると終端の無い「宙ぶらりん（dangling）」の
// in_flight が残るので、セッション読み込み時（server/session-restore.ts）に
// reconcileDanglingPromptTerminals() がトランスクリプト（会話記録）を根拠に終端を後付けする。
// 根拠が少しでも曖昧なら何も書かない（フェイルクローズ）— 台帳は追記専用で、誤った終端は以後の
// すべての読み込みで返され続けるため、「終端が無い（unknown）」方が「誤った終端」よりましという設計。
// テストの大半は、その帰属判定（どのプロンプトの出力か）の安全条件を 1 つずつ固定している。
// 設計: docs/design/2026-08-19-prompt-terminal-ledger-design.md
//
// 用語:
// - 受付（admission）: プロンプトがデーモンに受け付けられ in_flight が書かれた時点（at はその時刻）
// - ディスパッチマーカー（tailUuid）: 受付時点のトランスクリプト末尾レコードの uuid。これより後のレコードは
//   受付後に書かれたと位置で証明できる
// - FIFO: 同一セッションのプロンプトは受付順に 1 つずつ実行される

// 【補足】全テスト共通の一時ディレクトリ。afterAll でまとめて削除する。
const tmpRoot = mkdtempSync(path.join(tmpdir(), 'prompt-terminals-test-'));
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// 【補足】テストごとに独立したワークスペース・ランタイムディレクトリ・セッション ID を持つ環境。
// 台帳とトランスクリプトのパスは本番と同じ SessionService の規則で求める（同じディレクトリに並ぶ）。
interface Fixture {
  workspaceDir: string;
  runtimeBaseDir: string;
  sessionService: SessionService;
  sessionId: string;
  transcriptPath: string;
  ledgerPath: string;
}

function makeFixture(): Fixture {
  const workspaceDir = path.join(tmpRoot, randomUUID());
  mkdirSync(workspaceDir, { recursive: true });
  const runtimeBaseDir = path.join(tmpRoot, randomUUID());
  const sessionService = new SessionService(workspaceDir, {
    runtimeBaseDir,
  });
  const sessionId = randomUUID();
  const ledgerPath = sessionService.getPromptLedgerPath(sessionId);
  const transcriptPath = path.join(
    path.dirname(ledgerPath),
    `${sessionId}.jsonl`,
  );
  return {
    workspaceDir,
    runtimeBaseDir,
    sessionService,
    sessionId,
    transcriptPath,
    ledgerPath,
  };
}

// 【補足】トランスクリプトのレコード時刻の基準（2026-01-01）。record() は呼ぶたびに 1 秒ずつ進めるので、
// レコードは RECORD_BASE_MS の直後から順に並ぶ。台帳の at との前後関係で「受付後に書かれたか」を判定させる。
const RECORD_BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
let recordSeq = 0;
// 【補足】会話レコード（ChatRecord）を作る。uuid が 'a' で始まればモデルの応答（assistant）、
// それ以外はユーザー入力（real_user）として扱う。
function record(
  fixture: Fixture,
  uuid: string,
  parentUuid: string | null,
  text: string,
): ChatRecord {
  const isModel = uuid.startsWith('a');
  return {
    uuid,
    parentUuid,
    sessionId: fixture.sessionId,
    timestamp: new Date(RECORD_BASE_MS + recordSeq++ * 1000).toISOString(),
    type: isModel ? 'assistant' : 'user',
    provenance: isModel ? 'assistant_output' : 'real_user',
    cwd: fixture.workspaceDir,
    version: '1.0.0',
    message: {
      role: isModel ? 'model' : 'user',
      parts: [{ text }],
    },
  };
}

// 【補足】時刻を明示的に指定する版の record()。同一ミリ秒などの境界条件を作るのに使う。
function recordAt(
  fixture: Fixture,
  uuid: string,
  parentUuid: string | null,
  text: string,
  atMs: number,
): ChatRecord {
  return {
    ...record(fixture, uuid, parentUuid, text),
    timestamp: new Date(atMs).toISOString(),
  };
}

// 【補足】モデルがツール呼び出し（functionCall）を出したレコード。callId が null なら id 無しの呼び出し
// （結果と対応付けられない）を作る。結果レコードが続かなければ「ツール実行中に落ちた」形になる。
function toolCallRecord(
  fixture: Fixture,
  uuid: string,
  parentUuid: string,
  callId: string | null,
  atMs?: number,
): ChatRecord {
  const base =
    atMs === undefined
      ? record(fixture, uuid, parentUuid, '')
      : recordAt(fixture, uuid, parentUuid, '', atMs);
  return {
    ...base,
    message: {
      role: 'model',
      parts: [
        {
          functionCall: {
            name: 'run_shell_command',
            ...(callId === null ? {} : { id: callId }),
            args: {},
          },
        },
      ],
    },
  };
}

// 【補足】type: 'system' のレコード（圧縮チェックポイント・タイトル変更・スラッシュコマンド結果など）。
function systemRecord(
  fixture: Fixture,
  uuid: string,
  parentUuid: string,
  subtype: NonNullable<ChatRecord['subtype']>,
  systemPayload: ChatRecord['systemPayload'],
): ChatRecord {
  return {
    ...record(fixture, uuid, parentUuid, ''),
    type: 'system',
    subtype,
    systemPayload,
  };
}

/**
 * A system-injected background notification, shaped like
 * `createNotificationRecord` (packages/core/src/services/chatRecordingService.ts):
 * a user-role record with `subtype: 'notification'`, `provenance: 'system'`
 * and a real `message`, so it enters the api history projection as a plain
 * user entry whose text is the `<task-notification>` envelope.
 *
 * 日本語
 * システムが注入するバックグラウンド通知。`createNotificationRecord`
 * （packages/core/src/services/chatRecordingService.ts）と同じ形で、`subtype: 'notification'`・
 * `provenance: 'system'` と実際の `message` を持つ user ロールのレコード。そのため API 履歴の射影
 * （projection）には、`<task-notification>` エンベロープを本文とする普通の user エントリとして入る。
 * 【補足】サブエージェント完了などの通知が、ユーザー入力に見えるが実際はシステム由来、という紛らわしい
 * 形を作るために使う。
 */
function notificationRecord(
  fixture: Fixture,
  uuid: string,
  parentUuid: string,
  atMs?: number,
): ChatRecord {
  const base =
    atMs === undefined
      ? record(fixture, uuid, parentUuid, '')
      : recordAt(fixture, uuid, parentUuid, '', atMs);
  return {
    ...base,
    type: 'user',
    subtype: 'notification',
    provenance: 'system',
    message: {
      role: 'user',
      parts: [
        {
          text:
            '<task-notification><task-id>agent-1</task-id>' +
            '<status>completed</status>' +
            '<summary>Agent "explore" completed.</summary>' +
            '</task-notification>',
        },
      ],
    },
  };
}

// 【補足】レコードを 1 行 1 JSON（JSONL）でトランスクリプトファイルに書き出す。
function writeTranscript(
  fixture: Fixture,
  records: readonly ChatRecord[],
): void {
  mkdirSync(path.dirname(fixture.transcriptPath), { recursive: true });
  writeFileSync(
    fixture.transcriptPath,
    records.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
    'utf8',
  );
}

// 【補足】本番の追記関数 appendPromptLedgerRecord() で台帳にレコードを書く。
function writeLedger(
  fixture: Fixture,
  records: readonly PromptLedgerRecord[],
): void {
  for (const record of records) {
    appendPromptLedgerRecord(fixture.ledgerPath, record);
  }
}

// 【補足】宙ぶらりんのプロンプトに終端を後付けする照合処理のテスト群。基本の判定:
// - トランスクリプトが「きれいに」終わっている（最後がモデルの応答） → completed
//   （stopReason: reconstructed_from_transcript）
// - 応答の無いユーザー入力や、結果の無いツール呼び出しで終わっている → interrupted（code: daemon_lost）
// - 末尾の出力がそのプロンプトのものだと証明できない → 何も追記しない（フェイルクローズ）
describe('reconcileDanglingPromptTerminals', () => {
  // 【補足】質問と回答で終わるトランスクリプトなら completed を追記すること。
  it('marks a transcript-clean dangling prompt completed', async () => {
    const fixture = makeFixture();
    writeLedger(fixture, [{ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'question'),
      record(fixture, 'a1', 'u1', 'answer'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'completed',
        stopReason: 'reconstructed_from_transcript',
        at: expect.any(Number),
      },
    ]);
  });

  // 【補足】Goal（目標駆動）モードのツールターンは、ツール結果の後に goal_turn_end の system レコードで
  // 区切りが記録される。その境界があれば、ツール結果で終わる（モデルの最終応答が無い）形でも、完了したターンとして completed にすること。
  it('reconstructs a completed Goal tool turn from its recorded boundary', async () => {
    const fixture = makeFixture();
    const permit = { goalId: 'goal-1', revision: 1, turnId: 'turn-1' };
    writeLedger(fixture, [{ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'finish the goal'),
      {
        ...toolCallRecord(fixture, 'a1', 'u1', 'finish'),
        goalContext: permit,
      },
      {
        ...record(fixture, 'result', 'a1', ''),
        type: 'tool_result',
        goalContext: permit,
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'finish',
                name: 'run_shell_command',
                response: { readyForVerification: true },
              },
            },
          ],
        },
      },
      {
        ...systemRecord(fixture, 'end', 'result', 'goal_turn_end', {
          toolCallId: 'finish',
        }),
        goalContext: permit,
      },
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath).at(-1)).toEqual({
      v: 1,
      promptId: 'p1',
      terminal: 'completed',
      stopReason: 'reconstructed_from_transcript',
      at: expect.any(Number),
    });
  });

  // 【補足】回答の後に応答の無いユーザー入力（u2）が残っている（interrupted_prompt の形）→ interrupted。
  it('marks an interrupted_prompt dangling prompt interrupted', async () => {
    const fixture = makeFixture();
    writeLedger(fixture, [{ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'question'),
      record(fixture, 'a1', 'u1', 'answer'),
      record(fixture, 'u2', 'a1', 'orphaned follow-up'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'interrupted',
        code: 'daemon_lost',
        at: expect.any(Number),
      },
    ]);
  });

  // 【補足】ツール呼び出しの結果が無いまま終わっている（interrupted_turn の形）→ interrupted。
  it('marks an interrupted_turn dangling prompt interrupted', async () => {
    const fixture = makeFixture();
    writeLedger(fixture, [{ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'run something'),
      toolCallRecord(fixture, 'a1', 'u1', 'call-1'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'interrupted',
        code: 'daemon_lost',
        at: expect.any(Number),
      },
    ]);
  });

  // 【補足】トランスクリプトが無い（読めない）なら根拠が無いので何も追記しないこと。
  it('stays fail-closed when the transcript cannot be read', async () => {
    const fixture = makeFixture();
    writeLedger(fixture, [{ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }]);
    // No transcript file at all: loadSession yields undefined.
    // トランスクリプトファイル自体が無い: loadSession は undefined を返す。

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
    ]);
  });

  it('stays fail-closed when the last transcript write predates the admission', async () => {
    const fixture = makeFixture();
    // The sole dangling prompt was admitted AFTER the transcript's last
    // write: it never produced a transcript entry (still queued when the
    // daemon died), so the visible tail belongs to an earlier settled turn
    // and must not be attributed to it. `at` sits far in the future of the
    // fixture's timestamps so the ordering cannot be accidental.
    // 唯一の宙ぶらりんプロンプトは、トランスクリプトの最後の書き込みより「後に」受け付けられた: このプロンプトは
    // トランスクリプトに何も書いていない（デーモンが落ちたときまだキュー待ちだった）ので、見えている末尾は
    // それ以前に終わったターンのものであり、このプロンプトに帰属させてはならない。`at` はフィクスチャの時刻より
    // はるか未来に置き、前後関係が偶然にならないようにしている。
    const admissionAt = Date.UTC(2030, 0, 1);
    writeLedger(fixture, [
      {
        v: 1,
        promptId: 'p1',
        state: 'in_flight',
        at: admissionAt,
      },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'question'),
      record(fixture, 'a1', 'u1', 'answer'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toEqual([
      {
        v: 1,
        promptId: 'p1',
        state: 'in_flight',
        at: admissionAt,
      },
    ]);
  });

  // 【補足】すべての in_flight に終端があれば何もしないこと。
  it('appends nothing when there is no dangling prompt', async () => {
    const fixture = makeFixture();
    writeLedger(fixture, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'p1', terminal: 'completed', at: 2 },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'question'),
      record(fixture, 'a1', 'u1', 'answer'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(2);
  });

  it('appends nothing when several prompts are dangling', async () => {
    const fixture = makeFixture();
    // Queued scenario: p1 never ran, p2 was running when the daemon died.
    // Under FIFO the visible tail belongs to the oldest running prompt,
    // but with both dangling the tail's owner cannot be verified — fail
    // closed and keep both unknown instead of guessing.
    // キュー待ちのシナリオ: p1 は実行されず、p2 はデーモンが落ちたとき実行中だった。FIFO の下では見えている末尾は
    // 実行中の最も古いプロンプトのものだが、両方が宙ぶらりんだと末尾の所有者を検証できない — 推測せず
    // フェイルクローズし、両方とも unknown のままにする。
    writeLedger(fixture, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'p2', state: 'in_flight', at: 2 },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'question'),
      record(fixture, 'a1', 'u1', 'answer'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(2);
  });

  it('attributes the tail to the sole dangling prompt behind a settled one', async () => {
    const fixture = makeFixture();
    // Valid interleave on a real time axis: p2 was admitted (queued) while
    // p1 still ran, p1 settled, then p2 dispatched and produced the visible
    // tail before the daemon died. p1's terminal postdates p1's own turn
    // but predates p2's writes (transcript timestamps start at
    // RECORD_BASE_MS), so the FIFO evidence attributes the tail to p2 even
    // though a terminal record sits after its in_flight line.
    // 実際の時間軸上で正しい交互実行: p1 の実行中に p2 が受け付けられ（キュー待ち）、p1 が終わり、その後 p2 が
    // ディスパッチされてデーモンが落ちる前に見えている末尾を書いた。p1 の終端は p1 自身のターンより後だが p2 の
    // 書き込みより前（トランスクリプトの時刻は RECORD_BASE_MS から始まる）なので、p2 の in_flight 行の後に
    // 終端レコードがあっても、FIFO の証拠から末尾は p2 に帰属する。
    writeLedger(fixture, [
      {
        v: 1,
        promptId: 'p1',
        state: 'in_flight',
        at: RECORD_BASE_MS - 3000,
      },
      {
        v: 1,
        promptId: 'p2',
        state: 'in_flight',
        at: RECORD_BASE_MS - 2000,
      },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'completed',
        at: RECORD_BASE_MS - 1000,
      },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u2', null, 'p2 question'),
      record(fixture, 'a2', 'u2', 'p2 answer'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    const records = readPromptLedgerRecords(fixture.ledgerPath);
    expect(records).toHaveLength(4);
    expect(records[3]).toMatchObject({
      promptId: 'p2',
      terminal: 'completed',
      stopReason: 'reconstructed_from_transcript',
    });
  });

  it('stays fail-closed for a queued prompt that never dispatched', async () => {
    const fixture = makeFixture();
    // B was admitted (its in_flight written at admission) and queued while
    // A still ran; A settled and the daemon died before B dispatched. The
    // visible tail is A's turn — it predates A's own settled terminal, so
    // the FIFO evidence cannot attribute it to B.
    // B は受け付けられ（受付時に in_flight が書かれ）、A の実行中にキュー待ちになった。A が終わり、B がディスパッチ
    // される前にデーモンが落ちた。見えている末尾は A のターンで、A 自身の終端より前にあるので、FIFO の証拠から
    // B に帰属させることはできない。
    writeLedger(fixture, [
      {
        v: 1,
        promptId: 'A',
        state: 'in_flight',
        at: RECORD_BASE_MS - 3000,
      },
      {
        v: 1,
        promptId: 'B',
        state: 'in_flight',
        at: RECORD_BASE_MS - 2000,
      },
      // A's settle postdates its turn's writes (the real ordering).
      // A の終了は、そのターンの書き込みより後（実際の順序）。
      { v: 1, promptId: 'A', terminal: 'completed', at: Date.now() },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'A question'),
      record(fixture, 'a1', 'u1', 'A answer'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(3);
  });

  it('stays fail-closed for a stale dangling behind a later settled prompt', async () => {
    const fixture = makeFixture();
    // A restore path that skips reconciliation left p1's in_flight
    // dangling; prompt c1 later ran to completion. c1's clean tail
    // predates c1's own settled terminal, so it must not be attributed to
    // the stale p1.
    // 照合を省く復元経路のせいで p1 の in_flight が宙ぶらりんのまま残り、その後プロンプト c1 が最後まで実行された。
    // c1 のきれいな末尾は c1 自身の終端より前にあるので、古い p1 に帰属させてはならない。
    writeLedger(fixture, [
      {
        v: 1,
        promptId: 'p1',
        state: 'in_flight',
        at: RECORD_BASE_MS - 5000,
      },
      {
        v: 1,
        promptId: 'c1',
        state: 'in_flight',
        at: RECORD_BASE_MS - 4000,
      },
      { v: 1, promptId: 'c1', terminal: 'completed', at: Date.now() },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'c1 question'),
      record(fixture, 'a1', 'u1', 'c1 answer'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(3);
  });

  // 【補足】ここから 3 件はディスパッチマーカー（tailUuid）による位置の判定:
  // マーカーより後に可視レコードがあれば帰属できる / マーカーが末尾なら何も書かれていない /
  // マーカーがトランスクリプトに見つからなければ証明できない。
  it('attributes the outcome when a visible write lands beyond the dispatch marker', async () => {
    const fixture = makeFixture();
    // The admission marker points at u1: a1 was written after admission,
    // so the clean tail can be attributed to p1.
    // 受付時のマーカーは u1 を指している: a1 は受付後に書かれたので、きれいな末尾は p1 に帰属できる。
    writeLedger(fixture, [
      {
        v: 1,
        promptId: 'p1',
        state: 'in_flight',
        tailUuid: 'u1',
        at: RECORD_BASE_MS - 1000,
      },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'p1 question'),
      record(fixture, 'a1', 'u1', 'p1 answer'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    const records = readPromptLedgerRecords(fixture.ledgerPath);
    expect(records).toHaveLength(2);
    expect(records[1]).toEqual(
      expect.objectContaining({ promptId: 'p1', terminal: 'completed' }),
    );
  });

  it('stays fail-closed when nothing was written beyond the dispatch marker', async () => {
    const fixture = makeFixture();
    // The marker is the transcript's last record: the admitted turn never
    // wrote anything visible, so no outcome may be synthesized even though
    // every temporal guard passes.
    // マーカーがトランスクリプトの最後のレコード: 受け付けたターンは可視のものを何も書いていないので、時刻による
    // ガードをすべて通過していても、結果を合成してはならない。
    writeLedger(fixture, [
      {
        v: 1,
        promptId: 'p1',
        state: 'in_flight',
        tailUuid: 'a1',
        at: RECORD_BASE_MS - 1000,
      },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'p1 question'),
      record(fixture, 'a1', 'u1', 'p1 answer'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(1);
  });

  it('stays fail-closed when the dispatch marker is absent from the transcript', async () => {
    const fixture = makeFixture();
    // A marker that the projection does not contain (e.g. a restore that
    // rewrote the transcript) cannot prove any write postdates admission.
    // 射影に含まれないマーカー（例: トランスクリプトを書き換えた復元）では、どの書き込みも受付より後だと証明できない。
    writeLedger(fixture, [
      {
        v: 1,
        promptId: 'p1',
        state: 'in_flight',
        tailUuid: 'gone-uuid',
        at: RECORD_BASE_MS - 1000,
      },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'p1 question'),
      record(fixture, 'a1', 'u1', 'p1 answer'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(1);
  });

  it('stays fail-closed when the visible tail shares a millisecond with the FIFO clocks', async () => {
    const fixture = makeFixture();
    // Both compared clocks are 1 ms-granularity `Date.now()` reads: p1's
    // final transcript write and p1's settled terminal can land in the same
    // millisecond T. Equality must veto — a strict `<` never fires on
    // `T < T`, and attributing p1's clean tail to the queued p2 would
    // synthesize a terminal for a prompt that never executed.
    // 比較する 2 つの時計はどちらも 1 ms 単位の `Date.now()` の読み取り: p1 の最後のトランスクリプト書き込みと
    // p1 の終端は同じミリ秒 T に記録されうる。等しい場合は拒否しなければならない — 厳密な `<` は `T < T` で
    // 決して成立せず、p1 のきれいな末尾をキュー待ちの p2 に帰属させると、実行されていないプロンプトの終端を
    // 合成してしまう。
    const t = RECORD_BASE_MS + 60_000;
    writeLedger(fixture, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: t - 3000 },
      { v: 1, promptId: 'p2', state: 'in_flight', at: t - 2000 },
      { v: 1, promptId: 'p1', terminal: 'completed', at: t },
    ]);
    writeTranscript(fixture, [
      recordAt(fixture, 'u1', null, 'p1 question', t),
      recordAt(fixture, 'a1', 'u1', 'p1 answer', t),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(3);
  });

  it('stays fail-closed when the visible tail shares a millisecond with the admission', async () => {
    const fixture = makeFixture();
    // A transcript record persisted in the same millisecond the prompt was
    // admitted cannot prove the admitted prompt's turn wrote it.
    // プロンプトの受付と同じミリ秒に永続化されたトランスクリプトのレコードは、受け付けたプロンプトのターンが
    // 書いたと証明できない。
    const t = RECORD_BASE_MS + 60_000;
    writeLedger(fixture, [{ v: 1, promptId: 'p1', state: 'in_flight', at: t }]);
    writeTranscript(fixture, [
      recordAt(fixture, 'u1', null, 'earlier turn question', t),
      recordAt(fixture, 'a1', 'u1', 'earlier turn answer', t),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(1);
  });

  it('stays fail-closed behind a prompt_deadline_exceeded terminal', async () => {
    const fixture = makeFixture();
    // The deadline path releases the FIFO while the wedged agent is
    // explicitly allowed to keep streaming (DAEMON-003): p1's stale writes
    // postdate both its deadline terminal and p2's admission, so the
    // temporal comparisons alone cannot veto them — the deadline code
    // itself must.
    // 期限超過の経路は、固まったエージェントがストリーミングを続けることを明示的に許したまま FIFO を解放する
    // （DAEMON-003）: p1 の古い書き込みは、その期限超過の終端と p2 の受付の両方より後になるので、時刻の比較だけでは
    // 拒否できない — 期限超過のコード（prompt_deadline_exceeded）自体で拒否しなければならない。
    const deadlineAt = RECORD_BASE_MS + 30_000;
    writeLedger(fixture, [
      {
        v: 1,
        promptId: 'p1',
        state: 'in_flight',
        at: RECORD_BASE_MS - 10_000,
      },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'error',
        code: 'prompt_deadline_exceeded',
        at: deadlineAt,
      },
      {
        v: 1,
        promptId: 'p2',
        state: 'in_flight',
        at: deadlineAt + 1000,
      },
    ]);
    writeTranscript(fixture, [
      recordAt(fixture, 'u1', null, 'p1 stale write', deadlineAt + 2000),
      recordAt(fixture, 'a1', 'u1', 'p1 stale answer', deadlineAt + 3000),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(3);
  });

  it('stays fail-closed behind a stale prompt_deadline_exceeded terminal', async () => {
    const fixture = makeFixture();
    // The deadline veto is intentionally unconditional: the append-only
    // ledger never expires records, so a stale deadline terminal (here one
    // hour before the target's admission, with a clean post-admission tail)
    // still keeps the session permanently fail-closed. The trade is missing
    // terminals over wrong ones; pin the behavior so any future recency
    // bound is a deliberate change.
    // 期限超過による拒否は意図的に無条件: 追記専用の台帳はレコードを失効させないので、古い期限超過の終端
    // （ここでは対象の受付の 1 時間前。受付後のきれいな末尾あり）でも、セッションはずっとフェイルクローズのまま。
    // 誤った終端よりも終端の欠落を選ぶというトレードオフであり、将来「新しさ」の制限を入れるなら意図的な変更と
    // なるよう、この挙動を固定しておく。
    const staleDeadlineAt = RECORD_BASE_MS - 3_600_000;
    const admissionAt = RECORD_BASE_MS - 1000;
    writeLedger(fixture, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: staleDeadlineAt - 1000 },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'error',
        code: 'prompt_deadline_exceeded',
        at: staleDeadlineAt,
      },
      { v: 1, promptId: 'p2', state: 'in_flight', at: admissionAt },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'p2 question'),
      record(fixture, 'a1', 'u1', 'p2 answer'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(3);
  });

  it('stays fail-closed when a prompt is admitted during the reconciliation window', async () => {
    const fixture = makeFixture();
    writeLedger(fixture, [
      { v: 1, promptId: 'p-old', state: 'in_flight', at: 1 },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'question'),
      record(fixture, 'a1', 'u1', 'answer'),
    ]);

    // Race: a new prompt is admitted while `loadSession` runs, so its
    // `in_flight` lands after reconcile's ledger snapshot — the visible
    // tail may now belong to it, and the verdict computed from the
    // snapshot must not be stamped onto p-old.
    // 競合: `loadSession` の実行中に新しいプロンプトが受け付けられ、その `in_flight` が照合処理の台帳スナップショット
    // より後に書かれる — 見えている末尾は今やそれのものかもしれないので、スナップショットから計算した判定を
    // p-old に記録してはならない。
    // 【補足】SessionService を継承し loadSession() の途中で p-new の in_flight を割り込ませて、この競合を再現する。
    // `override` は親クラスのメソッドを上書きすることを明示する修飾子（Java の @Override に相当）。
    class RacingSessionService extends SessionService {
      override async loadSession(sessionId: string) {
        appendPromptLedgerRecord(this.getPromptLedgerPath(sessionId), {
          v: 1,
          promptId: 'p-new',
          state: 'in_flight',
          // The admission must predate the visible tail (fixture records
          // sit just past RECORD_BASE_MS): a wall-clock admission ~months
          // after the tail could never own it, so the race would not
          // actually threaten the verdict.
          // 受付は見えている末尾より前でなければならない（フィクスチャのレコードは RECORD_BASE_MS の直後にある）:
          // 末尾の数か月後の実時刻での受付なら末尾の所有者にはなりえず、競合が判定を脅かすことにならないため。
          at: RECORD_BASE_MS + 26_000,
        });
        return super.loadSession(sessionId);
      }
    }
    const racing = new RacingSessionService(fixture.workspaceDir, {
      runtimeBaseDir: fixture.runtimeBaseDir,
    });

    await reconcileDanglingPromptTerminals(racing, fixture.sessionId);

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(2);
  });

  it('stays fail-closed when a compression checkpoint postdates the admission', async () => {
    const fixture = makeFixture();
    // A chat_compression record written after p1's admission replaces the
    // api history wholesale; the verdict's projection no longer carries
    // p1's turn, so nothing may be attributed.
    // p1 の受付後に書かれた chat_compression レコードは API 履歴を丸ごと置き換える。判定に使う射影には
    // もう p1 のターンが含まれないので、何も帰属させてはならない。
    // 【補足】会話圧縮（compression）はコンテキストウィンドウ節約のため、古い履歴を要約に置き換える処理。
    writeLedger(fixture, [
      {
        v: 1,
        promptId: 'p1',
        state: 'in_flight',
        at: RECORD_BASE_MS - 1000,
      },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'question'),
      record(fixture, 'a1', 'u1', 'answer'),
      systemRecord(fixture, 'c1', 'a1', 'chat_compression', {
        info: {
          originalTokenCount: 100,
          newTokenCount: 50,
          // CompressionStatus.COMPRESSED is not exported from the core
          // barrel; reconcile only reads compressedHistory.
          // CompressionStatus.COMPRESSED は core のバレル（index での一括 export）から export されていない。
          // 照合処理は compressedHistory しか読まないので数値 1 を直接書いている。
          compressionStatus: 1,
        },
        compressedHistory: [{ role: 'user', parts: [{ text: 'summary' }] }],
      } as ChatRecord['systemPayload']),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(1);
  });

  it('stays fail-closed when a backward clock step hides a post-marker compression', async () => {
    const fixture = makeFixture();
    // The compression checkpoint sits past p1's dispatch marker but its
    // wall clock stepped backward below the admission time. A marker
    // admission must fence compression by position (anything past the
    // marker postdates admission), or the clock step hides the reset and
    // the compressed tail is wrongly attributed to p1.
    // 圧縮チェックポイントは p1 のディスパッチマーカーより後ろにあるが、その実時刻は受付時刻より前へ巻き戻っている。
    // マーカー付きの受付では圧縮を「位置」で区切らなければならない（マーカーより後ろのものはすべて受付後）。
    // さもないと時計の巻き戻りが履歴のリセットを隠し、圧縮後の末尾を誤って p1 に帰属させてしまう。
    writeLedger(fixture, [
      {
        v: 1,
        promptId: 'p1',
        state: 'in_flight',
        tailUuid: 'u1',
        at: RECORD_BASE_MS - 1000,
      },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'question'),
      record(fixture, 'a1', 'u1', 'answer'),
      {
        ...systemRecord(fixture, 'c1', 'a1', 'chat_compression', {
          info: {
            originalTokenCount: 100,
            newTokenCount: 50,
            compressionStatus: 1,
          },
          compressedHistory: [{ role: 'user', parts: [{ text: 'summary' }] }],
        } as ChatRecord['systemPayload']),
        // Backward clock step: pre-admission wall time, post-marker
        // position.
        // 時計の巻き戻り: 実時刻は受付前、位置はマーカーより後ろ。
        timestamp: new Date(RECORD_BASE_MS - 60_000).toISOString(),
      },
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(1);
  });

  it('stays fail-closed when only post-admission system records follow', async () => {
    const fixture = makeFixture();
    // After p1's admission the transcript gains only a system record
    // (custom_title here) that stays outside the api history; the raw tail
    // postdates the admission but the projection the verdict runs on holds
    // no evidence of p1's turn.
    // p1 の受付後、トランスクリプトには API 履歴の外にある system レコード（ここでは custom_title）しか
    // 追加されていない。生の末尾は受付より後だが、判定に使う射影には p1 のターンの証拠が無い。
    writeLedger(fixture, [
      {
        v: 1,
        promptId: 'p1',
        state: 'in_flight',
        at: RECORD_BASE_MS + 3_600_000,
      },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'earlier question'),
      record(fixture, 'a1', 'u1', 'earlier answer'),
      systemRecord(fixture, 's1', 'a1', 'custom_title', {
        customTitle: 'Later title',
      }),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(1);
  });

  it('attributes the tail to the running prompt behind a cancelled queued one', async () => {
    const fixture = makeFixture();
    // S3 shape: A was running, B queued behind it, B was cancelled from
    // the queue, then the daemon died while A still ran. A is the only
    // dangling prompt and the interrupted tail belongs to it — B's
    // settled in_flight must not veto A.
    // S3 の形: A が実行中で、B はその後ろでキュー待ちだったが、キューからキャンセルされた。その後 A の実行中に
    // デーモンが落ちた。宙ぶらりんなのは A だけで、中断された末尾は A のもの — 終了済みの B の in_flight が A を
    // 拒否してはならない。
    writeLedger(fixture, [
      { v: 1, promptId: 'A', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'B', state: 'in_flight', at: 2 },
      { v: 1, promptId: 'B', terminal: 'cancelled', at: 3 },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'A question'),
      record(fixture, 'a1', 'u1', 'partial answer'),
      record(fixture, 'u2', 'a1', 'orphaned follow-up'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    const records = readPromptLedgerRecords(fixture.ledgerPath);
    expect(records).toHaveLength(4);
    expect(records[3]).toEqual({
      v: 1,
      promptId: 'A',
      terminal: 'interrupted',
      code: 'daemon_lost',
      at: expect.any(Number),
    });
  });

  it('marks a dangling prompt interrupted on an id-less functionCall tail', async () => {
    const fixture = makeFixture();
    // detectTurnInterruption ignores functionCalls without an id (no wire
    // pairing), but a model tail holding ANY functionCall still means the
    // daemon died mid tool-run — the reconcile-side guard must upgrade the
    // verdict to interrupted.
    // detectTurnInterruption は id の無い functionCall を無視する（通信上の対応付けが無いため）が、モデルの末尾に
    // 何らかの functionCall があれば、ツール実行中にデーモンが落ちたことに変わりはない — 照合側のガードが
    // 判定を interrupted に格上げしなければならない。
    writeLedger(fixture, [{ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'run something'),
      toolCallRecord(fixture, 'a1', 'u1', null),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'interrupted',
        code: 'daemon_lost',
        at: expect.any(Number),
      },
    ]);
  });

  it('keeps an id-less functionCall tail interrupted when a notification follows it', async () => {
    // Both guards have to read the SAME tail. `detectTurnInterruption` trims
    // the trailing notification, so the id-less guard must look at the trimmed
    // tail as well: reading the raw last entry lets the notification hide the
    // model entry from the guard while the trim hides the notification from
    // detection — both miss at once and a prompt that died mid tool-run gets
    // stamped `completed`. An ID'd call is unaffected (`danglingCalls` catches
    // it), which is why the case above does not cover this shape.
    // 2 つのガードは「同じ」末尾を読まなければならない。`detectTurnInterruption` は末尾の通知を取り除くので、
    // id 無しガードも取り除いた後の末尾を見る必要がある: 生の最後のエントリを読むと、通知がガードからモデルの
    // エントリを隠し、同時に取り除きが検出から通知を隠す — 両方が同時に見逃し、ツール実行中に落ちたプロンプトが
    // `completed` と記録されてしまう。id のある呼び出しは影響を受けない（`danglingCalls` が捕まえる）ので、
    // 上のケースではこの形をカバーできない。
    const fixture = makeFixture();
    writeLedger(fixture, [{ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'run something'),
      toolCallRecord(fixture, 'a1', 'u1', null),
      notificationRecord(fixture, 'n1', 'a1'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'interrupted',
        code: 'daemon_lost',
        at: expect.any(Number),
      },
    ]);
  });

  it('keeps an id-less functionCall interrupted when notifications fill the window', async () => {
    // The bounded tail has to be cut AFTER the notification trim. Slicing the
    // raw projection first lets TURN_INTERRUPTION_HISTORY_TAIL_COUNT trailing
    // notifications fill the whole window: the classifiable tail comes back
    // empty, detection reads `none` (`boundary >= end` with `end === 0`) and
    // the id-less guard has nothing to upgrade — while the attribution loop,
    // which walks the WHOLE transcript rather than the window, still reports
    // `a1` as the last visible non-system write, so the provenance-bound guard
    // stamps `completed` for a prompt that died mid tool-run. One notification
    // short of the window recovered correctly even before the trim-first
    // window; the boundary is exactly the constant. Notification runs are
    // unbounded (`MAX_BACKGROUND_NOTIFICATION_QUEUE` caps the pending queue,
    // not the persisted records), so this is a real shape, not a limit probe.
    // 限られた末尾ウィンドウは通知の取り除き「後」に切り出さなければならない。先に生の射影を切り出すと、
    // TURN_INTERRUPTION_HISTORY_TAIL_COUNT 個の末尾の通知がウィンドウ全体を埋めてしまう: 分類できる末尾が空になり、
    // 検出は `none`（`end === 0` で `boundary >= end`）となり、id 無しガードにも格上げするものが無い — 一方、
    // ウィンドウではなくトランスクリプト「全体」をたどる帰属ループは依然として `a1` を最後の可視の非 system 書き込みと
    // 報告するので、provenance に基づくガードがツール実行中に落ちたプロンプトに `completed` を記録してしまう。
    // 通知がウィンドウより 1 つ少なければ、取り除きを先にする前でも正しく回復していた。境界はちょうどこの定数である。
    // 通知の連続には上限が無い（`MAX_BACKGROUND_NOTIFICATION_QUEUE` が制限するのは保留キューで、永続化された
    // レコードではない）ので、これは上限を探るためではなく実際に起こる形である。
    const fixture = makeFixture();
    writeLedger(fixture, [{ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }]);
    const notifications: ChatRecord[] = [];
    for (let i = 0; i < TURN_INTERRUPTION_HISTORY_TAIL_COUNT; i++) {
      notifications.push(notificationRecord(fixture, `n${i}`, 'a1'));
    }
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'run something'),
      toolCallRecord(fixture, 'a1', 'u1', null),
      ...notifications,
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'interrupted',
        code: 'daemon_lost',
        at: expect.any(Number),
      },
    ]);
  });

  it('fails closed when the only post-admission write is a system notification', async () => {
    // A notification record is user-role with a real `message`, so it does
    // enter the projection — but the daemon persists it BEFORE the automatic
    // turn runs, so it is not evidence that the target's own turn wrote
    // anything. Counting it lets a notification-only post-admission tail pass
    // attribution for a prompt that never ran. This shape now fails closed for
    // TWO independent reasons: the `provenance === 'system'` skip below keeps
    // the tail out of the temporal evidence, and even without that skip the
    // provenance-bound completion guard vetoes the user-role tail. So this
    // case does not witness the skip — the attribution direction (a wrong
    // `interrupted` terminal rather than a missing `completed` one) is pinned
    // by the next case.
    // 通知レコードは実際の `message` を持つ user ロールなので射影に入る — しかしデーモンはそれを自動ターンの
    // 実行「前」に永続化するので、対象のターン自身が何かを書いた証拠にはならない。これを数えると、受付後に
    // 通知しか無い末尾が、実行されていないプロンプトの帰属判定を通ってしまう。この形は今では「2 つの独立した理由」で
    // フェイルクローズする: 後述の `provenance === 'system'` の読み飛ばしが末尾を時刻の証拠から外し、その読み飛ばしが
    // 無くても provenance に基づく完了ガードが user ロールの末尾を拒否する。したがってこのケースは読み飛ばしの
    // 証人にはならない — 帰属方向（`completed` の欠落ではなく誤った `interrupted` 終端）は次のケースで固定する。
    const fixture = makeFixture();
    const admittedAt = RECORD_BASE_MS + 1500;
    writeLedger(fixture, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: admittedAt },
    ]);
    writeTranscript(fixture, [
      recordAt(fixture, 'u1', null, 'earlier question', RECORD_BASE_MS),
      recordAt(fixture, 'a1', 'u1', 'earlier answer', RECORD_BASE_MS + 1000),
      notificationRecord(fixture, 'n1', 'a1', RECORD_BASE_MS + 2000),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: admittedAt },
    ]);
  });

  it("fails closed when a notification postdates an earlier turn's dangling tool call", async () => {
    // The ATTRIBUTION direction of the `provenance === 'system'` skip: p1 was
    // queued and never dispatched, and the only write after its admission is a
    // system-injected notification. Counting that notification as p1's own
    // write passes the temporal gate, and the classifier — which trims the
    // notification — is then left looking at the PREVIOUS turn's dangling
    // id-less `functionCall`, so the tool-call guard appends
    // `interrupted / daemon_lost`: a WRONG terminal for a prompt that never
    // ran, served by every later load because the ledger is append-only. The
    // notification-only case above cannot cover this (its assistant tail makes
    // the completion guard veto independently). Deleting the skip reddens this
    // case AND the assistant-tail case below, which pins the skip's other
    // direction — see the design doc's test plan
    // (docs/design/2026-08-19-prompt-terminal-ledger-design.md).
    // `provenance === 'system'` の読み飛ばしの「帰属」方向: p1 はキュー待ちのままディスパッチされず、受付後の
    // 唯一の書き込みはシステムが注入した通知である。その通知を p1 自身の書き込みと数えると時刻のゲートを通過し、
    // 通知を取り除く分類器は「前の」ターンの宙ぶらりんな id 無し `functionCall` を見ることになり、ツール呼び出しガードが
    // `interrupted / daemon_lost` を追記する: 実行されていないプロンプトへの「誤った」終端であり、台帳は追記専用なので
    // 以後のすべての読み込みでそれが返される。上の通知だけのケースではこれをカバーできない（そちらはアシスタントの末尾
    // のために完了ガードが独立して拒否する）。読み飛ばしを削除すると、このケースと、読み飛ばしのもう一方の方向を
    // 固定する下のアシスタント末尾のケースの両方が失敗する — 設計文書のテスト計画を参照
    // （docs/design/2026-08-19-prompt-terminal-ledger-design.md）。
    const fixture = makeFixture();
    const admittedAt = RECORD_BASE_MS + 1500;
    writeLedger(fixture, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: admittedAt },
    ]);
    writeTranscript(fixture, [
      recordAt(fixture, 'u1', null, 'earlier question', RECORD_BASE_MS),
      toolCallRecord(fixture, 'a1', 'u1', null, RECORD_BASE_MS + 1000),
      notificationRecord(fixture, 'n1', 'a1', RECORD_BASE_MS + 3000),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: admittedAt },
    ]);
  });

  it('stamps a completed turn whose assistant tail is followed by a notification', async () => {
    // The `provenance === 'system'` skip in the attribution loop is
    // load-bearing in BOTH directions. The case immediately above pins one
    // direction (a notification must not count as the target's own
    // post-admission write). This one pins the other: a notification must not
    // become the LAST visible non-system write either. Without the skip, `n1`
    // (user-role, with a real `message`) overwrites `a1` as the tail type, so
    // the provenance-bound completion guard vetoes a turn the model actually
    // answered — and since the ledger is append-only, that prompt stays
    // `unknown` on every later load. Deleting the skip therefore reddens both
    // cases.
    // 帰属ループにおける `provenance === 'system'` の読み飛ばしは「両方向」で不可欠である。直前のケースが一方の方向
    // （通知を対象自身の受付後の書き込みと数えてはならない）を固定する。こちらはもう一方を固定する: 通知が
    // 「最後の」可視の非 system 書き込みになってもならない。読み飛ばしが無いと、`n1`（実際の `message` を持つ
    // user ロール）が末尾の種類として `a1` を上書きし、provenance に基づく完了ガードが、モデルが実際に回答した
    // ターンを拒否する — 台帳は追記専用なので、そのプロンプトは以後のすべての読み込みで `unknown` のままになる。
    // したがって読み飛ばしを削除すると両方のケースが失敗する。
    const fixture = makeFixture();
    const admittedAt = RECORD_BASE_MS + 1500;
    writeLedger(fixture, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: admittedAt },
    ]);
    writeTranscript(fixture, [
      recordAt(fixture, 'u1', null, 'question', RECORD_BASE_MS),
      recordAt(fixture, 'a1', 'u1', 'answer', RECORD_BASE_MS + 2000),
      notificationRecord(fixture, 'n1', 'a1', RECORD_BASE_MS + 3000),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: admittedAt },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'completed',
        stopReason: 'reconstructed_from_transcript',
        at: expect.any(Number),
      },
    ]);
  });

  it('fails closed when the visible tail is a real prompt shaped like a notification', async () => {
    // Reconciliation classifies one tail with two models of "system-injected":
    // record `provenance` for attribution (above) and rendered text shape for
    // the verdict (`effectiveHistoryEnd`). A real prompt whose whole text
    // happens to be an envelope — pasted out of a transcript, or forwarded
    // verbatim by a channel/SDK client — is `provenance: 'real_user'`, so it
    // counts as the target's own write; the classifier then trims that same
    // entry, exposing the previous turn's model text as the tail and returning
    // `none`. Without a provenance-bound guard the ledger synthesizes
    // `completed` for a prompt the model never answered, and because the
    // ledger is append-only that wrong terminal is what every later load
    // serves. `main` stamped `interrupted / daemon_lost` here.
    // 照合処理は 1 つの末尾を「システム注入」の 2 つのモデルで分類する: 帰属にはレコードの `provenance`（上記）、
    // 判定には描画されたテキストの形（`effectiveHistoryEnd`）。本文全体がたまたまエンベロープになっている実際の
    // プロンプト — トランスクリプトから貼り付けたものや、チャネル／SDK クライアントがそのまま転送したもの — は
    // `provenance: 'real_user'` なので対象自身の書き込みとして数えられる。すると分類器はその同じエントリを取り除き、
    // 前のターンのモデルのテキストを末尾として露出させて `none` を返す。provenance に基づくガードが無いと、台帳は
    // モデルが回答していないプロンプトに `completed` を合成し、台帳は追記専用なので以後のすべての読み込みがその
    // 誤った終端を返す。`main` ブランチではここで `interrupted / daemon_lost` を記録していた。
    const fixture = makeFixture();
    const admittedAt = RECORD_BASE_MS + 1500;
    writeLedger(fixture, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: admittedAt },
    ]);
    writeTranscript(fixture, [
      recordAt(fixture, 'u1', null, 'earlier question', RECORD_BASE_MS),
      recordAt(fixture, 'a1', 'u1', 'earlier answer', RECORD_BASE_MS + 1000),
      recordAt(
        fixture,
        'u2',
        'a1',
        '<task-notification><task-id>agent-1</task-id>' +
          '<status>completed</status>' +
          '<summary>Agent "explore" completed.</summary>' +
          '</task-notification>',
        RECORD_BASE_MS + 2000,
      ),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: admittedAt },
    ]);
  });

  it('stamps a locally handled slash command completed', async () => {
    // A local command (`/help`, `/docs`, `/export md`, ...) never reaches the
    // model: `Session.prompt()` records the prompt as an ordinary user message
    // and the command answers with a `system` / `slash_command`
    // `phase: 'result'` record, which `SessionApiHistoryAccumulator` uses to
    // pop that user entry back out of the projection
    // (session-api-history.test.ts asserts the projection is `[]` for exactly
    // these commands). Detection therefore reads `none` while the last visible
    // non-system write is `type: 'user'`, so without recognising the result
    // record the completion guard vetoes and the promptId reports `unknown` on
    // every later load — where `main` stamped `completed`. The result record is
    // authoritative evidence rather than a text shape, so accepting it does not
    // re-open the envelope-shaped real prompt case above.
    // ローカルコマンド（`/help`、`/docs`、`/export md` など）はモデルに届かない: `Session.prompt()` はプロンプトを
    // 普通のユーザーメッセージとして記録し、コマンドは `system` / `slash_command` の `phase: 'result'` レコードで
    // 応答する。`SessionApiHistoryAccumulator` はそれを使ってそのユーザーエントリを射影から取り除く
    // （session-api-history.test.ts は、まさにこれらのコマンドで射影が `[]` になることをアサートしている）。
    // そのため検出は `none` を返し、最後の可視の非 system 書き込みは `type: 'user'` になるので、結果レコードを
    // 認識しないと完了ガードが拒否し、その promptId は以後のすべての読み込みで `unknown` を報告する — `main` では
    // `completed` を記録していたのに。結果レコードはテキストの形ではなく信頼できる証拠なので、これを受け入れても
    // 上のエンベロープ形の実プロンプトのケースを再び開くことにはならない。
    const fixture = makeFixture();
    const admittedAt = RECORD_BASE_MS + 500;
    writeLedger(fixture, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: admittedAt },
    ]);
    writeTranscript(fixture, [
      recordAt(fixture, 'u1', null, '/help', RECORD_BASE_MS + 1000),
      {
        ...systemRecord(fixture, 's1', 'u1', 'slash_command', {
          phase: 'result',
          rawCommand: '/help',
          outputHistoryItems: [{ type: 'assistant', text: 'Done.' }],
        }),
        timestamp: new Date(RECORD_BASE_MS + 2000).toISOString(),
      },
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: admittedAt },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'completed',
        stopReason: 'reconstructed_from_transcript',
        at: expect.any(Number),
      },
    ]);
  });

  // 【補足】冪等性（idempotent）: 2 回照合しても、終端は 1 回しか追記されないこと
  // （1 回目で終端が付くので 2 回目には宙ぶらりんのプロンプトが無い）。
  it('is idempotent: a second reconcile appends nothing new', async () => {
    const fixture = makeFixture();
    writeLedger(fixture, [{ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'question'),
      record(fixture, 'a1', 'u1', 'answer'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );
    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(2);
  });

  it('stays fail-closed when the dangling prompt was re-admitted after a settled turn', async () => {
    const fixture = makeFixture();
    // Re-admission shape: p1 settled, then the same promptId was admitted
    // again and dangled. The guard skips in_flight records of prompts with
    // a terminal on disk (their settle state is ambiguous), so no verdict
    // is attributed. The old "anomalous interleave" veto (last in_flight
    // must match target) was superseded by this guard: it wrongly vetoed
    // the running prompt behind a cancelled queued one (see the S3-shaped
    // test above).
    // 再受付の形: p1 が終了した後、同じ promptId が再び受け付けられて宙ぶらりんになった。ガードはディスク上に
    // 終端があるプロンプトの in_flight レコードを読み飛ばす（終了状態が曖昧なため）ので、判定は帰属されない。
    // 以前の「異常な交互実行」による拒否（最後の in_flight が対象と一致しなければならない）はこのガードに置き換え
    // られた: それはキャンセルされたキュー待ちの後ろで実行中のプロンプトを誤って拒否していた（上の S3 形のテストを参照）。
    writeLedger(fixture, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'p1', terminal: 'completed', at: 2 },
      { v: 1, promptId: 'p1', state: 'in_flight', at: 3 },
    ]);
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'question'),
      record(fixture, 'a1', 'u1', 'answer'),
    ]);

    await reconcileDanglingPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );

    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(3);
  });
});

// 【補足】セッション読み込み応答に直近の終端記録を添える処理のテスト。
// readRecentPromptTerminals() は台帳の末尾だけを読んで終端レコードを返し（無ければ undefined）、
// withPromptTerminals() はそれを応答オブジェクトの promptTerminals フィールドに付ける。
describe('readRecentPromptTerminals + withPromptTerminals', () => {
  // 【補足】台帳ファイルが無ければ undefined。
  it('returns undefined without ledger evidence', () => {
    const fixture = makeFixture();
    expect(
      readRecentPromptTerminals(fixture.sessionService, fixture.sessionId),
    ).toBeUndefined();
  });

  // 【補足】in_flight しか無ければ（終端が 1 つも無ければ）undefined。
  it('returns undefined when the ledger holds only in_flight records', () => {
    const fixture = makeFixture();
    writeLedger(fixture, [{ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }]);
    expect(
      readRecentPromptTerminals(fixture.sessionService, fixture.sessionId),
    ).toBeUndefined();
  });

  // 【補足】終端レコードだけを台帳の順序どおりに返す（in_flight は除く）。
  it('returns the trailing terminal records', () => {
    const fixture = makeFixture();
    writeLedger(fixture, [
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'p1', terminal: 'completed', at: 2 },
      { v: 1, promptId: 'p2', state: 'in_flight', at: 3 },
      {
        v: 1,
        promptId: 'p2',
        terminal: 'error',
        code: 'daemon_shutdown',
        at: 4,
      },
    ]);
    expect(
      readRecentPromptTerminals(fixture.sessionService, fixture.sessionId),
    ).toEqual([
      { v: 1, promptId: 'p1', terminal: 'completed', at: 2 },
      {
        v: 1,
        promptId: 'p2',
        terminal: 'error',
        code: 'daemon_shutdown',
        at: 4,
      },
    ]);
  });

  // 【補足】巨大な台帳でも末尾の一定バイト数（tailBytes）だけを読むこと。先頭の sentinel が結果に
  // 含まれないことで、全体を読んでいないことを確認する（読み込み応答のコストを抑えるため）。
  it('reads only the trailing window, not the whole ledger', () => {
    const fixture = makeFixture();
    // A distinctive sentinel terminal, then >256 KiB of in_flight filler,
    // then <64 trailing terminals. A full read would return the sentinel
    // too (every terminal fits under the 64-record response cap); the
    // windowed call-site read cannot see it — dropping tailBytes from
    // readRecentPromptTerminals flips this assertion.
    // 目印となる sentinel の終端、その後に 256 KiB を超える in_flight の詰め物、その後に 64 未満の末尾の終端。
    // 全体を読むと sentinel も返される（すべての終端が応答上限の 64 レコードに収まる）。呼び出し箇所のウィンドウ付き
    // 読み取りではそれが見えない — readRecentPromptTerminals から tailBytes を外すとこのアサーションが逆転する。
    const lines: string[] = [
      `${JSON.stringify({
        v: 1,
        promptId: 'sentinel',
        terminal: 'completed',
        at: 0,
      })}\n`,
    ];
    for (let i = 0; i < 5000; i += 1) {
      lines.push(
        `${JSON.stringify({
          v: 1,
          promptId: `filler${String(i).padStart(6, '0')}`,
          state: 'in_flight',
          at: i + 1,
        })}\n`,
      );
    }
    for (let i = 0; i < 10; i += 1) {
      lines.push(
        `${JSON.stringify({
          v: 1,
          promptId: `tail${String(i).padStart(2, '0')}`,
          terminal: 'completed',
          at: 5001 + i,
        })}\n`,
      );
    }
    mkdirSync(path.dirname(fixture.ledgerPath), { recursive: true });
    writeFileSync(fixture.ledgerPath, lines.join(''), 'utf8');

    const terminals = readRecentPromptTerminals(
      fixture.sessionService,
      fixture.sessionId,
    );
    expect(terminals).toHaveLength(10);
    expect(terminals!.map((t) => t.promptId)).not.toContain('sentinel');
  });

  // 【補足】終端が無い（undefined / 空配列）なら、同じオブジェクトをそのまま返す（toBe で同一性を確認）。
  it('leaves the response untouched without terminals', () => {
    const session = {
      sessionId: 's1',
      attached: false,
      state: {},
      workspaceCwd: '/workspace/a',
    };
    expect(withPromptTerminals(session, undefined)).toBe(session);
    expect(withPromptTerminals(session, [])).toBe(session);
  });

  // 【補足】終端があれば元のフィールドを保ったまま promptTerminals を追加すること。
  // `1 as const` はリテラル型（1 そのもの）として推論させる指定で、型の要求（v: 1）を満たすために使う。
  it('attaches the promptTerminals field', () => {
    const session = {
      sessionId: 's1',
      attached: false,
      state: {},
      workspaceCwd: '/workspace/a',
    };
    const terminals = [
      { v: 1 as const, promptId: 'p1', terminal: 'completed' as const, at: 2 },
    ];
    expect(withPromptTerminals(session, terminals)).toMatchObject({
      sessionId: 's1',
      attached: false,
      promptTerminals: terminals,
    });
  });
});

// 【補足】ACP Bridge に渡す台帳シンク（書き込み口）のテスト。
describe('createPromptLedgerSink', () => {
  // 【補足】appendSync() が SessionService の規則どおりの台帳パスへ追記すること。
  it('appends through the SessionService path layout', () => {
    const fixture = makeFixture();
    const sink = createPromptLedgerSink(
      fixture.workspaceDir,
      fixture.runtimeBaseDir,
    );
    sink.appendSync(fixture.sessionId, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });
    expect(readPromptLedgerRecords(fixture.ledgerPath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
    ]);
  });

  // 【補足】transcriptTailUuid() が同じ規則でトランスクリプトを見つけ、末尾レコードの uuid
  // （受付時のディスパッチマーカー）を返すこと。ファイルが無ければ undefined。
  it('reads the transcript tail uuid through the same path layout', () => {
    const fixture = makeFixture();
    const sink = createPromptLedgerSink(
      fixture.workspaceDir,
      fixture.runtimeBaseDir,
    );
    expect(sink.transcriptTailUuid?.(fixture.sessionId)).toBeUndefined();
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'question'),
      record(fixture, 'a1', 'u1', 'answer'),
    ]);
    expect(sink.transcriptTailUuid?.(fixture.sessionId)).toBe('a1');
  });
});

// 【補足】トランスクリプト末尾 uuid の読み取り。ファイルが無い・最終行が壊れている場合は undefined に
// 縮退する（不確かなマーカーを記録するより、マーカー無しの方が安全）。
describe('readTranscriptTailUuid', () => {
  it('returns the last record uuid, degrading on missing or torn evidence', () => {
    const fixture = makeFixture();
    expect(readTranscriptTailUuid(fixture.transcriptPath)).toBeUndefined();
    writeTranscript(fixture, [
      record(fixture, 'u1', null, 'question'),
      record(fixture, 'a1', 'u1', 'answer'),
    ]);
    expect(readTranscriptTailUuid(fixture.transcriptPath)).toBe('a1');
    // A crash mid-append leaves a truncated final line: no reliable marker.
    // 追記の途中でクラッシュすると最終行が途中で切れる: 信頼できるマーカーは無い。
    writeFileSync(
      fixture.transcriptPath,
      '{"uuid":"u1"}\n{"uuid":"a1","text":"answ',
      'utf8',
    );
    expect(readTranscriptTailUuid(fixture.transcriptPath)).toBeUndefined();
  });
});
