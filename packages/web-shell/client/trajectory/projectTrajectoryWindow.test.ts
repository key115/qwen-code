/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { buildTrajectory } from './buildTrajectory';
import { projectTrajectoryWindow } from './projectTrajectoryWindow';
import type { TrajectoryEntry, TrajectoryRequestRow } from './types';
import transcriptPage from './__fixtures__/transcript-page.json' with { type: 'json' };

// 【補足】このファイルの役割: trajectory/projectTrajectoryWindow.ts の projectTrajectoryWindow() を検証する。
// この関数は、デーモンから取得した生のイベント列（DaemonEvent: session_update など）を SDK のリデューサーで
// 会話ブロックに組み立てつつ、計測フレーム（_meta.timing）と使用量（_meta.usage）を「記録された位置」に挟み込んだ
// TrajectoryEntry の配列に変換する。その結果を buildTrajectory() が行・ターンに組み立てる（下流）。
// 重要な性質は「ページ境界で分割しても、フレームを失わず、捏造もしない」こと。トランスクリプトはページ単位で
// 取得されるため（transcriptPageLoader.ts）、リクエストとその計測が別ページに分かれても破綻しない必要がある。
// 【補足】`import ... with { type: 'json' }` は JSON ファイルをモジュールとして読み込む ESM の構文（import attributes）。

/**
 * One page of a real session, fetched from `GET /session/:id/transcript` on a
 * `qwen serve` daemon: a prompt, two model rounds, two tool calls and the
 * managed memory extractor's delegated round.
 *
 * 日本語
 * 実際のセッションの 1 ページ分。`qwen serve` デーモンの `GET /session/:id/transcript` から取得したもので、
 * プロンプト 1 つ、モデルのラウンド 2 回、ツール呼び出し 2 回、そして管理されたメモリ抽出器
 * （managed memory extractor）が委譲実行したラウンドを含む。
 */
const REAL_PAGE = transcriptPage.events as unknown as DaemonEvent[];

// 【補足】以下はテスト用イベントのファクトリ。sessionUpdate は session_update イベント、text はユーザー/エージェントの
// テキストチャンク（記録 ID 付き）、timingFrame は計測情報だけを _meta に持つ空テキストのイベントを作る。
// timings はエントリ列から計測フレームだけを取り出し、shapeOf はエントリ列を 'block:user' のような種類の並びに変換する。
function sessionUpdate(update: Record<string, unknown>): DaemonEvent {
  return { v: 1, type: 'session_update', data: update };
}

function text(
  role: 'user_message_chunk' | 'agent_message_chunk',
  value: string,
  recordId = 'rec-1',
): DaemonEvent {
  return sessionUpdate({
    sessionUpdate: role,
    content: { type: 'text', text: value },
    _meta: {
      qwenTranscript: {
        sourceRecordIds: [recordId],
        segmentId: `${recordId}:0`,
      },
      'qwen.session.recordId': recordId,
    },
  });
}

function timingFrame(
  timing: Record<string, unknown>,
  recordId = 'rec-timing',
): DaemonEvent {
  return sessionUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: { timing, 'qwen.session.recordId': recordId },
  });
}

const timings = (entries: readonly TrajectoryEntry[]) =>
  entries.flatMap((entry) => (entry.kind === 'timing' ? [entry] : []));

const shapeOf = (entries: readonly TrajectoryEntry[]) =>
  entries.map((entry) =>
    entry.kind === 'timing'
      ? `timing:${entry.timing.kind}`
      : entry.kind === 'usage'
        ? 'usage'
        : `block:${entry.block.kind}`,
  );

describe('projectTrajectoryWindow', () => {
  // 【補足】実データのページから、計測フレーム 5 件（リクエスト 3・ツール 2）と会話ブロック 7 件が取り出せることを確認する。
  it('reads a real transcript page', () => {
    const entries = projectTrajectoryWindow(REAL_PAGE);

    expect(timings(entries).map((entry) => entry.timing.kind)).toEqual([
      'request',
      'tool',
      'tool',
      'request',
      'request',
    ]);
    // Blocks the SDK reducer materialized: the prompt, two rounds of
    // thought + answer, and the two tool calls.
    // SDK のリデューサーが組み立てたブロック: プロンプト、2 ラウンド分の「思考 + 回答」、そして 2 つのツール呼び出し。
    expect(
      entries.flatMap((entry) =>
        entry.kind === 'block' ? [entry.block.kind] : [],
      ),
    ).toEqual([
      'user',
      'thought',
      'assistant',
      'tool',
      'tool',
      'thought',
      'assistant',
    ]);
  });

  // 【補足】計測フレームが、テレメトリ記録がディスクに書かれた位置（会話ブロックとの相対位置）に置かれることを、
  // エントリの並び全体で確認する。この並びが buildTrajectory() の「どの行がどのリクエストに属するか」の判定の前提になる。
  it('places each frame where its telemetry record was written', () => {
    expect(shapeOf(projectTrajectoryWindow(REAL_PAGE))).toEqual([
      'block:user',
      // The round's frame precedes everything that round produced.
      // ラウンドの計測フレームは、そのラウンドが生成したすべてのものより前に来る。
      'timing:request',
      'block:thought',
      'block:assistant',
      'usage',
      'block:tool',
      'block:tool',
      // Tool frames land after their calls and before the next round.
      // ツールの計測フレームは、その呼び出しの後、次のラウンドの前に入る。
      'timing:tool',
      'timing:tool',
      'timing:request',
      'block:thought',
      'block:assistant',
      'usage',
      // The turn's delegated round, reported after the main session finished.
      // そのターンで委譲されたラウンド。メインセッションの終了後に報告される。
      'timing:request',
    ]);
  });

  it('gives tools no start time on a page recorded before starts were', () => {
    // A tool frame carries a start only when the session recorded one, and
    // this session predates that. Nothing downstream may invent one.
    // ツールの計測フレームが開始時刻を持つのは、セッションがそれを記録した場合だけであり、このセッションは
    // その機能より前のものである。下流のどの処理も開始時刻を捏造してはならない。
    const toolFrames = timings(projectTrajectoryWindow(REAL_PAGE)).filter(
      (entry) => entry.timing.kind === 'tool',
    );

    expect(toolFrames.map((frame) => frame.timing.startedAt)).toEqual([
      undefined,
      undefined,
    ]);
    for (const frame of toolFrames) {
      expect(frame.timing.durationMs).toBeGreaterThan(0);
    }
  });

  // 【補足】記録された開始時刻と、実測値としての 0ms（偽値だが有効な値）が変換の途中で失われないことを確認する。
  it('preserves a recorded start and measured zero duration through projection', () => {
    const timing = {
      kind: 'tool',
      callId: 'measured-call',
      startedAt: 1_760_000_000_000,
      durationMs: 0,
      toolStatus: 'cancelled',
    };
    expect(timings(projectTrajectoryWindow([timingFrame(timing)]))).toEqual([
      expect.objectContaining({ timing }),
    ]);
  });

  // 【補足】フレームに刻印された記録 ID（UUID 形式、36 文字）が recordId として引き継がれる。これが行キーの元になる。
  it('carries the record id a frame was stamped with', () => {
    const [first] = timings(projectTrajectoryWindow(REAL_PAGE));
    expect(first?.recordId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('leaves a delegated run’s token total out of the round entries', () => {
    // A subagent tool result reports the whole delegated run's tokens, tagged
    // with the tool call that spawned it. Taken as a round entry it would be
    // read as the next main-session request's counts.
    //
    // 日本語
    // サブエージェントのツール結果は、委譲された実行全体のトークン数を、それを起動したツール呼び出しの ID
    // （parentToolCallId）付きで報告する。これをラウンドのエントリとして扱うと、次のメインセッションの
    // リクエストのトークン数として読まれてしまう。
    const delegated = sessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        usage: { inputTokens: 900, outputTokens: 90, totalTokens: 990 },
        parentToolCallId: 'call-agent',
      },
    });
    const own = sessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: { usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } },
    });

    const entries = projectTrajectoryWindow([
      text('user_message_chunk', 'go'),
      delegated,
      own,
    ]);

    expect(
      entries.flatMap((entry) =>
        entry.kind === 'usage' ? [entry.usage.inputTokens] : [],
      ),
    ).toEqual([10]);
  });

  // 【補足】計測フレームは空テキストの agent_message_chunk として届くが、会話ブロックにはせず timing エントリだけにする。
  it('keeps a frame out of the block stream', () => {
    const entries = projectTrajectoryWindow([
      text('user_message_chunk', 'hi'),
      timingFrame({ kind: 'request', durationMs: 10, status: 'ok' }),
    ]);

    expect(entries.filter((entry) => entry.kind === 'block')).toHaveLength(1);
    expect(timings(entries)).toHaveLength(1);
  });

  it('ignores a frame with no recorded duration', () => {
    const entries = projectTrajectoryWindow([
      timingFrame({ kind: 'request', status: 'ok' }),
      timingFrame({ kind: 'request', durationMs: -1 }),
      timingFrame({ kind: 'request', durationMs: 'slow' }),
      timingFrame({ kind: 'nonsense', durationMs: 5 }),
      timingFrame({ kind: 'tool', durationMs: 5, callId: 'call_a' }),
    ]);

    // A duration is the one value a frame exists to carry, so a frame without
    // a usable one is not a measurement at all.
    // 所要時間はフレームが運ぶために存在する唯一の値なので、有効な所要時間（0 以上の数値）を持たないフレームは
    // そもそも計測値ではない。種類（kind）が不明なフレームも捨てる。
    expect(shapeOf(entries)).toEqual(['timing:tool']);
  });

  // 【補足】callId を持たないツールフレームは、どのツール行とも対応付かず行も生まない。
  it('pairs nothing with a tool frame that names no call', () => {
    const entries = projectTrajectoryWindow([
      timingFrame({ kind: 'tool', durationMs: 5 }),
    ]);

    expect(buildTrajectory(entries).rows).toHaveLength(0);
  });

  it('keeps the window readable around an event it cannot parse', () => {
    const entries = projectTrajectoryWindow([
      text('user_message_chunk', 'first'),
      { v: 1, type: 'session_update', data: null } as unknown as DaemonEvent,
      { v: 1, type: 'session_update' } as unknown as DaemonEvent,
      text('agent_message_chunk', 'second', 'rec-2'),
    ]);

    // The normalizer surfaces an unreadable frame as its own diagnostic row
    // rather than throwing, so both real messages still arrive intact.
    // ノーマライザー（normalizer: イベントを UI 用に正規化する SDK の処理）は、読めないフレームを例外にせず
    // 独立した診断用の行として出すので、前後の本物のメッセージはどちらも無傷で届く。
    const texts = entries.flatMap((entry) =>
      entry.kind === 'block' && 'text' in entry.block ? [entry.block.text] : [],
    );
    expect(texts[0]).toBe('first');
    expect(texts.at(-1)).toBe('second');
  });

  // 【補足】チャット画面と同じ扱い: 通常の 'error' イベントは通知（notice）扱いでトラジェクトリには入れず、
  // ターンを終わらせた 'turn_error' だけをブロックとして残す。
  it('holds a daemon error out of the stream unless it ended the turn', () => {
    const errorData = { message: 'boom', recoverable: false };
    const quiet = projectTrajectoryWindow([
      { v: 1, type: 'error', data: errorData } as DaemonEvent,
    ]);
    const fatal = projectTrajectoryWindow([
      { v: 1, type: 'turn_error', data: errorData } as DaemonEvent,
    ]);

    expect(quiet).toHaveLength(0);
    expect(fatal.length).toBeGreaterThan(0);
  });

  // 【補足】400 ラウンド（800 イベント）の大きな範囲でも、リデューサーの上限で何も切り捨てられないことを確認する
  // （実装は NO_TRIM で SDK のブロック数・バイト数上限を無効化している）。
  it('projects a large window', () => {
    const events: DaemonEvent[] = [];
    for (let i = 0; i < 400; i += 1) {
      events.push(
        timingFrame({ kind: 'request', durationMs: 5, status: 'ok' }, `t-${i}`),
        text('agent_message_chunk', `round ${i}`, `rec-${i}`),
      );
    }

    const entries = projectTrajectoryWindow(events);
    expect(entries).toHaveLength(800);
    expect(timings(entries)).toHaveLength(400);
  });

  describe('page boundaries', () => {
    // Index 2 is the assistant record whose request frame is the event before
    // it: the split the in-place-frame contract exists to survive. Index 7
    // lands between a round's tool calls and the frames that measured them,
    // and index 11 between a round's frame and the text it produced.
    //
    // 日本語
    // インデックス 2 は、直前のイベントがそのリクエストの計測フレームであるような assistant 記録の位置で、
    // 「フレームをその場に置く」という約束が耐えるべき分割点そのものである。インデックス 7 はラウンドの
    // ツール呼び出しとそれを計測したフレームの間、インデックス 11 はラウンドのフレームとそれが生成したテキストの間に当たる。
    // 【補足】ページ境界がこれらの「意地悪な位置」に来ても正しく動くことを、以下のテストで確かめる。
    const SPLITS = [2, 7, 11];
    const identify = (entries: readonly TrajectoryEntry[]) =>
      entries.flatMap((entry) =>
        entry.kind === 'timing'
          ? [
              `${entry.timing.kind}:${entry.timing.responseId ?? entry.timing.callId}`,
            ]
          : [],
      );

    it('loses no frame to a split, and invents none', () => {
      const whole = identify(projectTrajectoryWindow(REAL_PAGE));
      expect(whole).toHaveLength(5);

      for (const index of SPLITS) {
        // Each half is projected on its own, the way two fetched pages are
        // before the panel has both. Their frames together must be the run's.
        // パネルが両方を持つ前の 2 つの取得済みページと同じように、それぞれの半分を単独で変換する。
        // 両者のフレームを合わせたものが、実行全体のフレームと一致しなければならない。
        const older = projectTrajectoryWindow(REAL_PAGE.slice(0, index));
        const newer = projectTrajectoryWindow(REAL_PAGE.slice(index));
        expect([...identify(older), ...identify(newer)]).toEqual(whole);
      }
    });

    it('reads a half that lost the frames for what it holds', () => {
      // The older half keeps the request frame; the newer half keeps the
      // records it measured. Neither half may mis-pair what it still has.
      // 古い方の半分はリクエストのフレームを持ち、新しい方の半分はそのフレームが計測した記録を持つ。
      // どちらの半分も、手元に残ったものを誤って対応付けてはならない。
      const older = buildTrajectory(
        projectTrajectoryWindow(REAL_PAGE.slice(0, 2)),
      );
      const newer = buildTrajectory(
        projectTrajectoryWindow(REAL_PAGE.slice(2)),
      );

      expect(older.rows.map((row) => row.kind)).toEqual(['user', 'request']);
      expect(older.turns[0]?.requestCount).toBe(1);

      // Orphaned of its frame, the round's text is still a row — with no
      // request to belong to rather than the next round's.
      // フレームを失ったラウンドのテキストも行としては残る。ただし次のラウンドに属させるのではなく、
      // どのリクエストにも属さない行になる。
      expect(newer.rows[0]).toMatchObject({ kind: 'message' });
      expect(newer.rows[0]?.requestIndex).toBeUndefined();
      expect(newer.turns[0]?.partial).toBe(true);
      // The tool frames are in this half with their calls, so they still pair.
      // ツールのフレームは呼び出しと同じ半分にあるので、引き続き対応付く。
      const tools = newer.rows.filter((row) => row.kind === 'tool');
      expect(tools.map((row) => row.timing?.durationMs)).toEqual([35, 20]);
    });

    it('leaves a tool row unmeasured when its frame is on the next page', () => {
      const cut = buildTrajectory(
        projectTrajectoryWindow(REAL_PAGE.slice(0, 7)),
      );
      const tools = cut.rows.filter((row) => row.kind === 'tool');

      expect(tools).toHaveLength(2);
      expect(tools.every((row) => row.timing === undefined)).toBe(true);
    });
  });

  // 【補足】projectTrajectoryWindow → buildTrajectory を通しで実行する結合テスト群。
  describe('with buildTrajectory', () => {
    // 【補足】実データのページが 1 ターン・メインのリクエスト 2 件・ツール 2 件に組み立てられ、各ラウンドのトークン数、
    // サブエージェント（メモリ抽出器）の委譲行、ツールの所要時間と状態が期待どおりであることを確認する。
    it('folds the real page into turns, requests and tools', () => {
      const { turns, rows } = buildTrajectory(
        projectTrajectoryWindow(REAL_PAGE),
      );

      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({
        partial: false,
        requestCount: 2,
        toolCount: 2,
      });

      const requests = rows.filter(
        (row): row is TrajectoryRequestRow => row.kind === 'request',
      );
      expect(requests).toHaveLength(3);
      const [first, second, delegated] = requests;
      expect(first).toMatchObject({
        requestIndex: 1,
        status: 'ok',
        model: 'qwen3.8-max',
      });
      expect(first?.timing.ttftMs).toBeGreaterThan(0);
      expect(second?.requestIndex).toBe(2);
      // Each round keeps its own counts rather than the running total the
      // reducer folds onto the block.
      // 各ラウンドは、リデューサーがブロックに畳み込む累計ではなく、自分自身のトークン数を保持する。
      expect(first?.usage).toEqual({
        inputTokens: 26578,
        outputTokens: 253,
        cachedTokens: 3072,
      });
      expect(second?.usage).toEqual({
        inputTokens: 27010,
        outputTokens: 55,
        cachedTokens: 26112,
      });

      // The managed memory extractor runs as a subagent with no spawning tool
      // call, so it is a delegated row that belongs to no parent.
      // 管理されたメモリ抽出器は、起動元のツール呼び出しを持たないサブエージェントとして動くので、
      // どの親にも属さない委譲行になる。
      expect(delegated?.subagentId).toBe(
        'managed-auto-memory-extractor-3e254eae',
      );
      expect(delegated?.depth).toBe(1);
      expect(delegated?.requestIndex).toBeUndefined();

      const tools = rows.filter((row) => row.kind === 'tool');
      expect(tools.map((row) => row.block.toolName)).toEqual([
        'read_file',
        'glob',
      ]);
      expect(tools.map((row) => row.timing)).toEqual([
        { durationMs: 35 },
        { durationMs: 20 },
      ]);
      expect(tools.map((row) => row.toolStatus)).toEqual([
        'success',
        'success',
      ]);
    });

    // 【補足】後半だけを読んだときの行キーが、古いページを先頭に足して全体を読んだときにも同じであることを確認する
    // （スクロールで過去ページを追加読み込みしても、選択や折りたたみ状態が崩れないための前提）。
    it('keeps row identity when an older page is prepended', () => {
      const tailKeys = buildTrajectory(
        projectTrajectoryWindow(REAL_PAGE.slice(4)),
      ).rows.map((row) => row.key);
      const wholeKeys = buildTrajectory(
        projectTrajectoryWindow(REAL_PAGE),
      ).rows.map((row) => row.key);

      expect(wholeKeys.slice(-tailKeys.length)).toEqual(tailKeys);
    });
  });
});
