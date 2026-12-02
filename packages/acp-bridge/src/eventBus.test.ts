/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: eventBus.ts の EventBus（セッションごとのイベントバス）の単体テスト。
// 検証の主な観点:
//   1. 通番 id の採番（単調増加・拒否/除外されたイベントは id を消費しない）とスキーマ版 v の付与
//   2. 再接続（Last-Event-ID）用リングの件数/バイト上限・追い出し・再送（replay）と
//      合成フレーム（replay_complete / state_resync_required / slow_client_warning / client_evicted）
//   3. 遅い購読者（subscriber）への背圧（backpressure）警告と追い出し、MCP App の HTML 縮退
//   4. 圧縮エンジン（compactionEngine.ts の TurnBoundaryCompactionEngine）との連携、summary モード、
//      replayProjectionWatermark、degraded フラグ、エポック（epoch）トークン
// 本番では session-control-plane.ts がセッションごとに EventBus を生成し、
// packages/cli/src/serve/routes/sse-events.ts の SSE ルートが subscribe() して HTTP クライアントへ流す。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEventListeners } from 'node:events';
import { TurnBoundaryCompactionEngine } from './compactionEngine.js';
import {
  DEFAULT_MAX_QUEUED_BYTES,
  EventBus,
  EVENT_SCHEMA_VERSION,
  type BridgeEvent,
  type EventBusSubscriberDiagnostic,
} from './eventBus.js';

// 【補足】AsyncIterable（subscribe() の戻り値）から count 件だけ受け取って配列で返すヘルパー。
// `for await` を break すると反復子の return() が呼ばれ、購読も後始末される。
// 件数に達しないと永遠に待つので、各テストは届くフレーム数を正確に指定している。
async function collect(
  iter: AsyncIterable<BridgeEvent>,
  count: number,
): Promise<BridgeEvent[]> {
  const out: BridgeEvent[] = [];
  for await (const e of iter) {
    out.push(e);
    if (out.length >= count) break;
  }
  return out;
}

describe('EventBus', () => {
  // 【補足】replayProjectionWatermark（要約/未検証シードの境界 id）の推移を検証する。
  // summary モードで除外されたイベントは id を消費せず undefined を返すが、境界は
  // 「その時点の lastEventId」まで進む。full に戻しても境界は下がらず、summary で読んだ
  // スナップショットには境界自体が含まれない。resetReplay() も境界を巻き戻さない。
  // 再送の利用側が「どこまでが要約済みか」を判断する根拠なので、id を勝手に作らないことが重要。
  it('keeps a projection boundary without inventing IDs for filtered events', () => {
    const bus = new EventBus(10, 10, new TurnBoundaryCompactionEngine());
    expect(bus.snapshotReplay()?.replayProjectionWatermark).toBe(0);
    bus.publish({ type: 'text', data: 'full prefix' });
    bus.setEventDetailMode('summary');
    const nested = {
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'nested detail' },
          _meta: { parentToolCallId: 'parent' },
        },
      },
    };
    expect(bus.publish(nested)).toBeUndefined();
    expect(bus.publish(nested)).toBeUndefined();
    expect(bus.snapshotReplay()).toMatchObject({
      lastEventId: 1,
      replayProjectionWatermark: 1,
    });
    expect(bus.publish({ type: 'text', data: 'summary root' })?.id).toBe(2);
    expect(bus.snapshotReplay()?.replayProjectionWatermark).toBe(2);
    bus.setEventDetailMode('full');
    expect(bus.publish({ type: 'text', data: 'new full boundary' })?.id).toBe(
      3,
    );
    expect(bus.snapshotReplay()?.replayProjectionWatermark).toBe(2);
    expect(
      bus.snapshotReplay('summary')?.replayProjectionWatermark,
    ).toBeUndefined();
    expect(bus.snapshotReplay()?.replayProjectionWatermark).toBe(2);
    bus.resetReplay();
    expect(bus.snapshotReplay()?.replayProjectionWatermark).toBe(2);
    bus.close();
  });

  // 【補足】summary モードで投影（要約）済みのイベントを seedReplayEvents() で再投入すると、
  // 同じバスでも別のバス（別エポック）でも「未検証」として境界（watermark）が
  // シードの最後の id まで進むことを検証する。シード後に full で publish した分は境界を進めない。
  it('treats reseeded events as unverified even in a new epoch', () => {
    const source = new EventBus(10, 10, new TurnBoundaryCompactionEngine());
    source.setEventDetailMode('summary');
    const projected = source.publish({
      type: 'text',
      data: 'projected source',
    })!;
    // 【補足】分割代入（destructuring）で id と v を取り除き、残りを input にする
    // （seedReplayEvents は id/v 抜きの入力を受け取るため）。`_` 接頭辞は未使用変数の lint 回避。
    const { id: _id, v: _version, ...input } = projected;
    source.resetReplay();
    expect(source.seedReplayEvents([input])[0]?.id).toBe(2);
    expect(source.snapshotReplay()?.replayProjectionWatermark).toBe(2);
    source.seedReplayEvents([]);
    expect(source.snapshotReplay()?.replayProjectionWatermark).toBe(2);
    const target = new EventBus(10, 10, new TurnBoundaryCompactionEngine());
    expect(target.epoch).not.toBe(source.epoch);
    target.seedReplayEvents([input]);
    expect(target.snapshotReplay()?.replayProjectionWatermark).toBe(1);
    expect(target.publish({ type: 'text', data: 'full suffix' })?.id).toBe(2);
    expect(target.snapshotReplay()?.replayProjectionWatermark).toBe(1);
    source.close();
    target.close();
  });

  // 【補足】最初のイベントが summary モードで除外された場合でも id を割り当てず（lastEventId は 0 のまま）、
  // 境界 0 を報告すること、summary 読み出しでは境界プロパティ自体が無いことを検証する。
  it('reports the boundary before the first event without allocating an ID', () => {
    const bus = new EventBus(10, 10, new TurnBoundaryCompactionEngine());
    bus.setEventDetailMode('summary');
    expect(
      bus.publish({
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'filtered child' },
            _meta: { parentToolCallId: 'parent' },
          },
        },
      }),
    ).toBeUndefined();
    expect(bus.snapshotReplay()).toMatchObject({
      lastEventId: 0,
      replayProjectionWatermark: 0,
    });
    expect(bus.snapshotReplay('summary')).not.toHaveProperty(
      'replayProjectionWatermark',
    );
    expect(bus.publish({ type: 'text', data: 'root' })?.id).toBe(1);
    bus.close();
  });

  // 【補足】full モードの通常シードも「未検証」扱いで境界がシードの最終 id まで進み、
  // resetReplay() をまたいでも境界が維持されることを検証する。
  it('marks ordinary full seeds unverified across resets', () => {
    const bus = new EventBus(10, 10, new TurnBoundaryCompactionEngine());
    bus.seedReplayEvents([{ type: 'text', data: 'full history' }]);
    expect(bus.snapshotReplay()?.replayProjectionWatermark).toBe(1);
    bus.resetReplay();
    expect(bus.snapshotReplay()?.replayProjectionWatermark).toBe(1);
    bus.seedReplayEvents([{ type: 'text', data: 'next history' }]);
    expect(bus.snapshotReplay()?.replayProjectionWatermark).toBe(2);
    bus.close();
  });

  // 【補足】close() 済みのバスへの publish は正常な no-op（undefined を返すだけ）であり、
  // degraded を立てたり onCompactionError を呼んだりしないことを検証する（シャットダウン時の競合対策）。
  it('does not degrade an ordinary closed-bus publication', () => {
    const onCompactionError = vi.fn();
    const bus = new EventBus(10, 10, new TurnBoundaryCompactionEngine(), {
      onCompactionError,
    });
    bus.close();
    expect(bus.publish({ type: 'text', data: 'closed' })).toBeUndefined();
    expect(bus.lastEventId).toBe(0);
    expect(bus.snapshotReplay()?.degraded).toBeUndefined();
    expect(onCompactionError).not.toHaveBeenCalled();
  });

  // 【補足】JSON 化できない値（BigInt の `1n`）を含むイベントは拒否され、id を消費せず、
  // スナップショットが degraded になり、onCompactionError は最初の 1 回だけ呼ばれることを検証する。
  // 次の正常な publish は欠番なく id 2 を得る。
  it('marks rejected publication degraded without consuming an ID', () => {
    const onCompactionError = vi.fn();
    const bus = new EventBus(10, 10, new TurnBoundaryCompactionEngine(), {
      onCompactionError,
    });
    bus.publish({ type: 'text', data: 'retained' });
    expect(bus.publish({ type: 'text', data: 1n })).toBeUndefined();
    expect(bus.publish({ type: 'text', data: 2n })).toBeUndefined();
    expect(bus.snapshotReplay()).toMatchObject({
      lastEventId: 1,
      degraded: true,
      replayProjectionWatermark: 0,
    });
    expect(onCompactionError).toHaveBeenCalledTimes(1);
    expect(bus.publish({ type: 'text', data: 'next' })?.id).toBe(2);
    bus.close();
  });

  // 【補足】resetReplay() が圧縮エンジンの再送ウィンドウを空にしつつ id の通番は維持し、
  // その後のシード・publish が続きの id で正常に動くことを検証する。
  // `session_rewound`（巻き戻し通知）はライブ購読者・リングには届くが、
  // 圧縮スナップショット（compactedTurns / liveJournal）には残らないことも確認している。
  it('clears stale replay and keeps the compaction engine usable', async () => {
    const bus = new EventBus(10, 10, new TurnBoundaryCompactionEngine());
    bus.seedReplayEvents([{ type: 'old', data: { text: 'deleted' } }]);
    expect(bus.snapshotReplay()?.compactedTurns).toHaveLength(1);
    bus.resetReplay();
    expect(bus.snapshotReplay()?.compactedTurns).toEqual([]);
    expect(bus.lastEventId).toBe(1);
    bus.seedReplayEvents([{ type: 'new', data: { text: 'retained' } }]);
    expect(bus.snapshotReplay()?.compactedTurns).toMatchObject([
      { id: 2, type: 'new', data: { text: 'retained' } },
    ]);
    const rewind = bus.publish({
      type: 'session_rewound',
      data: { replay: [] },
    });
    expect(rewind?.id).toBe(3);
    expect(await collect(bus.subscribe({ lastEventId: 2 }), 1)).toEqual([
      rewind,
    ]);
    const snapshot = bus.snapshotReplay()!;
    expect(
      [...snapshot.compactedTurns, ...snapshot.liveJournal].some(
        (event) => event.type === 'session_rewound',
      ),
    ).toBe(false);
    bus.resetReplay();
    expect(bus.snapshotReplay()?.compactedTurns).toEqual([]);
    expect(bus.snapshotReplay()?.liveJournal).toEqual([]);
    expect(bus.lastEventId).toBe(3);
    bus.close();
  });

  // 【補足】EventBus は警告・追い出し時に process.stderr.write へ診断ログを書くので、
  // テスト出力を汚さないようモックし、かつ書き込み内容をアサーションできるようにする。
  // afterEach の restoreAllMocks() で各テスト後に元へ戻す（JSON.stringify のスパイ等も含む）。
  // 【補足】beforeEach は describe 内の位置に関係なく、この describe 配下の全テスト（前に書かれたものも含む）に適用される。
  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】available_commands_update（利用可能なコマンド/スキル一覧）の保持方針を検証する。
  // - ライブ購読者には publish したオブジェクトそのもの（スキル本文 availableSkillDetails 入り）が届く。
  // - 圧縮エンジンのジャーナルにはスキル詳細を省いた軽量版が入る（メモリ節約）。
  // - 再送時は「最新の」コマンド一覧だけ完全版に差し戻され、古い方（old body）は軽量版のまま。
  // - availableCommandsSnapshotBytes は最新完全版のバイト数で、close() で 0 に戻る。
  // 再送の 3 件目の id が undefined なのは末尾の replay_complete（合成フレーム）のため。
  it('retains only the latest skill body while preserving live frames and replay IDs', async () => {
    const engine = new TurnBoundaryCompactionEngine();
    const bus = new EventBus(100, undefined, engine);
    const live = bus.subscribe()[Symbol.asyncIterator]();
    const makeUpdate = (body: string) => ({
      type: 'session_update',
      data: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'skill', description: 'A skill' }],
          _meta: {
            availableSkills: ['skill'],
            availableSkillDetails: [{ name: 'skill', body }],
          },
        },
      },
    });
    const first = bus.publish(makeUpdate('old body'))!;
    expect((await live.next()).value).toBe(first);
    const second = bus.publish(makeUpdate('new body'))!;
    expect((await live.next()).value).toBe(second);
    const retained = engine.snapshot().liveJournal;
    expect(JSON.stringify(retained)).not.toContain('availableSkillDetails');
    expect(retained.map((event) => event.id)).toEqual([1, 2]);
    const replay = await collect(bus.subscribe({ lastEventId: 0 }), 3);
    expect(replay.map((event) => event.id)).toEqual([1, 2, undefined]);
    expect(JSON.stringify(replay[0])).not.toContain('old body');
    expect(replay[1]).toBe(second);
    expect(bus.snapshotReplay()?.liveJournal[1]).toBe(second);
    expect(bus.liveJournalSnapshot()?.[1]).toBe(second);
    expect(bus.retentionSnapshot().availableCommandsSnapshotBytes).toBe(
      Buffer.byteLength(JSON.stringify(second)),
    );
    expect(first.data).toEqual(makeUpdate('old body').data);
    await live.return?.();
    bus.close();
    expect(bus.retentionSnapshot()).toMatchObject({
      ringCount: 0,
      ringBytes: 0,
      availableCommandsSnapshotBytes: 0,
    });
  });

  // 【補足】seedReplayEvents() でもコマンド一覧（update でくるまない平坦な形）の軽量化が働き、
  // 最新分だけ完全版として保持されること、シードはリングに入らない（ringCount 0）こと、
  // resetReplay() で最新完全版も破棄されることを検証する。
  it('projects seeded flat command snapshots and clears the latest full snapshot on reset', () => {
    const engine = new TurnBoundaryCompactionEngine();
    const bus = new EventBus(100, undefined, engine);
    const seeded = bus.seedReplayEvents(
      ['old', 'new'].map((body) => ({
        type: 'session_update',
        data: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
          _meta: { availableSkillDetails: [{ name: 'skill', body }] },
        },
      })),
    );
    expect(JSON.stringify(engine.snapshot())).not.toContain(
      'availableSkillDetails',
    );
    expect(bus.snapshotReplay()?.compactedTurns[1]).toBe(seeded[1]);
    expect(
      JSON.stringify(bus.snapshotReplay()?.compactedTurns[0]),
    ).not.toContain('old');
    expect(bus.retentionSnapshot().ringCount).toBe(0);
    expect(bus.retentionSnapshot().availableCommandsSnapshotBytes).toBe(
      Buffer.byteLength(JSON.stringify(seeded[1])),
    );
    bus.resetReplay();
    expect(bus.retentionSnapshot().availableCommandsSnapshotBytes).toBe(0);
    expect(bus.snapshotReplay()?.compactedTurns).toEqual([]);
    bus.close();
  });

  // 【補足】性能面の回帰テスト。コマンド一覧以外の通常履歴をシードする際、コマンドスナップショットの
  // バイト計測のために JSON.stringify を呼ばないこと（大きな履歴で無駄な直列化をしない）を
  // vi.spyOn(JSON, 'stringify') で確認する。
  it('does not serialize ordinary history for command snapshot accounting', () => {
    const bus = new EventBus();
    const history = Array.from({ length: 200 }, () => ({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'x'.repeat(4096) },
        },
      },
    }));
    const stringify = vi.spyOn(JSON, 'stringify');
    const seeded = bus.seedReplayEvents(history);
    expect(stringify).not.toHaveBeenCalled();
    expect(seeded).toHaveLength(200);
    expect(bus.retentionSnapshot().availableCommandsSnapshotBytes).toBe(0);
    bus.close();
  });

  // 【補足】スキル詳細を含まない新しいコマンド一覧が来たら、以前の完全版（private body）を破棄し、
  // 再送スナップショットにも残らないことを検証する（古い本文の漏えい・メモリ保持の防止）。
  it('replaces full skill details with an empty command update', () => {
    const bus = new EventBus(10, undefined, new TurnBoundaryCompactionEngine());
    bus.publish({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
          _meta: { availableSkillDetails: [{ body: 'private body' }] },
        },
      },
    });
    bus.publish({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
        },
      },
    });
    expect(bus.retentionSnapshot().availableCommandsSnapshotBytes).toBe(0);
    expect(JSON.stringify(bus.snapshotReplay())).not.toContain('private body');
    bus.close();
  });

  // 【補足】リングのバイト上限（maxRingBytes）を検証する。
  // 1. 上限 500 バイトを超えないよう古いイベントが追い出され、追い出し件数・バイト数の統計が合計と一致する。
  //    （'你好' はマルチバイト文字で、文字数ではなく UTF-8 バイト数で数えていることも確認できる）
  // 2. 追い出された位置から再開すると先頭に ring_evicted の再同期フレームが届く。
  // 3. リング内の位置から再開すると残っている分 + replay_complete が届く。
  // 4. 追い出し統計は「生涯累計」で、resetReplay() やシードでは巻き戻らない。
  it('bounds retained bytes and preserves eviction and replay watermarks', async () => {
    const bus = new EventBus(100, undefined, undefined, { maxRingBytes: 500 });
    const events = Array.from(
      { length: 20 },
      () => bus.publish({ type: 'text', data: { text: '你好'.repeat(20) } })!,
    );
    const state = bus.retentionSnapshot();
    expect(state.ringBytes).toBeLessThanOrEqual(500);
    expect(state.ringCount).toBeLessThan(20);
    expect(state.evictedEvents).toBe(20 - state.ringCount);
    expect(state.evictedBytes + state.ringBytes).toBe(
      events.reduce(
        (sum, event) => sum + Buffer.byteLength(JSON.stringify(event)),
        0,
      ),
    );
    const stale = await collect(bus.subscribe({ lastEventId: 0 }), 1);
    expect(stale[0].data).toEqual({
      reason: 'ring_evicted',
      lastDeliveredId: 0,
      earliestAvailableId: state.earliestEventId,
    });
    const current = await collect(
      bus.subscribe({ lastEventId: state.earliestEventId! - 1 }),
      state.ringCount + 1,
    );
    expect(current.slice(0, -1).map((event) => event.id)).toEqual(
      events.slice(-state.ringCount).map((event) => event.id),
    );
    expect(current.at(-1)?.type).toBe('replay_complete');
    const lifetimeEvictions = {
      evictedEvents: state.evictedEvents,
      evictedBytes: state.evictedBytes,
    };
    bus.resetReplay();
    expect(bus.retentionSnapshot().ringBytes).toBe(0);
    expect(bus.retentionSnapshot()).toMatchObject(lifetimeEvictions);
    bus.seedReplayEvents([{ type: 'text', data: 'seeded history' }]);
    expect(bus.retentionSnapshot()).toMatchObject(lifetimeEvictions);
    bus.close();
  });

  // 【補足】バイト上限を単独で超える巨大イベントでも、最新の 1 件はリングに残す（最新イベントは
  // 必ず再送できるようにする）。次のイベントが来たら古い巨大イベントが追い出されることを検証する。
  it('retains a single oversized event until a newer event replaces it', () => {
    const bus = new EventBus(100, undefined, undefined, { maxRingBytes: 100 });
    bus.publish({ type: 'large', data: 'x'.repeat(1000) });
    expect(bus.retentionSnapshot().ringCount).toBe(1);
    expect(bus.retentionSnapshot().ringBytes).toBeGreaterThan(100);
    bus.publish({ type: 'small', data: 1 });
    expect(bus.retentionSnapshot()).toMatchObject({
      ringCount: 1,
      earliestEventId: 2,
    });
    expect(bus.retentionSnapshot().ringBytes).toBeLessThanOrEqual(100);
    bus.close();
  });

  // 【補足】最新コマンド一覧の完全版のバイト数もリング予算（maxRingBytes）に計上されることを検証する。
  // 100 回更新しても常に 2000 バイト以内に収まり、再送には最新（body-99）の完全版が 1 つだけ含まれる。
  it('counts the latest full command snapshot against the ring budget', () => {
    const bus = new EventBus(
      1000,
      undefined,
      new TurnBoundaryCompactionEngine(),
      { maxRingBytes: 2000 },
    );
    for (let i = 0; i < 100; i++) {
      bus.publish({
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [],
            _meta: {
              availableSkillDetails: [{ body: `body-${i}`.repeat(180) }],
            },
          },
        },
      });
      expect(bus.retentionSnapshot().ringBytes).toBeLessThanOrEqual(2000);
    }
    for (let i = 0; i < 4; i++) {
      bus.publish({ type: 'text', data: { text: 'x'.repeat(350) } });
    }
    expect(bus.retentionSnapshot().ringCount).toBe(1);
    const replay = JSON.stringify(bus.snapshotReplay());
    expect(replay.match(/availableSkillDetails/g)).toHaveLength(1);
    expect(replay).toContain('body-99');
    expect(replay).not.toContain('body-98');
    bus.close();
  });

  // 【補足】コマンド一覧の完全版だけで予算を超える場合、リングは最新の 1 件だけを保持する
  // （1 件ルールにより 0 件にはしない）ことを検証する。
  it('retains at most one ring event when the full command snapshot exceeds the budget', () => {
    const bus = new EventBus(100, undefined, undefined, { maxRingBytes: 2000 });
    bus.publish({ type: 'text', data: 'before snapshot' });
    bus.publish({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
          _meta: { availableSkillDetails: [{ body: 'x'.repeat(3000) }] },
        },
      },
    });
    expect(bus.retentionSnapshot()).toMatchObject({
      ringCount: 1,
      earliestEventId: 2,
    });
    expect(
      bus.retentionSnapshot().availableCommandsSnapshotBytes,
    ).toBeGreaterThan(2000);
    bus.publish({ type: 'text', data: 'after snapshot' });
    expect(bus.retentionSnapshot()).toMatchObject({
      ringCount: 1,
      earliestEventId: 3,
    });
    expect(bus.retentionSnapshot().ringBytes).toBeGreaterThan(2000);
    bus.close();
  });

  // 【補足】it.each は引数ごとに同じテストを繰り返すパラメタライズドテスト（JUnit の @ParameterizedTest 相当）。
  // 0・負数・小数・NaN・Infinity・上限（256 MiB）超えの maxRingBytes はコンストラクタで例外になることを検証する。
  // エラーメッセージに CLI 設定名 'eventRingMaxBytes' が含まれることも確認している。
  it.each([0, -1, 1.5, NaN, Infinity, 256 * 1024 * 1024 + 1])(
    'rejects invalid ring byte limit %s',
    (maxRingBytes) => {
      expect(
        () => new EventBus(10, undefined, undefined, { maxRingBytes }),
      ).toThrow('eventRingMaxBytes');
    },
  );

  // 【補足】イベントの投影（コマンド一覧判定など）中に例外が出た場合、そのイベントを拒否し、
  // id を消費せず、リングの保持状態も変えず、degraded だけを立てることを検証する（never-throws 契約）。
  // `update` ゲッターが例外を投げるオブジェクトを使うが、列挙不可（enumerable: false が既定）なので
  // JSON.stringify は '{}' になり、シリアライズゲートは通過する点がミソ。
  it('rejects projection failures without consuming IDs or changing retention', () => {
    const bus = new EventBus(10, undefined, new TurnBoundaryCompactionEngine());
    const first = bus.publish({ type: 'text', data: 'retained' });
    const before = bus.retentionSnapshot();
    const data = {};
    Object.defineProperty(data, 'update', {
      get: () => {
        throw new Error('projection failed');
      },
    });
    expect(JSON.stringify(data)).toBe('{}');
    expect(bus.publish({ type: 'session_update', data })).toBeUndefined();
    expect(bus.snapshotReplay()?.degraded).toBe(true);
    expect(bus.retentionSnapshot()).toEqual(before);
    expect(bus.lastEventId).toBe(first?.id);
    expect(bus.publish({ type: 'text', data: 'next' })?.id).toBe(2);
    bus.close();
  });

  // 【補足】シード時に投影が例外を投げても seedReplayEvents() は例外を外に出さず、degraded を立て、
  // 途中まで作った完全版スナップショットを保持しないことを検証する。
  it('handles seeded projection failures as degraded replay without retaining partial full snapshots', () => {
    const bus = new EventBus(10, undefined, new TurnBoundaryCompactionEngine());
    const data = {};
    Object.defineProperty(data, 'update', {
      get: () => {
        throw new Error('seed projection failed');
      },
    });
    expect(() =>
      bus.seedReplayEvents([{ type: 'session_update', data }]),
    ).not.toThrow();
    expect(bus.snapshotReplay()?.degraded).toBe(true);
    expect(bus.retentionSnapshot()).toMatchObject({
      ringCount: 0,
      ringBytes: 0,
    });
    bus.close();
  });

  // 【補足】最も基本的な契約: id は 1 から単調増加、v は EVENT_SCHEMA_VERSION、lastEventId は最新 id。
  it('assigns monotonic ids and the right schema version', () => {
    const bus = new EventBus();
    const a = bus.publish({ type: 'foo', data: 1 });
    const b = bus.publish({ type: 'foo', data: 2 });
    expect(a?.id).toBe(1);
    expect(b?.id).toBe(2);
    expect(a?.v).toBe(EVENT_SCHEMA_VERSION);
    expect(bus.lastEventId).toBe(2);
  });

  // 【補足】summary モードの投影（replay-summary.ts の summarizeReplayEvent）が、リング保持・
  // 購読者への配信（fanout）より「前に」行われることを検証する。
  // - サブエージェント（parentToolCallId 付き）の思考チャンクや使用量だけのチャンクは除外され、id を消費しない。
  // - サブエージェントの完了（task_execution）は toolCalls 等の詳細を落とし、トークン数や
  //   executionSummary だけを残した要約版がライブ・再送の両方に届く。
  // - full に戻すと同じイベントがそのまま id 2 で配信される。
  it('projects before ring retention and fanout without consuming filtered IDs', async () => {
    const bus = new EventBus();
    const iter = bus.subscribe()[Symbol.asyncIterator]();
    bus.setEventDetailMode('summary');
    const nested = {
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'private detail' },
          _meta: { parentToolCallId: 'agent-1' },
        },
      },
    };
    expect(bus.publish(nested)).toBeUndefined();
    const childUsage = {
      ...nested,
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            parentToolCallId: 'agent-1',
            usage: { inputTokens: 10, outputTokens: 2 },
          },
        },
      },
    };
    expect(bus.publish(childUsage)).toBeUndefined();
    expect(bus.lastEventId).toBe(0);
    const result = bus.publish({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'agent-1',
          status: 'completed',
          rawOutput: {
            type: 'task_execution',
            toolCalls: ['detail'],
            taskPrompt: 'prompt',
            result: 'answer',
            tokenCount: 2,
            executionSummary: { inputTokens: 10, outputTokens: 2 },
          },
        },
      },
    });
    expect(result?.id).toBe(1);
    expect(result).toHaveProperty('data.update.rawOutput.executionSummary', {
      inputTokens: 10,
      outputTokens: 2,
    });
    expect(result).toHaveProperty('data.update.rawOutput.tokenCount', 2);
    expect((await iter.next()).value).toEqual(result);
    expect(JSON.stringify(result)).not.toContain('toolCalls');
    bus.setEventDetailMode('full');
    expect(bus.publish(nested)?.id).toBe(2);
    expect((await iter.next()).value?.data).toEqual(nested.data);
    const replay = await collect(bus.subscribe({ lastEventId: 0 }), 3);
    expect(replay.slice(0, 2).map((e) => e.id)).toEqual([1, 2]);
    expect(replay[0]).toEqual(result);
    expect(replay[2]?.type).toBe('replay_complete');
    await iter.return?.();
    bus.close();
  });

  // 【補足】購読者キューのバイト上限 maxQueuedBytes に 0・無限大・安全な整数の範囲外を渡すと
  // TypeError になることを検証する（不正設定で上限が実質無効になるのを防ぐ）。
  it('rejects invalid maxQueuedBytes options', () => {
    expect(
      () => new EventBus(100, undefined, undefined, { maxQueuedBytes: 0 }),
    ).toThrow(TypeError);
    expect(
      () =>
        new EventBus(100, undefined, undefined, {
          maxQueuedBytes: Number.POSITIVE_INFINITY,
        }),
    ).toThrow(TypeError);
    expect(
      () =>
        new EventBus(100, undefined, undefined, {
          maxQueuedBytes: Number.MAX_SAFE_INTEGER + 1,
        }),
    ).toThrow(TypeError);
  });

  // 【補足】publish 時に _meta.serverTimestamp（サーバー側の時刻）が付与され、既存の _meta の他の
  // キー（source）は保持されることを検証する。時刻は publish 前後の Date.now() の範囲内であること。
  it('stamps published events with serverTimestamp metadata', () => {
    const bus = new EventBus();
    const before = Date.now();
    const event = bus.publish({
      type: 'foo',
      data: 1,
      _meta: { source: 'test' },
    });
    const after = Date.now();

    expect(event?._meta?.['source']).toBe('test');
    expect(event?._meta?.['serverTimestamp']).toBeGreaterThanOrEqual(before);
    expect(event?._meta?.['serverTimestamp']).toBeLessThanOrEqual(after);
  });

  // 【補足】呼び出し元が既に serverTimestamp を指定していれば上書きしないことを検証する
  // （履歴の再投入などで元の時刻を保つため。以降のテストもこれを使って JSON サイズを固定している）。
  it('preserves an existing serverTimestamp when publishing', () => {
    const bus = new EventBus();
    const event = bus.publish({
      type: 'foo',
      data: 1,
      _meta: { serverTimestamp: 123 },
    });

    expect(event?._meta?.['serverTimestamp']).toBe(123);
  });

  // 【補足】lastEventId 無しで購読した場合はライブのみ（再送なし）で、購読後の publish が
  // 順番どおり、promptId も保ったまま届くことを検証する。
  it('delivers live publishes to a subscriber', async () => {
    const bus = new EventBus();
    const abort = new AbortController();
    const iter = bus.subscribe({ signal: abort.signal });

    // Need to start consuming before publishing so the subscriber is
    // registered in the loop below.
    // 日本語訳: 下のループで購読者が登録されるよう、publish の前に受信を開始しておく必要がある。
    // 【補足】【注意: 実装との差異】EventBus.subscribe() の登録は同期的で、戻った時点で既に登録済み
    // （eventBus.ts の subscribe() の doc コメント参照）。setTimeout は登録のためではなく、
    // collect() が await し始めた後に publish して「待機中の利用者へ直接届く」経路を通すためと読める。
    setTimeout(() => {
      bus.publish({ type: 'foo', data: 'a', promptId: 'prompt-live' });
      bus.publish({ type: 'foo', data: 'b' });
    }, 5);

    const events = await collect(iter, 2);
    expect(events.map((e) => e.data)).toEqual(['a', 'b']);
    expect(events.map((e) => e.promptId)).toEqual(['prompt-live', undefined]);
    abort.abort();
  });

  // 【補足】再接続（Last-Event-ID 相当の lastEventId: 1）で、それより新しい id 2・3 だけが
  // リングから再送されることを検証する。
  it('replays events newer than lastEventId from the ring', async () => {
    const bus = new EventBus();
    bus.publish({ type: 'foo', data: 'a', promptId: 'prompt-a' });
    bus.publish({ type: 'foo', data: 'b', promptId: 'prompt-b' });
    bus.publish({ type: 'foo', data: 'c', promptId: 'prompt-c' });

    const abort = new AbortController();
    const iter = bus.subscribe({ lastEventId: 1, signal: abort.signal });
    const events = await collect(iter, 2);
    expect(events.map((e) => e.id)).toEqual([2, 3]);
    expect(events.map((e) => e.data)).toEqual(['b', 'c']);
    expect(events.map((e) => e.promptId)).toEqual(['prompt-b', 'prompt-c']);
    abort.abort();
  });

  // 【補足】再送 → replay_complete（番兵 / sentinel）→ ライブの順序を検証する。
  it('replay + live: new events follow the replay tail (with replay_complete sentinel)', async () => {
    const bus = new EventBus();
    bus.publish({ type: 'foo', data: 'a' });
    bus.publish({ type: 'foo', data: 'b' });

    const abort = new AbortController();
    const iter = bus.subscribe({ lastEventId: 0, signal: abort.signal });

    setTimeout(() => bus.publish({ type: 'foo', data: 'c' }), 5);

    // The replay loop drains the ring, emits a `replay_complete`
    // sentinel (id-less, lets consumers drop catch-up indicators), and
    // then live events flow. Sentinel goes AFTER the ring tail so the
    // consumer sees historical frames first, then the "you're live now"
    // signal, then live events.
    //
    // 日本語
    // 再送ループはリングを吐き出し、`replay_complete` 番兵（id 無し。利用者が「追いつき中」表示を
    // 消すのに使う）を出し、その後ライブイベントが流れる。番兵はリング末尾の「後」に置くので、
    // 利用者は過去のフレーム → 「ここからライブ」の合図 → ライブイベントの順に受け取る。
    const events = await collect(iter, 4);
    expect(events.map((e) => e.type)).toEqual([
      'foo',
      'foo',
      'replay_complete',
      'foo',
    ]);
    expect(events.map((e) => e.data)).toEqual([
      'a',
      'b',
      // D4: canonical `lastReplayedEventId` + deprecated `lastEventId` alias.
      // 日本語訳: D4: 正式名の `lastReplayedEventId` と、非推奨の別名 `lastEventId` の両方を持つ。
      expect.objectContaining({
        lastReplayedEventId: 2,
        lastEventId: 2,
        replayedCount: 2,
      }),
      'c',
    ]);
    abort.abort();
  });

  // 【補足】1 回の publish が複数の購読者すべてに同じ順序で届く（ファンアウト）ことを検証する。
  it('fan-outs to multiple subscribers in parallel', async () => {
    const bus = new EventBus();
    const aborts = [new AbortController(), new AbortController()];
    const it1 = bus.subscribe({ signal: aborts[0].signal });
    const it2 = bus.subscribe({ signal: aborts[1].signal });

    setTimeout(() => {
      bus.publish({ type: 'foo', data: 1 });
      bus.publish({ type: 'foo', data: 2 });
    }, 5);

    const [a, b] = await Promise.all([collect(it1, 2), collect(it2, 2)]);
    expect(a.map((e) => e.data)).toEqual([1, 2]);
    expect(b.map((e) => e.data)).toEqual([1, 2]);
    aborts.forEach((c) => c.abort());
  });

  // 【補足】件数上限（maxQueued）による遅い購読者の追い出しを検証する。警告 → 追い出しの順で
  // フレームが届き、client_evicted の data に理由・キュー状況が入り（件数超過なので eventBytes は無し）、
  // stderr に診断ログが出て、購読者数が 0 になることを確認する。
  it('evicts a slow subscriber when its queue overflows (warning precedes eviction)', async () => {
    const bus = new EventBus();
    const abort = new AbortController();
    const iter = bus.subscribe({ maxQueued: 2, signal: abort.signal });

    // Publish 3 events without draining the iterator. Queue cap is 2;
    // event 2 fills the queue to 100% (above the 75% warn threshold),
    // so the bus force-pushes a `slow_client_warning`; event 3 then
    // trips the eviction path and appends a `client_evicted`
    // terminal frame.
    //
    // 日本語
    // イテレーターを消化せずに 3 件 publish する。キュー上限は 2。2 件目でキューが 100%
    // （警告閾値 75% 超え）になるので、バスは `slow_client_warning` を強制投入する。3 件目で
    // 追い出し経路に入り、終端フレーム `client_evicted` が追加される。
    bus.publish({ type: 'foo', data: 1 });
    bus.publish({ type: 'foo', data: 2 });
    bus.publish({ type: 'foo', data: 3 });

    const collected: BridgeEvent[] = [];
    for await (const e of iter) {
      collected.push(e);
    }
    expect(collected).toHaveLength(4);
    expect(collected[0]?.data).toBe(1);
    expect(collected[1]?.data).toBe(2);
    expect(collected[2]?.type).toBe('slow_client_warning');
    expect(collected[3]?.type).toBe('client_evicted');
    expect(collected[3]?.data).toMatchObject({
      reason: 'queue_overflow',
      queueSize: 2,
      maxQueued: 2,
      maxQueuedBytes: DEFAULT_MAX_QUEUED_BYTES,
    });
    expect(
      (collected[3]?.data as { queuedBytes?: number }).queuedBytes,
    ).toBeGreaterThan(0);
    expect(
      (collected[3]?.data as { eventBytes?: number }).eventBytes,
    ).toBeUndefined();
    expect(process.stderr.write).toHaveBeenCalledWith(
      expect.stringContaining(
        'qwen serve: EventBus subscriber evicted {"reason":"queue_overflow"',
      ),
    );
    expect(bus.subscriberCount).toBe(0);
    abort.abort();
  });

  // 【補足】subscribe() の onSubscriberDiagnostic コールバックを指定し true を返した場合、
  // 警告・追い出しの診断はコールバックへ送られ（引き金になったイベントの type と JSON バイト数付き）、
  // 従来の stderr ログは二重に出ないことを検証する。triggerEventBytes は TextEncoder で数えた
  // UTF-8 バイト数と一致すること。
  it('routes contextual subscriber diagnostics without duplicating legacy stderr', async () => {
    const bus = new EventBus();
    const diagnostics: EventBusSubscriberDiagnostic[] = [];
    const iter = bus.subscribe({
      maxQueued: 2,
      onSubscriberDiagnostic: (diagnostic) => {
        diagnostics.push(diagnostic);
        return true;
      },
    });

    bus.publish({ type: 'first', data: 1 });
    const thresholdEvent = bus.publish({
      type: 'threshold-crossing',
      data: 2,
    });
    const overflowingEvent = bus.publish({ type: 'overflowing', data: 3 });
    const thresholdJson = JSON.stringify(thresholdEvent);
    const overflowingJson = JSON.stringify(overflowingEvent);
    if (!thresholdJson || !overflowingJson) {
      throw new Error('Expected serializable published events');
    }

    for await (const _event of iter) {
      // Drain the terminal subscription.
      // 日本語訳: 終端済み（追い出し済み）の購読を最後まで読み切る。
    }
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0]).toMatchObject({
      type: 'slow_client_warning',
      data: {
        triggerEventType: 'threshold-crossing',
        triggerEventBytes: expect.any(Number),
      },
    });
    expect(diagnostics[1]).toMatchObject({
      type: 'client_evicted',
      data: {
        reason: 'queue_overflow',
        triggerEventType: 'overflowing',
        triggerEventBytes: expect.any(Number),
      },
    });
    expect(diagnostics[0]?.data.triggerEventBytes).toBe(
      new TextEncoder().encode(thresholdJson).byteLength,
    );
    expect(diagnostics[1]?.data.triggerEventBytes).toBe(
      new TextEncoder().encode(overflowingJson).byteLength,
    );
    expect(process.stderr.write).not.toHaveBeenCalledWith(
      expect.stringContaining('EventBus slow_client_warning'),
    );
    expect(process.stderr.write).not.toHaveBeenCalledWith(
      expect.stringContaining('EventBus subscriber evicted'),
    );
  });

  // 【補足】診断コールバックが false を返す（未処理）または例外を投げた場合は、従来どおり stderr に
  // ログを出し、publish() 自体は例外を投げないこと（never-throws 契約）を検証する。
  it.each([
    ['returns false', () => false],
    [
      'throws',
      () => {
        throw new Error('diagnostic sink failed');
      },
    ],
  ])('preserves legacy stderr when the diagnostic callback %s', (_name, cb) => {
    const bus = new EventBus();
    bus.subscribe({ maxQueued: 1, onSubscriberDiagnostic: cb });

    expect(() => {
      bus.publish({ type: 'threshold', data: 1 });
      bus.publish({ type: 'overflow', data: 2 });
    }).not.toThrow();
    expect(process.stderr.write).toHaveBeenCalledWith(
      expect.stringContaining('EventBus slow_client_warning'),
    );
    expect(process.stderr.write).toHaveBeenCalledWith(
      expect.stringContaining('EventBus subscriber evicted'),
    );
  });

  // 【補足】1 回の滞留エピソードにつき警告は 1 回だけ（warned フラグでラッチ）であることを検証する。
  // 何度も警告を送るとそれ自体がキューを圧迫するため。
  it('emits slow_client_warning exactly once per overflow episode', async () => {
    // Queue size 8; warn threshold = 75% = 6. Push to 6 → warning
    // fires; push to 7 → no additional warning (sub.warned latched).
    // 日本語訳: キューサイズ 8、警告閾値 = 75% = 6。6 件目で警告が出て、7 件目では追加の警告は
    // 出ない（sub.warned がラッチされている）。
    const bus = new EventBus();
    const abort = new AbortController();
    const iter = bus.subscribe({ maxQueued: 8, signal: abort.signal });

    for (let i = 1; i <= 7; i++) bus.publish({ type: 'foo', data: i });

    const collected: BridgeEvent[] = [];
    // Drain 8 items (7 publishes + 1 warning).
    // 日本語訳: 8 件（publish 7 件 + 警告 1 件）を取り出す。
    for (let i = 0; i < 8; i++) {
      const { value, done } = await iter[Symbol.asyncIterator]().next();
      if (done) break;
      collected.push(value);
    }
    const warnings = collected.filter((e) => e.type === 'slow_client_warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.data).toMatchObject({
      maxQueued: 8,
      threshold: 'frames',
    });
    expect(process.stderr.write).toHaveBeenCalledWith(
      expect.stringContaining(
        'qwen serve: EventBus slow_client_warning {"queueSize":6,"maxQueued":8',
      ),
    );
    abort.abort();
  });

  // 【補足】件数（4 の 75% = 3）とバイト数（1200 の 75% = 900）の両方の警告閾値を同時に超えた場合、
  // threshold が 'frames_and_bytes' になることを検証する。serverTimestamp を固定して JSON サイズを安定させている。
  it('reports frames_and_bytes when both warning thresholds are crossed', async () => {
    const bus = new EventBus(100, undefined, undefined, {
      maxQueuedBytes: 1200,
    });
    const abort = new AbortController();
    const iter = bus.subscribe({ maxQueued: 4, signal: abort.signal });

    for (let i = 1; i <= 3; i++) {
      bus.publish({
        type: 'foo',
        data: 'x'.repeat(300),
        _meta: { serverTimestamp: i },
      });
    }

    const collected: BridgeEvent[] = [];
    const it = iter[Symbol.asyncIterator]();
    for (let i = 0; i < 4; i++) collected.push((await it.next()).value);

    const warning = collected.find((e) => e.type === 'slow_client_warning');
    expect(warning?.data).toMatchObject({
      queueSize: 3,
      maxQueued: 4,
      maxQueuedBytes: 1200,
      threshold: 'frames_and_bytes',
      lastEventId: 3,
    });
    expect(
      (warning?.data as { queuedBytes?: number }).queuedBytes,
    ).toBeGreaterThanOrEqual(900);
    abort.abort();
  });

  // 【補足】合成フレーム（警告・追い出し）は id を持たず、通番を消費しないことを検証する。
  // 消費すると他の健全な購読者に欠番が見え、再開ロジックがリング追い出しと誤認するため。
  it('slow_client_warning frame has no id (synthetic, no sequence slot)', async () => {
    const bus = new EventBus();
    const abort = new AbortController();
    const iter = bus.subscribe({ maxQueued: 2, signal: abort.signal });
    bus.publish({ type: 'foo', data: 1 });
    bus.publish({ type: 'foo', data: 2 });
    bus.publish({ type: 'foo', data: 3 });

    const collected: BridgeEvent[] = [];
    for await (const e of iter) collected.push(e);
    const warning = collected.find((e) => e.type === 'slow_client_warning');
    const evicted = collected.find((e) => e.type === 'client_evicted');
    expect(warning).toBeDefined();
    expect(warning!.id).toBeUndefined();
    expect(evicted!.id).toBeUndefined();
    // The two live events that DID make it through must carry
    // contiguous ids — synthetic frames must not burn a slot.
    // 日本語訳: 実際に届いた 2 件のライブイベントは連続した id を持つこと — 合成フレームが通番の
    // 枠を消費してはならない。
    const live = collected.filter((e) => e.type === 'foo');
    expect(live.map((e) => e.id)).toEqual([1, 2]);
    abort.abort();
  });

  // 【補足】ヒステリシス（hysteresis: 警告閾値と解除閾値を分けてばたつきを防ぐ仕組み）の検証。
  // キューが解除閾値以下まで減った後の publish で warned が解除され、次の滞留エピソードで
  // 再び警告が 1 回出ることを確認する。
  it('rearms slow_client_warning after queue drains below the hysteresis threshold', async () => {
    // Threshold 75%, reset 37.5%. maxQueued=8 → warn at 6, reset at 3.
    // 日本語訳: 閾値 75%、解除 37.5%。maxQueued=8 なら 6 件で警告、3 件で解除。
    const bus = new EventBus();
    const abort = new AbortController();
    const iter = bus.subscribe({ maxQueued: 8, signal: abort.signal });
    const it = iter[Symbol.asyncIterator]();

    // Fill to 6 → first warning fires (force-pushed AFTER the 6th
    // event, so it sits at the back of the queue behind the 6 live
    // events).
    // 日本語訳: 6 件まで埋める → 最初の警告が出る（6 件目の「後」に強制投入されるので、
    // 6 件のライブイベントの後ろ、キューの末尾に並ぶ）。
    for (let i = 1; i <= 6; i++) bus.publish({ type: 'foo', data: i });
    // Drain all 7 items (events 1–6 + warning frame) — leaves the
    // queue empty, well below the 3-item reset threshold.
    // 日本語訳: 7 件すべて（イベント 1〜6 + 警告フレーム）を取り出す — キューは空になり、
    // 解除閾値 3 件を十分に下回る。
    const firstEpisode: BridgeEvent[] = [];
    for (let i = 0; i < 7; i++) firstEpisode.push((await it.next()).value);
    expect(
      firstEpisode.filter((e) => e.type === 'slow_client_warning'),
    ).toHaveLength(1);

    // Trigger another publish so the hysteresis check inside publish()
    // observes the drained queue and re-arms sub.warned. After this
    // publish, live size = 1, well below the 3-item reset threshold.
    // 日本語訳: もう 1 回 publish して、publish() 内のヒステリシス判定に空になったキューを観測させ、
    // sub.warned を再武装（解除）させる。この publish 後のライブ件数は 1 で、解除閾値 3 件を十分下回る。
    bus.publish({ type: 'foo', data: 7 });
    expect((await it.next()).value.data).toBe(7);

    // Re-fill back past the threshold — second overflow episode must
    // produce a second warning because the flag was re-armed.
    // 日本語訳: 再び閾値を超えるまで埋める — フラグが再武装されているので、2 回目の滞留エピソードでも
    // 2 回目の警告が出なければならない。
    for (let i = 8; i <= 13; i++) bus.publish({ type: 'foo', data: i });
    const secondEpisode: BridgeEvent[] = [];
    for (let i = 0; i < 7; i++) secondEpisode.push((await it.next()).value);
    expect(
      secondEpisode.filter((e) => e.type === 'slow_client_warning'),
    ).toHaveLength(1);
    abort.abort();
  });

  // 【補足】警告の再武装には件数とバイト数の「両方」が解除閾値以下になる必要があることを検証する。
  // 閾値: 件数は 8 の 75% = 6 で警告・37.5% = 3 で解除、バイトは 16000 の 75% = 12000 で警告・6000 で解除。
  // 手順: 約 2.4KB のイベントを 6 件 publish してバイト閾値を超えさせ警告 → 3 件だけ消化
  // （件数 3 は解除閾値以下だが、残りは約 7KB で 6000 バイトを上回る）→ 3 件追加しても警告は
  // 最初の 1 回分だけ（再武装されていない）→ 全消化後の小さい publish で両方が解除 →
  // 次のエピソードで再び警告 1 回。
  it('does not rearm slow_client_warning until frame and byte backlogs both reset', async () => {
    const bus = new EventBus(100, undefined, undefined, {
      maxQueuedBytes: 16000,
    });
    const abort = new AbortController();
    const iter = bus.subscribe({ maxQueued: 8, signal: abort.signal });
    const it = iter[Symbol.asyncIterator]();

    for (let i = 1; i <= 6; i++) {
      bus.publish({
        type: 'foo',
        data: 'x'.repeat(2400),
        _meta: { serverTimestamp: i },
      });
    }

    const partiallyDrained: BridgeEvent[] = [];
    for (let i = 0; i < 3; i++) {
      partiallyDrained.push((await it.next()).value);
    }
    expect(
      partiallyDrained.filter((e) => e.type === 'slow_client_warning'),
    ).toHaveLength(0);

    for (let i = 7; i <= 9; i++) {
      bus.publish({
        type: 'foo',
        data: 'y'.repeat(2400),
        _meta: { serverTimestamp: i },
      });
    }

    const afterPartialDrain: BridgeEvent[] = [];
    for (let i = 0; i < 7; i++) {
      afterPartialDrain.push((await it.next()).value);
    }
    expect(
      afterPartialDrain.filter((e) => e.type === 'slow_client_warning'),
    ).toHaveLength(1);

    bus.publish({
      type: 'foo',
      data: 'small',
      _meta: { serverTimestamp: 10 },
    });
    expect((await it.next()).value.data).toBe('small');

    for (let i = 11; i <= 16; i++) {
      bus.publish({
        type: 'foo',
        data: 'z'.repeat(2400),
        _meta: { serverTimestamp: i },
      });
    }

    const afterFullReset: BridgeEvent[] = [];
    for (let i = 0; i < 7; i++) {
      afterFullReset.push((await it.next()).value);
    }
    expect(
      afterFullReset.filter((e) => e.type === 'slow_client_warning'),
    ).toHaveLength(1);
    abort.abort();
  });

  // 【補足】MCP App（rawOutput.type === 'mcp_app'、HTML を含む UI 出力）の縮退（degrade）を検証する。
  // - fast（next() を待機中）には 3MiB の HTML 付き元フレームがそのまま直接届く。
  // - slow（未消化の pending が溜まっている）では、キューのバイト上限（既定 2MiB）を超えるため、
  //   追い出す代わりに html を '' にし fallbackText を残した縮退版を同じ id で入れる（切断しない）。
  // - 元のイベントオブジェクトとリングは HTML を保持し、lastEventId から再開すれば元フレームが届く。
  // - 縮退後も slow 購読者は生きており、次のイベントも受け取れる。
  it('degrades queued App HTML without disconnecting or changing healthy delivery and replay', async () => {
    const bus = new EventBus();
    const abort = new AbortController();
    const slow = bus
      .subscribe({ signal: abort.signal })
      [Symbol.asyncIterator]();
    const fast = bus
      .subscribe({ signal: abort.signal })
      [Symbol.asyncIterator]();
    try {
      const pending = bus.publish({
        type: 'session_update',
        data: {
          update: { sessionUpdate: 'tool_call_update', status: 'in_progress' },
        },
      });
      await fast.next();
      const fastDelivery = fast.next();
      const html = 'x'.repeat(3 * 1024 * 1024);
      const completed = bus.publish({
        type: 'session_update',
        data: {
          sessionId: 'app-session',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'app-call',
            status: 'completed',
            rawOutput: {
              type: 'mcp_app',
              html,
              fallbackText: 'Dashboard ready',
              toolResult: {
                content: [{ type: 'text', text: 'Dashboard ready' }],
              },
            },
          },
        },
      });
      expect((await fastDelivery).value).toBe(completed);
      expect((await slow.next()).value).toBe(pending);
      const fallback = (await slow.next()).value;
      expect(fallback).toMatchObject({
        id: completed?.id,
        type: 'session_update',
        data: {
          sessionId: 'app-session',
          update: {
            toolCallId: 'app-call',
            status: 'completed',
            rawOutput: {
              type: 'mcp_app',
              html: '',
              fallbackText: 'Dashboard ready',
              toolResult: {
                content: [{ type: 'text', text: 'Dashboard ready' }],
              },
            },
          },
        },
      });
      expect(completed).toHaveProperty('data.update.rawOutput.html', html);
      expect(bus.subscriberCount).toBe(2);
      const resumed = bus
        .subscribe({ lastEventId: pending?.id, signal: abort.signal })
        [Symbol.asyncIterator]();
      expect((await resumed.next()).value).toBe(completed);
      const following = bus.publish({
        type: 'session_update',
        data: { text: 'Done' },
      });
      expect((await slow.next()).value).toBe(following);
    } finally {
      abort.abort();
      bus.close();
    }
  });

  // 【補足】空のキューには上限超えのフレームでも 1 件は入れる「先頭項目ルール（first-item rule）」により、
  // 巨大 App は縮退されずそのまま入る。その後に別フレームを publish するとバイト超過で警告 →
  // queue_bytes_overflow で追い出されることを検証する。
  it('keeps an oversized App intact in an empty queue and evicts on the next frame', async () => {
    const bus = new EventBus();
    const abort = new AbortController();
    const iter = bus
      .subscribe({ signal: abort.signal })
      [Symbol.asyncIterator]();
    try {
      const app = bus.publish({
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            rawOutput: {
              type: 'mcp_app',
              html: 'x'.repeat(3 * 1024 * 1024),
              fallbackText: 'Dashboard ready',
            },
          },
        },
      });
      bus.publish({
        type: 'session_update',
        data: { text: 'Done' },
      });
      const delivered = (await iter.next()).value;
      expect(delivered).toMatchObject({ id: app?.id, type: 'session_update' });
      expect(delivered).toHaveProperty(
        'data.update.rawOutput.html',
        'x'.repeat(3 * 1024 * 1024),
      );
      expect(delivered).toHaveProperty(
        'data.update.rawOutput.fallbackText',
        'Dashboard ready',
      );
      expect((await iter.next()).value).toMatchObject({
        type: 'slow_client_warning',
      });
      expect((await iter.next()).value).toMatchObject({
        type: 'client_evicted',
        data: { reason: 'queue_bytes_overflow' },
      });
      expect(bus.subscriberCount).toBe(0);
    } finally {
      abort.abort();
      bus.close();
    }
  });

  // 【補足】縮退しても（fallbackText が 2000 文字あるため）予算 1200 バイトを超える App の扱いを、
  // 先行フレームの有無（pending: false/true）で検証する。滞留ありなら追い出し、空キューなら元フレームを配信。
  it.each([false, true])(
    'bounds an App whose degraded frame still exceeds the queue budget (pending: %s)',
    async (pending) => {
      const bus = new EventBus(100, undefined, undefined, {
        maxQueuedBytes: 1200,
      });
      const abort = new AbortController();
      const iterator = bus
        .subscribe({ signal: abort.signal })
        [Symbol.asyncIterator]();
      if (pending) bus.publish({ type: 'session_update', data: 'pending' });
      bus.publish({
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            rawOutput: {
              type: 'mcp_app',
              html: 'x'.repeat(2000),
              fallbackText: 'y'.repeat(2000),
            },
          },
        },
      });
      if (pending) {
        // A backlogged subscriber still evicts: the degraded frame does
        // not fit behind the pending one.
        // 日本語訳: 滞留している購読者はやはり追い出される: 縮退フレームでも pending の後ろには収まらない。
        expect((await iterator.next()).value).toMatchObject({
          type: 'session_update',
          data: 'pending',
        });
        expect((await iterator.next()).value).toMatchObject({
          type: 'client_evicted',
          data: { reason: 'queue_bytes_overflow' },
        });
        expect(bus.subscriberCount).toBe(0);
      } else {
        // First-item rule: an empty queue admits the original frame — the
        // subscriber is keeping up, and the ring keeps the original frame
        // for a `Last-Event-ID` resume.
        // 日本語訳: 先頭項目ルール: 空のキューは元のフレームを受け入れる — 購読者は追いついており、
        // リングは `Last-Event-ID` での再開に備えて元のフレームを保持している。
        const delivered = (await iterator.next()).value;
        expect(delivered).toMatchObject({ type: 'session_update' });
        expect(delivered).toHaveProperty(
          'data.update.rawOutput.html',
          'x'.repeat(2000),
        );
        expect(delivered).toHaveProperty(
          'data.update.rawOutput.fallbackText',
          'y'.repeat(2000),
        );
        expect(bus.subscriberCount).toBe(1);
      }
      abort.abort();
      bus.close();
    },
  );

  // 【補足】HTML は小さく toolResult が大きいことで予算を超える App でも、空キューなら HTML を剥がさず
  // 元フレームのまま配信することを検証する（縮退は滞留時のみ）。
  it('preserves App HTML when its tool result overflows an empty queue', async () => {
    const bus = new EventBus(100, undefined, undefined, {
      maxQueuedBytes: 1200,
    });
    const abort = new AbortController();
    const iterator = bus
      .subscribe({ signal: abort.signal })
      [Symbol.asyncIterator]();
    try {
      // `html` is tiny; the untruncated `toolResult` is what overflows.
      // An empty queue admits the original frame without stripping HTML.
      // 日本語訳: `html` は小さく、溢れる原因は切り詰められていない `toolResult` の方。
      // 空のキューは HTML を剥がさずに元のフレームを受け入れる。
      bus.publish({
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            rawOutput: {
              type: 'mcp_app',
              html: '<b>ok</b>',
              fallbackText: 'Dashboard ready',
              toolResult: {
                content: [{ type: 'text', text: 'z'.repeat(2000) }],
              },
            },
          },
        },
      });
      const delivered = (await iterator.next()).value;
      expect(delivered).toMatchObject({ type: 'session_update' });
      expect(delivered).toHaveProperty(
        'data.update.rawOutput.html',
        '<b>ok</b>',
      );
      expect(delivered).toHaveProperty(
        'data.update.rawOutput.fallbackText',
        'Dashboard ready',
      );
      expect(delivered).toHaveProperty('data.update.rawOutput.toolResult', {
        content: [{ type: 'text', text: 'z'.repeat(2000) }],
      });
      expect(bus.subscriberCount).toBe(1);
    } finally {
      abort.abort();
      bus.close();
    }
  });

  // 【補足】fallbackText が空の App は縮退しても何も表示できないので、縮退せず従来どおり追い出すことを検証する。
  it('still evicts an over-budget App frame whose fallbackText is empty', async () => {
    const bus = new EventBus(100, undefined, undefined, {
      maxQueuedBytes: 1200,
    });
    const abort = new AbortController();
    const iterator = bus
      .subscribe({ signal: abort.signal })
      [Symbol.asyncIterator]();
    try {
      bus.publish({ type: 'session_update', data: 'pending' });
      bus.publish({
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            rawOutput: {
              type: 'mcp_app',
              html: 'x'.repeat(2000),
              fallbackText: '',
            },
          },
        },
      });
      // A degraded frame with empty fallback text would render nothing at
      // all, so the bus keeps the pre-degrade contract: evict the lagging
      // subscriber and let a resume replay the original from the ring.
      // 日本語訳: fallbackText が空の縮退フレームは何も描画しないので、バスは縮退導入前の契約を守る:
      // 遅れている購読者を追い出し、再開時にリングから元のフレームを再送させる。
      expect((await iterator.next()).value).toMatchObject({
        type: 'session_update',
        data: 'pending',
      });
      expect((await iterator.next()).value).toMatchObject({
        type: 'client_evicted',
        data: { reason: 'queue_bytes_overflow' },
      });
      expect(bus.subscriberCount).toBe(0);
    } finally {
      abort.abort();
      bus.close();
    }
  });

  // 【補足】バイト上限（maxQueuedBytes）による追い出しを検証する。約 1KB のイベント 2 件で 1200 バイトを
  // 超えるため 2 件目で queue_bytes_overflow となり、client_evicted に droppedAfter（落とした id）と
  // eventBytes（溢れさせたイベントのサイズ）が入ることを確認する。
  it('evicts a slow subscriber when live queued bytes overflow', async () => {
    const bus = new EventBus(100, undefined, undefined, {
      maxQueuedBytes: 1200,
    });
    const abort = new AbortController();
    const iter = bus.subscribe({ maxQueued: 100, signal: abort.signal });

    bus.publish({
      type: 'foo',
      data: 'x'.repeat(1000),
      _meta: { serverTimestamp: 1 },
    });
    bus.publish({
      type: 'foo',
      data: 'y'.repeat(1000),
      _meta: { serverTimestamp: 2 },
    });

    const collected: BridgeEvent[] = [];
    for await (const e of iter) collected.push(e);

    const live = collected.filter((e) => e.type === 'foo');
    const evicted = collected.find((e) => e.type === 'client_evicted');
    expect(live).toHaveLength(1);
    expect(evicted).toBeDefined();
    expect(evicted!.id).toBeUndefined();
    expect(evicted!.data).toMatchObject({
      reason: 'queue_bytes_overflow',
      droppedAfter: 2,
      queueSize: 1,
      maxQueued: 100,
      maxQueuedBytes: 1200,
    });
    expect(
      (evicted!.data as { queuedBytes?: number }).queuedBytes,
    ).toBeGreaterThan(0);
    expect(
      (evicted!.data as { eventBytes?: number }).eventBytes,
    ).toBeGreaterThan(0);
    expect(process.stderr.write).toHaveBeenCalledWith(
      expect.stringContaining(
        'qwen serve: EventBus subscriber evicted {"reason":"queue_bytes_overflow"',
      ),
    );
    expect(bus.subscriberCount).toBe(0);
    abort.abort();
  });

  // 【補足】ある購読者がバイト超過で追い出されても、きちんと消化している別の購読者（fast）は
  // 影響を受けず受信し続けることを検証する（購読者ごとに独立したキュー）。fast は next() を先に
  // 待機させてから publish するので、キューに溜まらず直接届く。
  it('keeps sibling subscribers alive after one subscriber is byte-evicted', async () => {
    const bus = new EventBus(100, undefined, undefined, {
      maxQueuedBytes: 1200,
    });
    const slowAbort = new AbortController();
    const fastAbort = new AbortController();
    const slowIter = bus.subscribe({
      maxQueued: 100,
      signal: slowAbort.signal,
    });
    const fastIter = bus.subscribe({
      maxQueued: 100,
      signal: fastAbort.signal,
    });
    const fastIt = fastIter[Symbol.asyncIterator]();

    const fastFirst = fastIt.next();
    bus.publish({
      type: 'foo',
      data: 'x'.repeat(1000),
      _meta: { serverTimestamp: 1 },
    });
    expect((await fastFirst).value.data).toBe('x'.repeat(1000));

    const fastSecond = fastIt.next();
    bus.publish({
      type: 'foo',
      data: 'y'.repeat(1000),
      _meta: { serverTimestamp: 2 },
    });
    expect((await fastSecond).value.data).toBe('y'.repeat(1000));

    const slowEvents: BridgeEvent[] = [];
    for await (const e of slowIter) slowEvents.push(e);
    expect(
      slowEvents.find((e) => e.type === 'client_evicted')?.data,
    ).toMatchObject({
      reason: 'queue_bytes_overflow',
      droppedAfter: 2,
    });
    expect(bus.subscriberCount).toBe(1);

    const fastThird = fastIt.next();
    bus.publish({
      type: 'foo',
      data: 'tail',
      _meta: { serverTimestamp: 3 },
    });
    expect((await fastThird).value.data).toBe('tail');

    await fastIt.return?.();
    slowAbort.abort();
    fastAbort.abort();
  });

  // 【補足】先頭項目ルールにより、空キューには上限（256 バイト）超えのイベントも 1 件入り、
  // そのときバイト閾値の警告（threshold: 'bytes'）が出て、次のイベントで追い出されることを検証する。
  it('allows one oversized live event on an empty queue before byte eviction', async () => {
    const bus = new EventBus(100, undefined, undefined, {
      maxQueuedBytes: 256,
    });
    const abort = new AbortController();
    const iter = bus.subscribe({ maxQueued: 100, signal: abort.signal });

    bus.publish({
      type: 'foo',
      data: 'x'.repeat(1024),
      _meta: { serverTimestamp: 1 },
    });
    bus.publish({
      type: 'foo',
      data: 'tail',
      _meta: { serverTimestamp: 2 },
    });

    const collected: BridgeEvent[] = [];
    for await (const e of iter) collected.push(e);

    expect(collected[0]?.type).toBe('foo');
    const warning = collected.find((e) => e.type === 'slow_client_warning');
    expect(warning).toBeDefined();
    expect(warning!.id).toBeUndefined();
    expect(warning!.data).toMatchObject({
      queueSize: 1,
      maxQueued: 100,
      maxQueuedBytes: 256,
      threshold: 'bytes',
      lastEventId: 1,
    });
    expect(
      (warning!.data as { queuedBytes?: number }).queuedBytes,
    ).toBeGreaterThan(256);

    const evicted = collected.find((e) => e.type === 'client_evicted');
    expect(evicted?.data).toMatchObject({
      reason: 'queue_bytes_overflow',
      droppedAfter: 2,
    });
    abort.abort();
  });

  // 【補足】循環参照オブジェクト（JSON.stringify で例外）を publish しても例外を投げず拒否し、
  // 待機中の購読者には届かず、次の正常イベントが id 1 で届くことを検証する。
  it('rejects an unserializable event without throwing, even with a waiting subscriber', async () => {
    const bus = new EventBus(100, undefined, undefined, {
      maxQueuedBytes: 1,
    });
    const abort = new AbortController();
    const iter = bus.subscribe({ maxQueued: 100, signal: abort.signal });
    const it = iter[Symbol.asyncIterator]();
    const next = it.next();
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    // never-throws holds; the circular event is rejected at the
    // serializability gate (DAEMON-011) instead of being delivered
    // with a fake 0-byte weight.
    // 日本語訳: never-throws は守られる。循環参照のイベントは、偽の 0 バイトの重さで配信される
    // のではなく、シリアライズ可能性ゲート（DAEMON-011）で拒否される。
    expect(() => bus.publish({ type: 'foo', data: circular })).not.toThrow();
    expect(bus.publish({ type: 'foo', data: 'tail' })?.id).toBe(1);

    const delivered = await next;
    expect(delivered.done).toBe(false);
    expect(delivered.value.data).toBe('tail');
    expect(bus.subscriberCount).toBe(1);
    await it.return?.();
    abort.abort();
  });

  // 【補足】待機中の利用者がいない（キューに溜まる）経路でも、シリアライズ不能イベントは拒否され、
  // stderr に「event sizing failed」ログが出て、キューは健全なまま次のイベントを受け取ることを検証する。
  it('rejects a buffered unserializable event and keeps the queue healthy', async () => {
    const bus = new EventBus(100, undefined, undefined, {
      maxQueuedBytes: 256,
    });
    const abort = new AbortController();
    const iter = bus.subscribe({ maxQueued: 100, signal: abort.signal });
    const it = iter[Symbol.asyncIterator]();
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    expect(() => {
      bus.publish({
        type: 'foo',
        data: circular,
        _meta: { serverTimestamp: 1 },
      });
      bus.publish({
        type: 'foo',
        data: 'tail',
        _meta: { serverTimestamp: 2 },
      });
    }).not.toThrow();

    // The unserializable event is rejected at the gate (DAEMON-011);
    // only the healthy tail event reaches the buffered queue.
    // 日本語訳: シリアライズ不能なイベントはゲート（DAEMON-011）で拒否され、
    // 健全な末尾のイベントだけがバッファ付きキューに届く。
    const first = await it.next();
    expect(first.done).toBe(false);
    expect(first.value.data).toBe('tail');
    expect(first.value.id).toBe(1);
    expect(process.stderr.write).toHaveBeenCalledWith(
      expect.stringContaining(
        'qwen serve: EventBus event sizing failed {"type":"foo"}',
      ),
    );
    expect(bus.subscriberCount).toBe(1);
    await it.return?.();
    abort.abort();
  });

  // 【補足】再送フレームは強制投入（forcePush）なので、ライブ用のバイト上限（64 バイト）や件数上限に
  // 数えられないことを検証する。再送 3 件がそれぞれ上限を大きく超えていても追い出されず、
  // その後のライブ 1 件も届く。
  it('does not count replay frames toward queued bytes', async () => {
    const bus = new EventBus(100, undefined, undefined, {
      maxQueuedBytes: 64,
    });
    for (let i = 1; i <= 3; i++) {
      bus.publish({
        type: 'replay',
        data: 'x'.repeat(512),
        _meta: { serverTimestamp: i },
      });
    }

    const abort = new AbortController();
    const iter = bus.subscribe({
      lastEventId: 0,
      maxQueued: 2,
      signal: abort.signal,
    });
    bus.publish({
      type: 'live',
      data: 'y'.repeat(512),
      _meta: { serverTimestamp: 4 },
    });

    const events: BridgeEvent[] = [];
    for await (const e of iter) {
      events.push(e);
      if (events.length === 5) break;
    }

    expect(events.find((e) => e.type === 'client_evicted')).toBeUndefined();
    expect(events.filter((e) => e.type === 'replay')).toHaveLength(3);
    expect(events.find((e) => e.type === 'replay_complete')).toBeDefined();
    expect(events.at(-1)?.type).toBe('live');
    abort.abort();
  });

  // 【補足】バイト基準の警告も、キューが空になった後の publish で再武装されることを検証する。
  // ただし「空 → 一気に閾値超え」の 1 回の publish では、再武装と警告を同時に行わない
  // （その publish の時点ではまだ warned のまま）点も確認している。
  it('rearms byte-based slow_client_warning after queued bytes drain', async () => {
    const bus = new EventBus(100, undefined, undefined, {
      maxQueuedBytes: 1200,
    });
    const abort = new AbortController();
    const iter = bus.subscribe({ maxQueued: 100, signal: abort.signal });
    const it = iter[Symbol.asyncIterator]();

    bus.publish({
      type: 'foo',
      data: 'x'.repeat(1000),
      _meta: { serverTimestamp: 1 },
    });
    const firstEpisode: BridgeEvent[] = [];
    firstEpisode.push((await it.next()).value);
    firstEpisode.push((await it.next()).value);
    expect(
      firstEpisode.filter((e) => e.type === 'slow_client_warning'),
    ).toHaveLength(1);

    // A large event can jump from fully drained to above the byte warn
    // threshold; that single publish must not both re-arm and warn.
    // 日本語訳: 大きなイベントは、完全に消化された状態から一気にバイト警告閾値を超えることがある。
    // その 1 回の publish で再武装と警告の両方をしてはならない。
    bus.publish({
      type: 'foo',
      data: 'y'.repeat(1000),
      _meta: { serverTimestamp: 2 },
    });
    expect((await it.next()).value.data).toBe('y'.repeat(1000));

    bus.publish({
      type: 'foo',
      data: 'reset',
      _meta: { serverTimestamp: 3 },
    });
    expect((await it.next()).value.data).toBe('reset');

    bus.publish({
      type: 'foo',
      data: 'z'.repeat(1000),
      _meta: { serverTimestamp: 4 },
    });
    const secondEpisode: BridgeEvent[] = [];
    secondEpisode.push((await it.next()).value);
    secondEpisode.push((await it.next()).value);
    expect(
      secondEpisode.filter((e) => e.type === 'slow_client_warning'),
    ).toHaveLength(1);
    abort.abort();
  });

  it('warn-at-back forced frame does NOT skew the live cap for subsequent publishes (codex P2)', async () => {
    // Regression for the `forcedInBuf` position-invariant bug Codex
    // flagged: a mid-stream slow_client_warning force-pushed to the
    // BACK of the queue, then drained past, would previously cause
    // `next()` to decrement the forced counter on a LIVE shift,
    // making subsequent `push()` cap checks under-count live items
    // and warn/evict the client before they actually had `maxQueued`
    // live items in queue.
    //
    // 日本語
    // Codex が指摘した `forcedInBuf` の位置不変条件バグの回帰テスト: ストリーム途中の
    // slow_client_warning がキューの「末尾」に強制投入され、それを越えて消化されると、以前は
    // `next()` がライブ項目の shift なのに強制カウンターを減らしてしまい、その後の `push()` の
    // 上限判定がライブ項目を少なく数え、実際には `maxQueued` 件のライブ項目が無いのに警告/追い出しを
    // していた。
    // 【補足】現在の BoundedAsyncQueue は `forcedInBuf` を廃止し、要素ごとの `forced` タグと
    // `liveCount` で数えている（eventBus.ts の BoundedAsyncQueue 参照）。このテストはその修正の回帰防止。
    const bus = new EventBus();
    const abort = new AbortController();
    const iter = bus.subscribe({ maxQueued: 8, signal: abort.signal });
    const it = iter[Symbol.asyncIterator]();

    // Episode 1: fill to 6 → warn at 75%. buf = [1..6, warning].
    // 日本語訳: エピソード 1: 6 件まで埋める → 75% で警告。buf = [1..6, 警告]。
    for (let i = 1; i <= 6; i++) bus.publish({ type: 'foo', data: i });

    // Drain ALL 7 items (events 1..6 + warning frame). Live cap should
    // now be 0 — the warning was a forced frame and must NOT have
    // counted as a live drain.
    // 日本語訳: 7 件すべて（イベント 1..6 + 警告フレーム）を取り出す。ライブ件数はこれで 0 に
    // なるはず — 警告は強制フレームなので、ライブの消化として数えてはならない。
    const drained: BridgeEvent[] = [];
    for (let i = 0; i < 7; i++) drained.push((await it.next()).value);
    expect(
      drained.filter((e) => e.type === 'slow_client_warning'),
    ).toHaveLength(1);

    // Refill to EXACTLY maxQueued (8). Pre-fix: the post-drain live
    // count was wrong, so somewhere between pushes 5 and 7 the 75%
    // threshold (live=6) fired a second warning prematurely or the
    // push at 7 was even rejected. Post-fix: live count is the truth,
    // and the second warning fires exactly at push 8 (live=8, queue
    // full → push 8 fills the cap and either succeeds at the cap line
    // or trips the warn check first).
    //
    // 日本語
    // ちょうど maxQueued（8）件まで再び埋める。修正前: 消化後のライブ件数が誤っていたので、5〜7 件目の
    // どこかで 75% 閾値（ライブ 6 件）が早すぎる 2 回目の警告を出すか、7 件目の push が拒否されることさえ
    // あった。修正後: ライブ件数が正しいので、2 回目の警告はちょうど 8 件目で出る（ライブ 8 件でキューが
    // 満杯 → 8 件目の push は上限ちょうどで成功するか、先に警告判定に引っかかる）。
    // 【注意: 実装との差異】警告閾値は 8 の 75% = 6 件なので、修正後の実装では 2 回目の警告は
    // 8 件目ではなく 6 件目（id 12）の publish 後に出る。下のアサーションはライブ 8 件以上が届くことだけを
    // 見ているので、この記述の誤りはテスト結果には影響しない。
    let rejected = 0;
    for (let i = 7; i <= 14; i++) {
      // Stop publishing once the queue refuses — the 8th live publish
      // is the maxQueued ceiling.
      // 日本語訳: キューが拒否したら publish をやめる — 8 件目のライブ publish が maxQueued の上限。
      // 【補足】【注意: 実装との差異】実際にはループは途中で止まらず、拒否された件数を数えるだけ。
      // publish() は購読者キューが満杯でも（バス全体としては受理するので）イベントを返す。
      const ok = bus.publish({ type: 'foo', data: i }) !== undefined;
      if (!ok) rejected++;
    }
    void rejected; // EventBus.publish never returns false; rejection
    // happens inside the bus when subscriber queues fill.
    // 日本語訳（上の行末コメントからの続き）: EventBus.publish は false を返さない。拒否は、購読者
    // キューが満杯になったときバスの内部で起きる。
    // 【補足】`void rejected;` は未使用変数の警告を避けるための式文。

    // Drain everything that's still alive in the iter. The exact frame
    // shape varies (depending on whether the bus also force-pushed a
    // second warning + evicted), but the ASSERTION we need is: the
    // sub didn't get evicted on a phantom premature overflow — i.e.
    // we received MORE THAN 1 live frame in this episode (pre-fix,
    // the live count drift evicted after 0-1 frames).
    //
    // 日本語
    // イテレーターにまだ残っているものをすべて取り出す。フレームの正確な形は（バスが 2 回目の警告を
    // 強制投入して追い出しもしたかどうかで）変わるが、必要なアサーションは「購読者が幻の早すぎる
    // 超過で追い出されていない」こと、つまりこのエピソードで 1 件を超えるライブフレームを受け取った
    // ことである（修正前は、ライブ件数のずれで 0〜1 件の後に追い出されていた）。
    const episode2: BridgeEvent[] = [];
    for (let i = 0; i < 9; i++) {
      const { value, done } = await it.next();
      if (done) break;
      episode2.push(value);
    }
    const live2 = episode2.filter((e) => e.id !== undefined && e.id >= 7);
    // Pre-fix: live2 would be <8 because the queue evicted prematurely
    // after the buggy live count drift. Post-fix: all 8 live frames
    // (ids 7..14) get through cleanly.
    // 日本語訳: 修正前: バグによるライブ件数のずれでキューが早すぎる追い出しをしたため、live2 は 8 未満
    // だった。修正後: 8 件のライブフレーム（id 7..14）すべてが問題なく届く。
    expect(live2.length).toBeGreaterThanOrEqual(8);
    abort.abort();
  });

  // 【補足】リング件数の既定値（DEFAULT_RING_SIZE = 8000）を検証する。8001 件 publish すると最古の id 1 が
  // 押し出され、lastEventId: 0 からの再開では先頭に state_resync_required が付く。
  it('default ring size is 8000', async () => {
    const bus = new EventBus();
    for (let i = 1; i <= 8_001; i++) bus.publish({ type: 'foo', data: i });
    // After publishing 8001 frames into the default ring, the replay
    // backlog should hold the most recent 8000 (oldest dropped).
    // A `lastEventId: 0` resume with a queue cap larger than the ring
    // collects exactly 8000 live frames; ids start at 2 because id=1
    // was the one shifted out of the ring.
    //
    // #4175 F4 prereq: `lastEventId: 0` + earliest-id-in-ring = 2
    // crosses the eviction-detection threshold (earliest > last + 1),
    // so an extra synthetic `state_resync_required` frame is emitted
    // FIRST. The filter below restricts to live ids, which excludes
    // the synthetic (no id), so the original "N live frames"
    // invariant is preserved.
    //
    // 日本語
    // 既定のリングに 8001 フレームを publish した後、再送用の滞留には最新の 8000 件が残る（最古は捨てる）。
    // リングより大きいキュー上限で `lastEventId: 0` から再開すると、ちょうど 8000 件のライブフレームが
    // 集まる。id 1 がリングから押し出されたので、id は 2 から始まる。
    //
    // #4175 F4 の前提条件: `lastEventId: 0` とリング内の最古 id = 2 は追い出し検出の閾値
    // （earliest > last + 1）を越えるので、合成の `state_resync_required` フレームが「最初に」1 件
    // 追加で出る。下のフィルターはライブの id に限定しており、合成フレーム（id 無し）は除外されるので、
    // 元の「N 件のライブフレーム」という不変条件は保たれる。
    // 【補足】ここでの「ライブ」は id を持つ通常フレーム（再送されたもの）の意味で使われている。
    const abort = new AbortController();
    const iter = bus.subscribe({
      lastEventId: 0,
      maxQueued: 9_000,
      signal: abort.signal,
    });
    // Collect 8001 frames now: 1 synthetic resync + 8000 live.
    // 日本語訳: ここでは 8001 フレームを集める: 合成の再同期 1 件 + ライブ 8000 件。
    const events = await collect(iter, 8_001);
    abort.abort();
    const liveIds = events
      .filter((e) => e.id !== undefined)
      .map((e) => e.id as number);
    expect(liveIds).toHaveLength(8_000);
    expect(liveIds[0]).toBe(2);
    expect(liveIds[liveIds.length - 1]).toBe(8_001);
    // The synthetic resync frame is the first one.
    // 日本語訳: 合成の再同期フレームが最初の 1 件である。
    expect(events[0]?.type).toBe('state_resync_required');
  });

  it('eviction detaches the abort listener from a stalled consumer (BmJT1)', async () => {
    // Pre-fix the eviction path only did `this.subs.delete(sub)`,
    // leaving the AbortSignal abort-listener attached because the
    // dispose() closure was never invoked (consumer is stalled
    // BY DEFINITION — that's what caused the overflow). Retention
    // amplifies under a thousands-of-stalled-clients attack.
    //
    // 日本語
    // 修正前の追い出し経路は `this.subs.delete(sub)` しかしておらず、dispose() クロージャーが
    // 呼ばれないため AbortSignal の abort リスナーが付いたままだった（利用者は「定義上」停止している —
    // それが超過の原因だから）。何千もの停止クライアントによる攻撃下では、この保持が増幅される。
    const bus = new EventBus();
    const abort = new AbortController();
    // Capture the listener count via the AbortSignal — we add a
    // sentinel listener and assert our own listener fires (proving
    // the signal isn't pinned by leaked closures); the eviction
    // path now invokes dispose() so the bus's own listener
    // detaches. Use the public `aborted` flag as the proxy for
    // "after eviction, can I successfully abort and have no
    // dangling closures keep the bus subscription alive?"
    //
    // 日本語
    // AbortSignal を通じてリスナー数を捉える — 見張り用のリスナーを足して自分のリスナーが発火する
    // ことを確かめ（リークしたクロージャーでシグナルが固定されていない証拠）、追い出し経路が dispose() を
    // 呼ぶようになったのでバス自身のリスナーは外れる。公開されている `aborted` フラグを「追い出し後に
    // abort でき、宙ぶらりんのクロージャーがバスの購読を生かし続けていないか」の代理指標として使う。
    // 【補足】【注意: 実装との差異】このテストでは見張りリスナーを実際には追加しておらず、`aborted` も
    // 参照していない。検証しているのは subscriberCount と終端フレームだけ。リスナー数を直接確認する
    // 検証は、後の DAEMON-010 のテストで getEventListeners() を使って行っている。
    const iter = bus.subscribe({ maxQueued: 1, signal: abort.signal });
    bus.publish({ type: 'foo', data: 1 });
    bus.publish({ type: 'foo', data: 2 }); // triggers eviction （ここで追い出しが起きる）
    // Bus dropped the subscriber via dispose():
    // 日本語訳: バスは dispose() 経由で購読者を外した:
    expect(bus.subscriberCount).toBe(0);
    // The abort listener is gone — firing abort now should NOT
    // re-enter the bus's onAbort (which would no-op via the
    // `disposed` flag, but the listener shouldn't be attached at
    // all). We can't directly assert listener count without
    // patching internals, but firing abort + a subsequent publish
    // should produce zero extra side effects:
    // 日本語訳: abort リスナーは外れている — ここで abort を発火しても、バスの onAbort に再入しては
    // ならない（再入しても `disposed` フラグで何もしないが、そもそもリスナーが付いているべきではない）。
    // 内部をいじらずにリスナー数を直接確認することはできないが、abort の発火とその後の publish は
    // 余計な副作用をまったく生まないはず:
    abort.abort();
    bus.publish({ type: 'foo', data: 3 });
    expect(bus.subscriberCount).toBe(0);
    // Drain to make sure the iterator unwinds cleanly with the
    // terminal frame from the original eviction.
    // 日本語訳: 最初の追い出しで入った終端フレームでイテレーターがきれいに終わることを、読み切って確認する。
    const collected: BridgeEvent[] = [];
    for await (const e of iter) collected.push(e);
    expect(collected[collected.length - 1]?.type).toBe('client_evicted');
  });

  // 【補足】反復中に AbortSignal を発火すると、イテレーターが何も返さずに終了し購読が解除されることを検証する
  // （SSE クライアント切断時の後始末に相当）。
  it('unsubscribes when the abort signal fires', async () => {
    const bus = new EventBus();
    const abort = new AbortController();
    const iter = bus.subscribe({ signal: abort.signal });

    setTimeout(() => abort.abort(), 5);

    const events: BridgeEvent[] = [];
    for await (const e of iter) {
      events.push(e);
    }
    expect(events).toEqual([]);
    expect(bus.subscriberCount).toBe(0);
  });

  // 【補足】bus.close()（セッション終了時）で反復中の購読者がすべて終了することを検証する。
  it('closes all subscribers on bus.close()', async () => {
    const bus = new EventBus();
    const abort = new AbortController();
    const iter = bus.subscribe({ signal: abort.signal });

    setTimeout(() => bus.close(), 5);

    const events: BridgeEvent[] = [];
    for await (const e of iter) {
      events.push(e);
    }
    expect(events).toEqual([]);
    expect(bus.subscriberCount).toBe(0);
  });

  // 【補足】一度も反復されなかった購読者も bus.close() で dispose され、AbortSignal のリスナーが外れる
  // ことを検証する（DAEMON-010: メモリリーク対策）。
  it('disposes never-iterated subscribers on bus.close(), detaching their abort listeners (DAEMON-010)', async () => {
    const bus = new EventBus();
    const abort = new AbortController();
    // Subscribe but never iterate — the subscriber's abort listener is
    // the only external reference keeping its queue + closures alive.
    // 日本語訳: 購読するが反復はしない — この購読者の abort リスナーだけが、キューとクロージャーを
    // 生かし続ける唯一の外部参照である。
    // 【補足】getEventListeners（node:events）は EventTarget に登録されたリスナー一覧を返す Node.js の API。
    const iter = bus.subscribe({ signal: abort.signal });
    expect(getEventListeners(abort.signal, 'abort')).toHaveLength(1);

    bus.close();

    // close() must dispose (not just close the queue): the listener is
    // gone even though the consumer never called next().
    // 日本語訳: close() は（キューを閉じるだけでなく）dispose しなければならない: 利用者が一度も
    // next() を呼んでいなくてもリスナーは消えている。
    expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);
    expect(bus.subscriberCount).toBe(0);

    // Idempotent, and a late iteration attempt unwinds immediately.
    // 日本語訳: 冪等（2 回呼んでも安全）であり、遅れて反復を試みても即座に終了する。
    bus.close();
    const first = await iter[Symbol.asyncIterator]().next();
    expect(first.done).toBe(true);
  });

  // 【補足】再送は件数上限（maxQueued）を無視して強制投入されるので、上限 2 でも 10 件すべてが
  // 再送されることを検証する（Last-Event-ID の約束を守る）。
  it('force-pushes replay events past maxQueued so Last-Event-ID is honored', async () => {
    const bus = new EventBus();
    for (let i = 1; i <= 10; i++) bus.publish({ type: 'foo', data: i });

    const abort = new AbortController();
    // Subscribe with maxQueued:2 — way smaller than the replay backlog.
    // Replay must NOT be silently truncated (a generic queue.push would
    // drop entries 4-10), otherwise the consumer thinks they caught up
    // when they didn't.
    // 日本語訳: maxQueued:2 で購読する — 再送の滞留よりずっと小さい。再送を黙って切り詰めてはならない
    // （通常の queue.push だとエントリー 4〜10 を落としてしまう）。さもないと利用者は、実際には
    // 追いついていないのに追いついたと思い込む。
    const iter = bus.subscribe({
      lastEventId: 0,
      maxQueued: 2,
      signal: abort.signal,
    });
    const events: BridgeEvent[] = [];
    for await (const e of iter) {
      events.push(e);
      if (events.length === 10) break;
    }
    expect(events.map((e) => e.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    abort.abort();
  });

  // 【補足】大量の再送で上限を超えて強制投入した直後でも、ライブ publish で購読者が追い出されない
  // （上限はライブ件数だけに適用される）ことを検証する回帰テスト。
  it('a live publish AFTER a large replay does NOT evict the resumed subscriber', async () => {
    // Regression: the original `forcePush` impl bypassed the cap, but the
    // very next live `push()` saw `buf.length >= maxSize` and triggered
    // the eviction path — which is exactly the contract `Last-Event-ID`
    // is supposed to honor. The fix tracks force-pushed items separately
    // so the cap applies only to the LIVE backlog.
    //
    // 日本語
    // 回帰テスト: 元の `forcePush` 実装は上限を迂回したが、直後のライブ `push()` が
    // `buf.length >= maxSize` を見て追い出し経路に入ってしまった — これはまさに `Last-Event-ID` が
    // 守るべき契約に反する。修正では強制投入した項目を別に追跡し、上限はライブの滞留にだけ適用する。
    const bus = new EventBus();
    for (let i = 1; i <= 10; i++) bus.publish({ type: 'replay', data: i });

    const abort = new AbortController();
    // Replay backlog (10) is well above the cap (2). Without the fix,
    // the next live publish below would evict the subscriber.
    // 日本語訳: 再送の滞留（10 件）は上限（2 件）を大きく超えている。修正が無ければ、下のライブ publish で
    // 購読者が追い出されてしまう。
    const iter = bus.subscribe({
      lastEventId: 0,
      maxQueued: 2,
      signal: abort.signal,
    });

    // Now publish a LIVE event. Reviewer's concrete sequence:
    //   - push() check `buf.length - forcedInBuf >= maxSize`
    //   - = (10 - 10) >= 2 → false → push accepted, buf becomes 11.
    // 日本語訳: ここでライブイベントを publish する。レビュアーが示した具体的な手順:
    //   - push() は `buf.length - forcedInBuf >= maxSize` を判定する
    //   - = (10 - 10) >= 2 → false → push は受理され、buf は 11 件になる。
    // 【補足】【注意: 実装との差異】現在の実装は `forcedInBuf` ではなく `liveCount >= maxSize`
    // （ライブ件数 0 >= 2 → false）で判定する。結論（受理される）は同じ。
    // また実際の buf には replay_complete 番兵も強制投入されているので、件数は 12 になる。
    bus.publish({ type: 'live', data: 'after-replay' });

    const events: BridgeEvent[] = [];
    for await (const e of iter) {
      events.push(e);
      // 10 replay + 1 replay_complete sentinel + 1 live = 12 total
      // 日本語訳: 再送 10 件 + replay_complete 番兵 1 件 + ライブ 1 件 = 計 12 件
      if (events.length === 12) break;
    }
    // The live frame must arrive — NOT a `client_evicted` terminal.
    // 日本語訳: ライブフレームが届かなければならない — 終端の `client_evicted` ではなく。
    expect(events.find((e) => e.type === 'client_evicted')).toBeUndefined();
    expect(events.at(-1)?.type).toBe('live');
    expect(events.filter((e) => e.type === 'replay')).toHaveLength(10);
    // `replay_complete` sentinel signals end-of-replay before live frames.
    // 日本語訳: `replay_complete` 番兵は、ライブフレームの前で再送の終わりを知らせる。
    expect(events.filter((e) => e.type === 'replay_complete')).toHaveLength(1);
    abort.abort();
  });

  // 【補足】追い出しの判定はライブ滞留だけで行い、再送分（5 件）は数えないことを検証する。
  // ライブ 2 件までは収まり、3 件目で上限超過となって追い出される。
  it('drops live publishes only after the LIVE backlog (excluding replay) hits maxQueued', async () => {
    const bus = new EventBus();
    for (let i = 1; i <= 5; i++) bus.publish({ type: 'replay', data: i });

    const abort = new AbortController();
    const iter = bus.subscribe({
      lastEventId: 0,
      maxQueued: 2,
      signal: abort.signal,
    });

    // Two live pushes fit (live cap = 2); the third overflows the LIVE
    // cap (5 replay don't count) and triggers eviction.
    // 日本語訳: ライブの push は 2 件まで収まる（ライブ上限 = 2）。3 件目はライブ上限を超え
    // （再送 5 件は数えない）、追い出しを引き起こす。
    bus.publish({ type: 'live', data: 'a' });
    bus.publish({ type: 'live', data: 'b' });
    bus.publish({ type: 'live', data: 'c' });

    const events: BridgeEvent[] = [];
    for await (const e of iter) events.push(e);
    // 5 replay + 2 live + 1 eviction terminal = 8 frames; the third live
    // is the one that triggered overflow.
    // 日本語訳: 再送 5 件 + ライブ 2 件 + 追い出しの終端 1 件 = 8 フレーム。超過を引き起こしたのは
    // 3 件目のライブである。
    // 【補足】【注意: 実装との差異】実際には replay_complete 番兵と、ライブ 2 件目で出る
    // slow_client_warning も含まれるので総数は 8 を超える。下のアサーションは総数を見ていない。
    expect(events.find((e) => e.type === 'client_evicted')).toBeDefined();
    const liveCount = events.filter((e) => e.type === 'live').length;
    expect(liveCount).toBe(2);
  });

  // 【補足】一度も反復していなくても、abort の瞬間に（同期的に）購読者が外れることを検証する。
  it('disposes the subscription immediately when the abort signal fires', async () => {
    const bus = new EventBus();
    const abort = new AbortController();
    const iter = bus.subscribe({ signal: abort.signal });
    expect(bus.subscriberCount).toBe(1);

    abort.abort();
    // Without an explicit dispose-on-abort path, the subscriber would
    // linger in `bus.subs` until the consumer drove next() or return().
    // Here the consumer never iterates — the abort alone must clean up.
    // 日本語訳: abort 時に明示的に dispose する経路が無いと、利用者が next() か return() を呼ぶまで
    // 購読者は `bus.subs` に残り続ける。ここでは利用者は一度も反復しない — abort だけで後始末しなければならない。
    expect(bus.subscriberCount).toBe(0);

    // The iterator still resolves cleanly when it eventually runs.
    // 日本語訳: 後でイテレーターを回したときも、きれいに（空で）終了する。
    const events: BridgeEvent[] = [];
    for await (const e of iter) events.push(e);
    expect(events).toEqual([]);
  });

  // 【補足】subscribe() 時点で既に abort 済みのシグナルを渡した場合、購読者を登録しない（即 dispose）ことを検証する。
  it('disposes immediately when the signal is already aborted at subscribe', () => {
    const bus = new EventBus();
    const abort = new AbortController();
    abort.abort();
    bus.subscribe({ signal: abort.signal });
    expect(bus.subscriberCount).toBe(0);
  });

  // 【補足】リング件数上限（ringSize = 3）を超えた古いイベントが捨てられ、再開時は
  // 再同期フレーム + 残った 3 件 + replay_complete（replayedCount は実際に送った件数 3）になることを検証する。
  it('drops the oldest events from the ring beyond ringSize', async () => {
    const bus = new EventBus(3);
    for (let i = 1; i <= 5; i++) bus.publish({ type: 'foo', data: i });
    // Internal: only the last 3 should be replayable.
    // Subscribe with lastEventId=0 — only ids 3, 4, 5 should be queued.
    // 日本語訳: 内部的には最後の 3 件だけが再送可能。lastEventId=0 で購読すると、id 3・4・5 だけが
    // キューに入るはず。
    const abort = new AbortController();
    const iter = bus.subscribe({ lastEventId: 0, signal: abort.signal });

    // Must `await` the iteration: the prior `void (async () => …)()` form
    // returned synchronously to vitest, so the assertion below could
    // silently pass even if the ring eviction logic was broken.
    // 日本語訳: 反復は `await` しなければならない: 以前の `void (async () => …)()` という形は vitest に
    // 同期的に戻ってしまうため、リングの追い出しロジックが壊れていても下のアサーションが黙って
    // 通ってしまう可能性があった。
    const out: BridgeEvent[] = [];
    for await (const e of iter) {
      out.push(e);
      // state_resync_required (synthetic) + 3 replay frames +
      // replay_complete sentinel = 5 frames.
      // 日本語訳: state_resync_required（合成）+ 再送 3 件 + replay_complete 番兵 = 5 フレーム。
      if (out.length === 5) break;
    }
    // First frame is the synthetic state_resync_required (no id).
    // 日本語訳: 最初のフレームは合成の state_resync_required（id 無し）。
    expect(out[0]?.type).toBe('state_resync_required');
    expect(out[0]?.id).toBeUndefined();
    // Then the 3 surviving ring frames.
    // 日本語訳: 続いてリングに残った 3 フレーム。
    expect(out.slice(1, 4).map((e) => e.id)).toEqual([3, 4, 5]);
    // The replay_complete sentinel fires at the end of replay even on
    // the resync path — `replayedCount` is the actual frames pushed (3),
    // NOT `earliestAvailableId - lastEventId` (which would over-count
    // across the evicted hole).
    // 日本語訳: 再同期の経路でも、再送の最後に replay_complete 番兵が出る — `replayedCount` は実際に
    // 送ったフレーム数（3）であり、`earliestAvailableId - lastEventId`（追い出された穴の分まで
    // 数えすぎてしまう）ではない。
    expect(out[4]?.type).toBe('replay_complete');
    expect(out[4]?.id).toBeUndefined();
    expect(out[4]?.data).toMatchObject({ replayedCount: 3 });
    abort.abort();
  });

  // 【補足】state_resync_required（クライアント状態の再同期要求）を出す条件を検証するグループ。
  // reason は 'ring_evicted'（リングから欠落）/ 'epoch_reset'（別エポックのカーソル）/
  // 'replay_budget_exceeded'（再送予算超過、後述の describe）の 3 種類。SDK 側のリデューサーは
  // このフレームを見て、手元の状態が古いことを知る。
  describe('state_resync_required (#4175 F4 prereq, Ilya0527 issue #15)', () => {
    // 【補足】lastEventId の次の id がリングから既に追い出されている場合に ring_evicted で再同期を要求し、
    // その後も残っている分の再送を続けることを検証する。
    it('emits state_resync_required when lastEventId is past the ring head', async () => {
      // Setup: ring holds 3, ids 1..5 published → ring contains [3,4,5].
      // Consumer reconnects with Last-Event-ID: 1 → events 2 was evicted.
      // Daemon must emit state_resync_required FIRST so SDK reducer
      // knows its state is stale before applying any replay frames.
      // 日本語訳: 準備: リングは 3 件保持、id 1..5 を publish → リングは [3,4,5]。利用者は
      // Last-Event-ID: 1 で再接続 → イベント 2 は追い出し済み。デーモンは state_resync_required を
      // 「最初に」出し、SDK のリデューサーが再送フレームを適用する前に自分の状態が古いと分かるように
      // しなければならない。
      const bus = new EventBus(3);
      for (let i = 1; i <= 5; i++) bus.publish({ type: 'foo', data: i });
      const abort = new AbortController();
      const iter = bus.subscribe({
        lastEventId: 1,
        signal: abort.signal,
      });
      const out: BridgeEvent[] = [];
      for await (const e of iter) {
        out.push(e);
        // resync + 3 replay frames + replay_complete = 5.
        // 日本語訳: 再同期フレーム + 再送 3 件 + replay_complete で計 5 件。
        if (out.length === 5) break;
      }
      // First frame is the resync terminal (synthetic, no id).
      // 日本語訳: 最初のフレームは再同期フレーム（合成、id 無し）。
      // 【補足】"terminal" とあるが、ストリームは閉じずに再送が続く（下のアサーション参照）。
      expect(out[0]?.type).toBe('state_resync_required');
      expect(out[0]?.id).toBeUndefined();
      const data = out[0]?.data as {
        reason: string;
        lastDeliveredId: number;
        earliestAvailableId: number;
      };
      expect(data.reason).toBe('ring_evicted');
      expect(data.lastDeliveredId).toBe(1);
      expect(data.earliestAvailableId).toBe(3); // event 2 was evicted （イベント 2 は追い出し済み）
      // Replay continues after the resync frame (per design — SDK can
      // compute "what you missed" diff later) — so we still get the
      // 3 surviving ring frames.
      // 日本語訳: 再同期フレームの後も再送は続く（設計どおり — SDK は後で「見逃した分」の差分を
      // 計算できる）— なので、残っている 3 フレームはそのまま受け取れる。
      expect(out.slice(1, 4).map((e) => e.id)).toEqual([3, 4, 5]);
      // replay_complete sentinel closes the replay even when a resync
      // gap preceded it; replayedCount counts only the 3 surviving
      // frames actually delivered (not the evicted hole).
      // 日本語訳: 前に再同期の欠落があっても replay_complete 番兵が再送を締めくくる。replayedCount は
      // 実際に届けた残存 3 フレームだけを数える（追い出された穴は数えない）。
      expect(out[4]?.type).toBe('replay_complete');
      expect(out[4]?.data).toMatchObject({ replayedCount: 3 });
      abort.abort();
    });

    // 【補足】lastEventId がリング内にあれば欠落は無いので再同期フレームを出さないことを検証する。
    it('does NOT emit state_resync_required when lastEventId is in the ring', async () => {
      // Consumer's lastEventId is well within the ring → no gap → no
      // resync needed.
      // 日本語訳: 利用者の lastEventId は十分リング内にある → 欠落なし → 再同期は不要。
      const bus = new EventBus(10);
      for (let i = 1; i <= 5; i++) bus.publish({ type: 'foo', data: i });
      const abort = new AbortController();
      const iter = bus.subscribe({
        lastEventId: 2,
        signal: abort.signal,
      });
      const out: BridgeEvent[] = [];
      for await (const e of iter) {
        out.push(e);
        if (out.length === 3) break;
      }
      // No resync frame — just the 3 replay frames (ids 3, 4, 5).
      // 日本語訳: 再同期フレームは無く、再送 3 フレーム（id 3, 4, 5）だけ。
      expect(out.map((e) => e.id)).toEqual([3, 4, 5]);
      expect(out.some((e) => e.type === 'state_resync_required')).toBe(false);
      abort.abort();
    });

    // 【補足】境界値（off-by-one）テスト: lastEventId がリング最古 id のちょうど 1 つ前なら欠落なし。
    it('does NOT emit state_resync_required at the exact boundary (lastEventId === earliest - 1)', async () => {
      // Boundary: ring's earliest id is N, lastEventId is N-1.
      // No gap → no resync. Off-by-one guard.
      // 日本語訳: 境界: リングの最古 id が N、lastEventId が N-1。欠落なし → 再同期なし。off-by-one の防止。
      const bus = new EventBus(3);
      for (let i = 1; i <= 5; i++) bus.publish({ type: 'foo', data: i });
      // Ring is now [3, 4, 5]. lastEventId=2 means "I have 1 and 2";
      // next expected is 3, which IS in the ring. No gap.
      // 日本語訳: リングは [3, 4, 5]。lastEventId=2 は「1 と 2 は持っている」の意味で、次に期待するのは 3、
      // それはリングにある。欠落なし。
      const abort = new AbortController();
      const iter = bus.subscribe({
        lastEventId: 2,
        signal: abort.signal,
      });
      const out: BridgeEvent[] = [];
      for await (const e of iter) {
        out.push(e);
        // 3 replay frames + 1 replay_complete sentinel = 4 total
        // 日本語訳: 再送 3 フレーム + replay_complete 番兵 1 件 = 計 4 件
        if (out.length === 4) break;
      }
      expect(out.some((e) => e.type === 'state_resync_required')).toBe(false);
      // Replay frames in order, then the sentinel (id-less, signals
      // catch-up complete).
      // 日本語訳: 再送フレームが順に並び、その後に番兵（id 無し、追いつき完了の合図）。
      expect(out.filter((e) => e.type === 'foo').map((e) => e.id)).toEqual([
        3, 4, 5,
      ]);
      expect(out.filter((e) => e.type === 'replay_complete')).toHaveLength(1);
      abort.abort();
    });

    // 【補足】lastEventId がバスの最高到達点（high-water = これまでに発行した最大 id）を超えていたら、
    // 前のエポック（デーモン再起動前）のカーソルとみなし epoch_reset で再同期を要求することを検証する。
    it('emits epoch_reset resync when lastEventId is past the bus high-water (D1)', async () => {
      // doudouOUC #4484 post-merge review (D1): a fresh bus (nextId=1,
      // empty ring) that receives a consumer presenting `lastEventId: 5`
      // means the consumer's cursor is from a PREVIOUS bus epoch (daemon
      // restart rebuilt the EventBus). Pre-fix this slid past the
      // `ring_evicted` check (empty ring) and emitted a bare
      // `replay_complete{replayedCount:0}` — a false "you're caught up"
      // while the consumer's reducer still held dead-epoch state. Now it
      // must emit `state_resync_required{reason:'epoch_reset'}` first.
      //
      // 日本語
      // doudouOUC による #4484 マージ後レビュー（D1）: 新しいバス（nextId=1、空のリング）が
      // `lastEventId: 5` を示す利用者を受け付けた場合、その利用者のカーソルは「以前の」バスのエポックの
      // もの（デーモン再起動で EventBus が作り直された）である。修正前はこれが（リングが空なので）
      // `ring_evicted` の判定をすり抜け、素の `replay_complete{replayedCount:0}` を出していた —
      // 利用者のリデューサーが死んだエポックの状態を抱えたままなのに、「追いついた」と偽る状態だった。
      // 現在は最初に `state_resync_required{reason:'epoch_reset'}` を出さなければならない。
      const bus = new EventBus(10);
      const abort = new AbortController();
      const iter = bus.subscribe({
        lastEventId: 5,
        signal: abort.signal,
      });
      // Publish one live event AFTER subscribe to confirm the stream works.
      // 日本語訳: ストリームが機能することを確かめるため、subscribe の「後」にライブイベントを 1 件 publish する。
      // 【補足】setTimeout(…, 0) で次のマクロタスクに回し、受信ループが待機に入った後で publish させる。
      setTimeout(() => bus.publish({ type: 'foo', data: 1 }), 0);
      const out: BridgeEvent[] = [];
      for await (const e of iter) {
        out.push(e);
        // resync + replay_complete (0 frames) + 1 live = 3 total.
        // 日本語訳: 再同期 + replay_complete（0 フレーム）+ ライブ 1 件 = 計 3 件。
        if (out.length === 3) break;
      }
      expect(out[0]?.type).toBe('state_resync_required');
      expect(out[0]?.id).toBeUndefined();
      const data = out[0]?.data as {
        reason: string;
        lastDeliveredId: number;
        earliestAvailableId: number;
      };
      expect(data.reason).toBe('epoch_reset');
      expect(data.lastDeliveredId).toBe(5);
      expect(data.earliestAvailableId).toBe(1);
      expect(out[1]?.type).toBe('replay_complete');
      expect(out[1]?.data).toMatchObject({ replayedCount: 0 });
      expect(out[2]?.type).toBe('foo');
      expect(out[2]?.id).toBe(1);
      abort.abort();
    });

    // 【補足】epoch_reset の場合は古いカーソルで絞り込まず、新しいリング全体を再送することを検証する。
    it('epoch_reset replays the WHOLE fresh ring (stale cursor must not filter new low ids)', async () => {
      // After a restart the new epoch starts ids at 1 again. A consumer
      // reconnecting with `lastEventId: 50` (dead epoch) must still receive
      // the fresh ring's low-id events — filtering replay by 50 would drop
      // ids 1..3 entirely, leaving the consumer permanently behind.
      // 日本語訳: 再起動後の新しいエポックでは id は再び 1 から始まる。`lastEventId: 50`（死んだエポック）で
      // 再接続した利用者も、新しいリングの小さい id のイベントを受け取らなければならない — 50 で再送を
      // 絞り込むと id 1..3 がまるごと落ち、利用者は永久に取り残される。
      const bus = new EventBus(10);
      for (let i = 1; i <= 3; i++) bus.publish({ type: 'foo', data: i });
      const abort = new AbortController();
      const iter = bus.subscribe({
        lastEventId: 50,
        signal: abort.signal,
      });
      const out: BridgeEvent[] = [];
      for await (const e of iter) {
        out.push(e);
        // resync + 3 replay frames + replay_complete = 5.
        // 日本語訳: 再同期フレーム + 再送 3 件 + replay_complete で計 5 件。
        if (out.length === 5) break;
      }
      expect(out[0]?.type).toBe('state_resync_required');
      // 【補足】`out[0]?.data as { reason: string }` は型アサーション（Java のキャストに近いが実行時検査は無い）。
      expect((out[0]?.data as { reason: string }).reason).toBe('epoch_reset');
      // All three fresh events replay despite ids < stale cursor.
      // 日本語訳: id が古いカーソルより小さくても、新しい 3 件すべてが再送される。
      expect(out.slice(1, 4).map((e) => e.id)).toEqual([1, 2, 3]);
      expect(out[4]?.type).toBe('replay_complete');
      expect(out[4]?.data).toMatchObject({ replayedCount: 3 });
      abort.abort();
    });

    // 【補足】境界値テスト: lastEventId が最高到達点とちょうど等しい（完全に追いついている）場合は
    // epoch_reset を出さず、replay_complete（0 件）→ ライブの順になることを検証する。
    it('does NOT emit epoch_reset at the caught-up boundary (lastEventId === high-water)', async () => {
      // Consumer fully caught up: lastEventId equals the bus high-water
      // (nextId - 1). nextId is one past it, so `lastEventId >= nextId` is
      // false — no epoch reset. Off-by-one guard for D1.
      // 日本語訳: 利用者は完全に追いついている: lastEventId がバスの最高到達点（nextId - 1）と等しい。
      // nextId はその 1 つ先なので `lastEventId >= nextId` は false — エポックリセットなし。D1 の off-by-one 防止。
      const bus = new EventBus(10);
      for (let i = 1; i <= 3; i++) bus.publish({ type: 'foo', data: i });
      // high-water is 3; nextId is 4. lastEventId: 3 is the caught-up case.
      // 日本語訳: 最高到達点は 3、nextId は 4。lastEventId: 3 が追いついているケース。
      const abort = new AbortController();
      const iter = bus.subscribe({
        lastEventId: 3,
        signal: abort.signal,
      });
      setTimeout(() => bus.publish({ type: 'foo', data: 99 }), 0);
      const out: BridgeEvent[] = [];
      for await (const e of iter) {
        out.push(e);
        // replay_complete (0 frames) + 1 live = 2.
        // 日本語訳: replay_complete（0 フレーム）+ ライブ 1 件 = 2。
        if (out.length === 2) break;
      }
      expect(out.some((e) => e.type === 'state_resync_required')).toBe(false);
      expect(out[0]?.type).toBe('replay_complete');
      expect(out[1]?.id).toBe(4);
      abort.abort();
    });

    // 【補足】lastEventId 無しの新規購読はライブのみで、再同期も再送も行わないことを検証する。
    it('does NOT emit state_resync_required when no lastEventId is provided (fresh subscribe)', async () => {
      // First-time subscriber has no prior state to resync — resync
      // would be meaningless. Check the no-lastEventId branch is
      // skipped entirely.
      // 日本語訳: 初めての購読者には再同期すべき過去の状態が無い — 再同期は無意味。lastEventId 無しの
      // 分岐が（再同期判定を）丸ごと飛ばすことを確認する。
      const bus = new EventBus(3);
      for (let i = 1; i <= 5; i++) bus.publish({ type: 'foo', data: i });
      const abort = new AbortController();
      const iter = bus.subscribe({ signal: abort.signal });
      // Live-only — publish one event after subscribe to give the
      // iterator something to yield.
      // 日本語訳: ライブのみ — イテレーターが返すものを用意するため、subscribe の後に 1 件 publish する。
      setTimeout(() => bus.publish({ type: 'foo', data: 99 }), 0);
      const out: BridgeEvent[] = [];
      for await (const e of iter) {
        out.push(e);
        if (out.length === 1) break;
      }
      expect(out[0]?.type).toBe('foo');
      expect(out.some((e) => e.type === 'state_resync_required')).toBe(false);
      abort.abort();
    });
  });

  // 【補足】シリアライズ可能性ゲート（DAEMON-011）のグループ: JSON.stringify できないイベントは
  // publish 時点で拒否し、リング・圧縮エンジン・購読者のどこにも流さない。
  describe('serializability gate (DAEMON-011)', () => {
    // 【補足】BigInt を含むイベントが拒否され、id の欠番を作らず、ライブ配信にもリングからの再送にも
    // 現れないことを検証する。
    it('rejects an unserializable event without burning an id', async () => {
      const bus = new EventBus();
      const abort = new AbortController();
      const iter = bus.subscribe({ signal: abort.signal });

      const ok1 = bus.publish({ type: 'foo', data: 1 });
      const rejected = bus.publish({
        type: 'bad',
        data: { big: BigInt(1) },
      });
      const ok2 = bus.publish({ type: 'foo', data: 2 });

      expect(ok1?.id).toBe(1);
      expect(rejected).toBeUndefined();
      // The rejected event must not burn an id — a gap would be misread
      // as ring eviction by resume logic.
      // 日本語訳: 拒否されたイベントが id を消費してはならない — 欠番があると、再開ロジックがリングからの
      // 追い出しと誤読してしまう。
      expect(ok2?.id).toBe(2);
      expect(process.stderr.write).toHaveBeenCalledWith(
        expect.stringContaining('EventBus event sizing failed'),
      );

      // Live fanout skips the rejected event entirely.
      // 日本語訳: ライブのファンアウトは拒否されたイベントを完全に飛ばす。
      const collected = await collect(iter, 2);
      expect(collected.map((e) => e.data)).toEqual([1, 2]);
      abort.abort();

      // Replay (ring) never saw it either.
      // 日本語訳: 再送（リング）もそのイベントを一度も見ていない。
      const replayAbort = new AbortController();
      const replayed = await collect(
        bus.subscribe({ lastEventId: 0, signal: replayAbort.signal }),
        3,
      );
      expect(replayed.map((e) => e.type)).toEqual([
        'foo',
        'foo',
        'replay_complete',
      ]);
      replayAbort.abort();
    });

    // 【補足】拒否されたイベントが圧縮エンジンの ingest() にも渡らないことを、ingest を記録する
    // 手書きのフェイクエンジン（CompactionEngine インターフェースの最小実装）で検証する。
    // TypeScript は構造的型付け（structural typing）なので、`implements` を書かなくても
    // 必要なメソッドを持つオブジェクトリテラルを CompactionEngine として渡せる（Java との違い）。
    it('does not ingest a rejected event into the compaction engine', () => {
      const ingested: BridgeEvent[] = [];
      const engine = {
        ingest(event: BridgeEvent) {
          ingested.push(event);
        },
        seedReplayEvents() {},
        snapshot() {
          return { compactedTurns: [], liveJournal: [], lastEventId: 0 };
        },
        close() {},
      };
      const bus = new EventBus(100, undefined, engine);

      bus.publish({ type: 'ok', data: 1 });
      bus.publish({ type: 'bad', data: { big: BigInt(1) } });

      expect(ingested.map((e) => e.type)).toEqual(['ok']);
    });
  });

  // 【補足】再送予算（replayBudgetBytes）のグループ: 再接続時の再送バーストの総バイト数に上限を設け、
  // 超えたら残りを打ち切って state_resync_required（replay_budget_exceeded）を送る。
  // 再送は強制投入でキュー上限を迂回するため、この予算がメモリ消費の歯止めになる。
  describe('replay budget (DAEMON-011)', () => {
    const bigPayload = () => 'x'.repeat(100);

    // 【補足】予算 400 バイトで約 190 バイトのフレームを 5 件再送しようとすると 2 件で打ち切られ、
    // 再同期フレーム（lastDeliveredId 2・earliestAvailableId 3）と replay_complete（2 件）が続くこと、
    // 打ち切りは追い出しではないので購読はその後もライブで続くことを検証する。
    it('truncates an over-budget replay burst and demands a resync', async () => {
      const bus = new EventBus(100, undefined, undefined, {
        replayBudgetBytes: 400,
      });
      for (let i = 0; i < 5; i++) {
        bus.publish({ type: 'payload', data: bigPayload() });
      }

      const abort = new AbortController();
      const iter = bus.subscribe({ lastEventId: 0, signal: abort.signal });
      const it = iter[Symbol.asyncIterator]();
      const frames: BridgeEvent[] = [];
      for (let i = 0; i < 4; i++) {
        frames.push((await it.next()).value as BridgeEvent);
      }

      // Two ~190-byte frames fit the 400-byte budget; the third trips it.
      // 日本語訳: 約 190 バイトのフレーム 2 件は 400 バイトの予算に収まり、3 件目で超える。
      expect(frames[0]?.id).toBe(1);
      expect(frames[1]?.id).toBe(2);
      expect(frames[2]?.type).toBe('state_resync_required');
      expect(frames[2]?.data).toEqual({
        reason: 'replay_budget_exceeded',
        lastDeliveredId: 2,
        earliestAvailableId: 3,
      });
      expect(frames[3]?.type).toBe('replay_complete');
      expect((frames[3]?.data as { replayedCount: number }).replayedCount).toBe(
        2,
      );

      // Truncation is NOT eviction: the subscription stays live.
      // 日本語訳: 打ち切りは追い出しでは「ない」: 購読は生きたまま。
      const nextLive = it.next();
      const live = bus.publish({ type: 'after', data: 1 });
      expect(((await nextLive).value as BridgeEvent).id).toBe(live?.id);
      abort.abort();
    });

    // 【補足】先頭項目ルール: 予算（10 バイト）より大きい単独フレームでも最初の 1 件は再送する
    // （0 件しか送れず永遠に進めなくなるのを防ぐ）ことを検証する。
    it('replays a single frame larger than the budget (first-item rule)', async () => {
      const bus = new EventBus(100, undefined, undefined, {
        replayBudgetBytes: 10,
      });
      bus.publish({ type: 'payload', data: bigPayload() });

      const abort = new AbortController();
      const frames = await collect(
        bus.subscribe({ lastEventId: 0, signal: abort.signal }),
        2,
      );
      expect(frames[0]?.id).toBe(1);
      expect(frames[1]?.type).toBe('replay_complete');
      abort.abort();
    });

    // 【補足】既定の予算（DEFAULT_REPLAY_BUDGET_BYTES = 8MiB）に収まる再送では再同期フレームを出さないことを検証する。
    it('does not emit a resync frame when the replay fits the budget', async () => {
      const bus = new EventBus();
      for (let i = 0; i < 5; i++) {
        bus.publish({ type: 'payload', data: bigPayload() });
      }

      const abort = new AbortController();
      const frames = await collect(
        bus.subscribe({ lastEventId: 0, signal: abort.signal }),
        6,
      );
      expect(frames.some((e) => e.type === 'state_resync_required')).toBe(
        false,
      );
      expect(frames[5]?.type).toBe('replay_complete');
      expect((frames[5]?.data as { replayedCount: number }).replayedCount).toBe(
        5,
      );
      abort.abort();
    });
  });

  // 【補足】エポックトークン（DAEMON-001）のグループ: EventBus はインスタンスごとに randomUUID() で
  // epoch を持ち、購読時に利用者が提示した epoch と比べて、数値だけでは判別できない古いカーソルを検出する。
  describe('epoch token (DAEMON-001)', () => {
    // 【補足】epoch は同じインスタンスでは不変、別インスタンス間では異なることを検証する。
    it('exposes a stable per-instance epoch that differs across instances', () => {
      const a = new EventBus();
      const b = new EventBus();
      expect(a.epoch).toBeTruthy();
      expect(a.epoch).toBe(a.epoch);
      expect(a.epoch).not.toBe(b.epoch);
    });

    // 【補足】提示された epoch が一致しなければ、lastEventId が範囲内に見えても epoch_reset
    // （detail: 'epoch_mismatch'）で再同期を要求し、リング全体を再送することを検証する。
    it('forces epoch_reset resync with detail=epoch_mismatch when the presented epoch does not match', async () => {
      // The numeric heuristic alone is defeated once the new epoch's event
      // count catches up with the stale cursor: lastEventId 2 with 3 fresh
      // events looks like a perfectly valid suffix resume. The epoch token
      // makes staleness provable regardless of the numbers.
      // 日本語訳: 数値によるヒューリスティックだけでは、新しいエポックのイベント数が古いカーソルに
      // 追いついた時点で破られる: 新しいイベントが 3 件あるときの lastEventId 2 は、まったく正当な
      // 末尾からの再開に見える。エポックトークンにより、数値に関係なく古さを証明できる。
      const bus = new EventBus(10);
      for (let i = 1; i <= 3; i++) bus.publish({ type: 'foo', data: i });
      const abort = new AbortController();
      const iter = bus.subscribe({
        lastEventId: 2,
        epoch: 'dead-epoch-token',
        signal: abort.signal,
      });
      const out: BridgeEvent[] = [];
      for await (const e of iter) {
        out.push(e);
        // resync + 3 full-ring replay frames + replay_complete = 5.
        // 日本語訳: 再同期 + リング全体の再送 3 件 + replay_complete = 5。
        if (out.length === 5) break;
      }
      expect(out[0]?.type).toBe('state_resync_required');
      expect(out[0]?.id).toBeUndefined();
      const data = out[0]?.data as {
        reason: string;
        detail?: string;
        lastDeliveredId: number;
        earliestAvailableId: number;
      };
      expect(data.reason).toBe('epoch_reset');
      expect(data.detail).toBe('epoch_mismatch');
      expect(data.lastDeliveredId).toBe(2);
      expect(data.earliestAvailableId).toBe(1);
      // Full fresh-ring replay: the stale cursor must not filter low ids.
      // 日本語訳: 新しいリング全体の再送: 古いカーソルで小さい id を絞り込んではならない。
      expect(out.slice(1, 4).map((e) => e.id)).toEqual([1, 2, 3]);
      expect(out[4]?.type).toBe('replay_complete');
      expect(out[4]?.data).toMatchObject({ replayedCount: 3 });
      abort.abort();
    });

    // 【補足】epoch が一致すれば通常どおり lastEventId の続き（id 2, 3）だけを再送することを検証する。
    it('resumes normally (no resync frame) when the presented epoch matches', async () => {
      const bus = new EventBus(10);
      for (let i = 1; i <= 3; i++) bus.publish({ type: 'foo', data: i });
      const abort = new AbortController();
      const iter = bus.subscribe({
        lastEventId: 1,
        epoch: bus.epoch,
        signal: abort.signal,
      });
      const out: BridgeEvent[] = [];
      for await (const e of iter) {
        out.push(e);
        // 2 suffix replay frames + replay_complete = 3.
        // 日本語訳: 末尾の再送 2 件 + replay_complete = 3。
        if (out.length === 3) break;
      }
      expect(out.some((e) => e.type === 'state_resync_required')).toBe(false);
      expect(out.slice(0, 2).map((e) => e.id)).toEqual([2, 3]);
      expect(out[2]?.type).toBe('replay_complete');
      abort.abort();
    });

    // 【補足】数値ヒューリスティック（lastEventId が最高到達点超え）による epoch_reset には detail が付かない
    // ことを検証する。detail は「トークン不一致で判定した」ことを運用者に示す識別子のため。
    it('numeric-heuristic epoch_reset does NOT carry detail (only epoch-token mismatches do)', async () => {
      // `detail` is the operator-facing discriminator between the two
      // triggers — the heuristic path must not claim it.
      // 日本語訳: `detail` は 2 つの発火条件を区別する運用者向けの識別子 — ヒューリスティック経路が
      // それを名乗ってはならない。
      const bus = new EventBus(10);
      const abort = new AbortController();
      const iter = bus.subscribe({ lastEventId: 5, signal: abort.signal });
      const out: BridgeEvent[] = [];
      for await (const e of iter) {
        out.push(e);
        // resync + replay_complete (empty ring) = 2.
        // 日本語訳: 再同期 + replay_complete（空のリング）= 2。
        if (out.length === 2) break;
      }
      const data = out[0]?.data as { reason: string; detail?: string };
      expect(out[0]?.type).toBe('state_resync_required');
      expect(data.reason).toBe('epoch_reset');
      expect(data.detail).toBeUndefined();
      abort.abort();
    });

    // 【補足】epoch が一致していても lastEventId の次がリングから消えていれば ring_evicted になり、
    // こちらも detail を持たないことを検証する。
    it('ring_evicted resync does NOT carry detail either', async () => {
      const bus = new EventBus(3);
      for (let i = 1; i <= 5; i++) bus.publish({ type: 'foo', data: i });
      const abort = new AbortController();
      const iter = bus.subscribe({
        lastEventId: 1,
        epoch: bus.epoch,
        signal: abort.signal,
      });
      const out: BridgeEvent[] = [];
      for await (const e of iter) {
        out.push(e);
        // resync + 3 surviving frames + replay_complete = 5.
        // 日本語訳: 再同期 + 残存 3 フレーム + replay_complete = 5。
        if (out.length === 5) break;
      }
      const data = out[0]?.data as { reason: string; detail?: string };
      expect(out[0]?.type).toBe('state_resync_required');
      expect(data.reason).toBe('ring_evicted');
      expect(data.detail).toBeUndefined();
      abort.abort();
    });

    // 【補足】lastEventId を提示しない新規購読では、epoch が不一致でも無視してライブのみ（id 2 から）になることを検証する。
    it('ignores a mismatching epoch when no lastEventId is presented (nothing to resume)', async () => {
      // Without a cursor there is no stale state to protect — the fresh
      // subscriber is live-only regardless of what epoch it presents.
      // 日本語訳: カーソルが無ければ守るべき古い状態も無い — 新規購読者は、どんな epoch を提示しても
      // ライブのみになる。
      const bus = new EventBus(10);
      bus.publish({ type: 'foo', data: 1 });
      const abort = new AbortController();
      const iter = bus.subscribe({
        epoch: 'dead-epoch-token',
        signal: abort.signal,
      });
      setTimeout(() => bus.publish({ type: 'foo', data: 2 }), 0);
      const out: BridgeEvent[] = [];
      for await (const e of iter) {
        out.push(e);
        if (out.length === 1) break;
      }
      expect(out[0]?.type).toBe('foo');
      expect(out[0]?.id).toBe(2);
      expect(out.some((e) => e.type === 'state_resync_required')).toBe(false);
      abort.abort();
    });
  });

  // 【補足】圧縮の劣化（DAEMON-008）のグループ: 圧縮エンジンはベストエフォートで、例外が出ても
  // publish()/seedReplayEvents() は例外を投げず、スナップショットに degraded: true を付けて
  // 利用者（loadSession 等）に「信用せず完全なトランスクリプトを読み直す」よう知らせる。
  describe('compaction degradation (DAEMON-008)', () => {
    // 【補足】テスト用のフェイク圧縮エンジンを作るヘルパー。overrides で ingest / seedReplayEvents だけ
    // 差し替えられる。`Partial<{...}>` は全プロパティを省略可能にする型、`??` は左辺が null/undefined の
    // ときだけ右辺（vi.fn() のモック）を使う演算子。
    function makeEngine(
      overrides: Partial<{
        ingest: (event: BridgeEvent) => void;
        seedReplayEvents: (events: BridgeEvent[]) => void;
      }> = {},
    ) {
      return {
        ingest: overrides.ingest ?? vi.fn(),
        seedReplayEvents: overrides.seedReplayEvents ?? vi.fn(),
        snapshot: () => ({
          compactedTurns: [],
          liveJournal: [],
          lastEventId: 0,
        }),
        close: vi.fn(),
      };
    }

    // 【補足】ingest() が毎回例外を投げても publish() は例外を出さず、onCompactionError は最初の 1 回だけ
    // （元のエラー付きで）呼ばれ、スナップショットが degraded になることを検証する。
    it('marks the snapshot degraded and fires onCompactionError exactly once when ingest throws', () => {
      const onCompactionError = vi.fn();
      const engine = makeEngine({
        ingest: () => {
          throw new Error('boom');
        },
      });
      const bus = new EventBus(10, undefined, engine, { onCompactionError });

      // publish() keeps its never-throws contract across repeated failures.
      // 日本語訳: 失敗が繰り返されても publish() は never-throws 契約を守る。
      expect(() => bus.publish({ type: 'foo', data: 1 })).not.toThrow();
      expect(() => bus.publish({ type: 'foo', data: 2 })).not.toThrow();

      expect(onCompactionError).toHaveBeenCalledTimes(1);
      expect((onCompactionError.mock.calls[0]![0] as Error).message).toBe(
        'boom',
      );
      expect(bus.snapshotReplay()?.degraded).toBe(true);
    });

    // 【補足】エンジンの seedReplayEvents() が例外を投げても、バスの seedReplayEvents() は例外を出さず degraded になることを検証する。
    it('marks the snapshot degraded when seedReplayEvents throws', () => {
      const onCompactionError = vi.fn();
      const engine = makeEngine({
        seedReplayEvents: () => {
          throw new Error('seed boom');
        },
      });
      const bus = new EventBus(10, undefined, engine, { onCompactionError });

      expect(() =>
        bus.seedReplayEvents([{ type: 'foo', data: 1 }]),
      ).not.toThrow();

      expect(onCompactionError).toHaveBeenCalledTimes(1);
      expect(bus.snapshotReplay()?.degraded).toBe(true);
    });

    // 【補足】正常時は degraded プロパティ自体が存在しない（undefined）ことを検証する。
    it('does not mark degraded on the healthy path', () => {
      const engine = makeEngine();
      const bus = new EventBus(10, undefined, engine);
      bus.publish({ type: 'foo', data: 1 });
      expect(bus.snapshotReplay()?.degraded).toBeUndefined();
    });

    // 【補足】snapshotReplay() の引数省略時は 'full'、'summary' 指定時はそのままエンジンの snapshot() に
    // 渡されることを vi.spyOn で検証する。
    it('defaults replay snapshots to full and forwards summary mode', () => {
      const engine = makeEngine();
      const snapshot = vi.spyOn(engine, 'snapshot');
      const bus = new EventBus(10, undefined, engine);

      bus.snapshotReplay();
      bus.snapshotReplay('summary');

      expect(snapshot).toHaveBeenNthCalledWith(1, 'full');
      expect(snapshot).toHaveBeenNthCalledWith(2, 'summary');
    });

    // 【補足】診断用コールバック onCompactionError 自体が例外を投げても、publish() は例外を出さず
    // degraded は立つことを検証する（診断の失敗で本処理を壊さない）。
    it('survives a throwing onCompactionError callback', () => {
      const engine = makeEngine({
        ingest: () => {
          throw new Error('boom');
        },
      });
      const bus = new EventBus(10, undefined, engine, {
        onCompactionError: () => {
          throw new Error('diagnostics blew up');
        },
      });
      expect(() => bus.publish({ type: 'foo', data: 1 })).not.toThrow();
      expect(bus.snapshotReplay()?.degraded).toBe(true);
    });
  });
});
