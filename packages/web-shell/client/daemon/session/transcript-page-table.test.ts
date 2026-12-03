/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { createDaemonTranscriptStore } from '@qwen-code/sdk/daemon';
import type {
  DaemonEvent,
  DaemonSessionTranscriptPage,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  HistoricalTranscriptPageTable,
  HistoricalTranscriptPageTooLargeError,
  HistoricalTranscriptWindowFullError,
} from './transcript-page-table.js';

// 【補足】このファイルの役割: transcript-page-table.ts の HistoricalTranscriptPageTable（過去ページの
// キャッシュ）の単体テスト。デーモン（daemon）へは通信せず、レスポンス（DaemonSessionTranscriptPage）を
// 手で組み立てて admit*（取り込み）系メソッドに渡し、getSnapshot() の結果（ページ・レンジ・境界）を検証する。
// 主に次の性質を確かめている:
//   1. 重複した記録（recordId）を二重に表示しない（重複排除 / deduplication）
//   2. レンジの端（境界 boundary）が live / cached / loadable / end のどれになるかが正しい
//   3. メモリ予算（maxPages / maxRetainedBytes）を超えたら古いものを追い出す（evict）が、
//      画面にピン留め（setViewportAnchor）・選択（select）中のページは消さない
//   4. 取り込みが失敗したら状態を丸ごと元に戻す（ロールバック。getSnapshot() が同じ参照のまま）
// 用語: 「アンカー型（legacy / anchor）レンジ」= admitAnchor で特定ターンへジャンプして作るもの、
//       「逐次型（sequential）レンジ」= admitBefore でライブ端から遡って作るもの。
// 本番での呼び出し元は turn-navigation-store.ts（そのテストは turn-navigation-store.test.ts）。

// 【補足】テスト用の最小イベント。recordId だけを持つ user_message_chunk を作る。
// `as DaemonEvent` は型アサーション（Java のキャストに近いが実行時チェックはしない）。
function event(recordId: string): DaemonEvent {
  return {
    type: 'user_message_chunk',
    data: { recordId },
  } as DaemonEvent;
}

function recordIdOf(event: DaemonEvent): string {
  return (event.data as { recordId: string }).recordId;
}

// 【補足】1 記録 = 1 ブロックの単純な user ブロックを作る。ブロック ID は `user-<通し番号>`、
// text に recordId を入れておくと、テストで「どの記録が表示されたか」を text で確認できる。
function block(recordId: string, ordinal: number): DaemonTranscriptBlock {
  return {
    id: `user-${ordinal}`,
    kind: 'user',
    text: recordId,
    sourceRecordIds: [recordId],
    clientReceivedAt: ordinal,
    createdAt: ordinal,
    updatedAt: ordinal,
  };
}

// 【補足】デーモンが返すトランスクリプト 1 ページ分のレスポンスを作る。既定は hasMore=false（続き無し）。
// options で targetRecordId / hasOlder / hasMore / nextCursor（続きを取るためのカーソル）を上書きする。
// `...options` はスプレッド構文で、後に書いたプロパティが前の値を上書きする。
function response(
  recordIds: string[],
  options: Partial<DaemonSessionTranscriptPage> = {},
): DaemonSessionTranscriptPage {
  return {
    v: 1,
    sessionId: 'session-1',
    events: recordIds.map(event),
    hasMore: false,
    ...options,
  };
}

// 【補足】テスト対象のテーブルを作る。既定は最大 5 ページ・1 MiB。
// materialize（イベント→ブロック変換）は本番では turn-navigation-store.ts から注入されるが、ここでは
// 「除外対象（excludedRecordIds）以外の記録を 1 件ずつブロックにする」単純なフェイク実装を渡す。
// encounteredRecordIds には除外分も含めた全記録を返す（ライブとの接続判定に使われるため）。
function createTable(options?: { maxPages?: number; maxBytes?: number }) {
  return new HistoricalTranscriptPageTable({
    maxPages: options?.maxPages ?? 5,
    maxRetainedBytes: options?.maxBytes ?? 1024 * 1024,
    materialize(events, nextBlockOrdinal, excludedRecordIds) {
      const encounteredRecordIds = events.map(recordIdOf);
      const retainedEvents = events.filter(
        (item) => !excludedRecordIds.has(recordIdOf(item)),
      );
      return {
        blocks: retainedEvents.map((item, index) =>
          block(recordIdOf(item), nextBlockOrdinal + index),
        ),
        nextBlockOrdinal: nextBlockOrdinal + retainedEvents.length,
        encounteredRecordIds,
      };
    },
  });
}

describe('HistoricalTranscriptPageTable', () => {
  // 【補足】ターンへジャンプ（admitAnchor）したページがライブウィンドウの記録（turn-1, a1）と重なる場合の検証。
  // it.each で hasMore=false / true の 2 通りを実行する（JUnit の @ParameterizedTest 相当）。
  //   - hasMore=false: 続きが無いので newer 境界は 'live'（ライブに接続済み）になる
  //   - hasMore=true : デーモン側にまだ続きページがあるので 'loadable'（カーソル 'forward'）のまま
  // どちらでもライブと重複する turn-1 / a1 はページから除かれ、同じ要求を再度 admitAnchor しても
  // 同じ位置（target）が返り、境界も変わらない（冪等）ことを確かめる。
  it.each([false, true])(
    'keeps exact anchors connected to live unless a forward page remains (hasMore=%s)',
    (hasMore) => {
      const table = createTable();
      table.setLiveRecordIds(['turn-1', 'a1']);
      const page = response(['turn-0', 'a0', 'turn-1', 'a1'], {
        targetRecordId: 'turn-0',
        hasMore,
        ...(hasMore ? { nextCursor: 'forward' } : {}),
      });
      const target = table.admitAnchor(0, 'turn-0', 's', page, 'a0');
      expect(table.getSnapshot().ranges[0]?.newer).toEqual(
        hasMore
          ? { kind: 'loadable', request: { kind: 'cursor', cursor: 'forward' } }
          : { kind: 'live' },
      );
      expect([
        ...table.getSnapshot().pages.get(target.pageId)!.recordIds,
      ]).toEqual(['turn-0', 'a0']);
      expect(table.admitAnchor(0, 'turn-0', 's', page)).toEqual(target);
      expect(table.getSnapshot().ranges[0]?.newer.kind).toBe(
        hasMore ? 'loadable' : 'live',
      );
    },
  );

  // 【補足】ライブ端から遡るページ（admitBefore）をピン留めした後、スナップショット ID だけ変わった（s1→s2）
  // 同じ起点の要求が来ても、新しいページを作らず既存の結果を再利用し、状態（スナップショット参照）も
  // 一切変えないことを検証する。maxPages=1 なので、もし作り直すとピン留めページと衝突してしまう。
  it('reuses the pinned live join after a fresh snapshot of the same lineage', () => {
    const table = createTable({ maxPages: 1 });
    const first = table.admitBefore('live', 's1', response(['old']))!;
    table.setViewportAnchor('one', first.pageId);
    const before = table.getSnapshot();
    expect(table.admitBefore('live', 's2', response(['old']))).toEqual(first);
    expect(table.getSnapshot()).toBe(before);
  });

  // 【補足】逐次型レンジ（admitBefore で作成）は findTurn（ターン検索。アンカー型レンジ専用）の対象外であり、
  // 同じ記録を含むアンカー型レンジを別途作っても混ざらず、2 つの独立したレンジになることを検証する。
  it('keeps sequential ranges out of legacy turn lookup and cached links', () => {
    const table = createTable();
    const sequential = table.admitBefore('live', 's', response(['old']))!;
    expect(table.findTurn('old')).toBeUndefined();
    const legacy = table.admitAnchor(
      0,
      'old',
      's',
      response(['old'], { targetRecordId: 'old' }),
    );
    expect(legacy.rangeId).not.toBe(sequential.rangeId);
    expect(table.getSnapshot().ranges).toHaveLength(2);
  });

  // 【補足】複数のビューポート（'one' と 'two'）がそれぞれ別ページをピン留めしているとき、maxPages=2 を
  // 超える 3 ページ目の取り込みは WindowFullError で失敗し、状態が完全に元へ戻る（ロールバック）ことを検証する。
  // その後 'one' のピンを外すと取り込みは成功し、ピンの無い最新側ページ（first）が追い出される。
  // 追い出しで newer 側が欠けたので、newer 境界は「ライブ端と 'b' の間のギャップ（gap）」を読み込む
  // loadable 要求になる。
  it('protects independent viewport pins and rolls back a full admission', () => {
    const table = createTable({ maxPages: 2 });
    const first = table.admitBefore(
      'live',
      's',
      response(['a'], { hasMore: true, nextCursor: 'older-a' }),
    )!;
    table.setViewportAnchor('one', first.pageId);
    table.beginBoundaryLoad(first.rangeId, 'older');
    table.admitBoundary(
      first.rangeId,
      'older',
      's',
      response(['b'], { hasMore: true, nextCursor: 'older-b' }),
    );
    const secondPage = table.getSnapshot().ranges[0]!.pageIds[0]!;
    table.setViewportAnchor('two', secondPage);
    table.beginBoundaryLoad(first.rangeId, 'older');
    const before = table.getSnapshot();
    expect(() =>
      table.admitBoundary(first.rangeId, 'older', 's', response(['c'])),
    ).toThrow(HistoricalTranscriptWindowFullError);
    expect(table.getSnapshot()).toBe(before);
    table.setViewportAnchor('one');
    table.admitBoundary(first.rangeId, 'older', 's', response(['c']));
    expect(table.getSnapshot().pages.has(secondPage)).toBe(true);
    expect(table.getSnapshot().pages.has(first.pageId)).toBe(false);
    expect(table.getSnapshot().ranges[0]?.newer).toMatchObject({
      kind: 'loadable',
      request: { kind: 'gap', anchorRecordId: 'live', afterRecordId: 'b' },
    });
  });

  // 【補足】ピン留めされたアンカー型レンジ（a, b）と記録 'b' が重なる新しいアンカー（b, c）を読み込もうとすると、
  // 既存レンジを置き換える必要があるがピン留め中なので WindowFullError になり、状態は変わらないことを検証する。
  // 読者が見ているページが突然消える（スクロール位置が飛ぶ）のを防ぐための保護。
  it('does not replace a pinned legacy range during an overlapping anchor load', () => {
    const table = createTable();
    const target = table.admitAnchor(
      0,
      'a',
      's',
      response(['a', 'b'], { targetRecordId: 'a' }),
    );
    table.setViewportAnchor('reader', target.pageId);
    const before = table.getSnapshot();
    expect(() =>
      table.admitAnchor(
        2,
        'c',
        's',
        response(['b', 'c'], { targetRecordId: 'c' }),
      ),
    ).toThrow(HistoricalTranscriptWindowFullError);
    expect(table.getSnapshot()).toBe(before);
  });

  // 【補足】上のテストの逐次型版。ピン留め中の逐次型レンジ（b, c）と重なる履歴（a, b）を別起点から開くと
  // 失敗して元の表示（b, c）が保たれる。ピンを外した後は、重なる旧レンジが新レンジ（a, b）に置き換わる。
  it('preserves a pinned sequential range when another viewport opens overlapping history', () => {
    const table = createTable();
    const target = table.admitBefore('live', 's', response(['b', 'c']))!;
    table.setViewportAnchor('reader', target.pageId);
    const before = table.getSnapshot();

    expect(() => table.admitBefore('c', 's', response(['a', 'b']))).toThrow(
      HistoricalTranscriptWindowFullError,
    );
    expect(table.getSnapshot()).toBe(before);
    expect(
      table
        .getSnapshot()
        .pages.get(target.pageId)
        ?.blocks.map((b) => b.text),
    ).toEqual(['b', 'c']);

    table.setViewportAnchor('reader');
    const replacement = table.admitBefore('c', 's', response(['a', 'b']))!;
    expect(table.getSnapshot().pages.has(target.pageId)).toBe(false);
    expect(
      table
        .getSnapshot()
        .pages.get(replacement.pageId)
        ?.blocks.map((b) => b.text),
    ).toEqual(['a', 'b']);
  });

  // 【補足】cancelBoundaryLoad は「読み込みを開始した要求オブジェクトそのもの（参照が同一）」のときだけ効くことを検証する。
  // `{ ...request }` は中身が同じでも別オブジェクトなので無視される（古い・別の読み込みのキャンセルが
  // 新しい読み込みを誤って取り消さないため）。本物の要求でキャンセルすると loading → loadable に戻り、
  // 次の beginBoundaryLoad は同じ要求オブジェクトを返す（ページ自体は変更されない）。
  it('cancels a boundary load only for the owning request identity', () => {
    const table = createTable();
    const target = table.admitBefore(
      'live',
      's',
      response(['b'], { hasMore: true, nextCursor: 'older' }),
    )!;
    const request = table.beginBoundaryLoad(target.rangeId, 'older')!;
    const loading = table.getSnapshot();

    table.cancelBoundaryLoad(target.rangeId, 'older', { ...request });
    expect(table.getSnapshot()).toBe(loading);
    expect(table.getSnapshot().ranges[0]?.older.kind).toBe('loading');

    table.cancelBoundaryLoad(target.rangeId, 'older', request);
    expect(table.getSnapshot().ranges[0]?.older).toEqual({
      kind: 'loadable',
      request,
    });
    expect(table.getSnapshot().pages.get(target.pageId)).toBe(
      loading.pages.get(target.pageId),
    );
    expect(table.beginBoundaryLoad(target.rangeId, 'older')).toBe(request);
  });

  // 【補足】アンカー型（a, b → 続きで c, d）と逐次型（c, d → 遡って a, b）が同じ記録を含んでも、
  // 種類（origin family）が違うレンジ同士は重複排除・接続の対象にしないことを検証する。
  // 結果として両レンジが a〜d の 4 記録をそれぞれ独立に保持し、ページは計 4 枚になる。
  it('retains colliding continuation records independently in both origin families', () => {
    const table = createTable();
    const legacy = table.admitAnchor(
      0,
      'a',
      's',
      response(['a', 'b'], {
        targetRecordId: 'a',
        hasMore: true,
        nextCursor: 'legacy-newer',
      }),
    );
    const sequential = table.admitBefore(
      'live',
      's',
      response(['c', 'd'], { hasMore: true, nextCursor: 'sequential-older' }),
    )!;

    table.beginBoundaryLoad(sequential.rangeId, 'older');
    table.admitBoundary(sequential.rangeId, 'older', 's', response(['a', 'b']));
    table.beginBoundaryLoad(legacy.rangeId, 'newer');
    table.admitBoundary(legacy.rangeId, 'newer', 's', response(['c', 'd']));

    const snapshot = table.getSnapshot();
    expect(snapshot.ranges).toHaveLength(2);
    for (const range of snapshot.ranges) {
      expect(range.pageIds).toHaveLength(2);
      expect(
        range.pageIds.flatMap((id) =>
          snapshot.pages.get(id)!.blocks.map((b) => b.text),
        ),
      ).toEqual(['a', 'b', 'c', 'd']);
    }
    expect(
      snapshot.ranges.find((r) => r.id === sequential.rangeId)?.older,
    ).toEqual({ kind: 'end' });
    expect(snapshot.ranges.find((r) => r.id === legacy.rangeId)?.newer).toEqual(
      {
        kind: 'end',
      },
    );
    expect(snapshot.pages.size).toBe(4);
  });

  // 【補足】ライブウィンドウが先へ進んで（live-1 → live-2）、ライブ端との間に隙間ができた場合の回復を検証する。
  // reopenLiveBoundary で newer 境界を「live-2 の手前（beforeAnchor）から 'a' の後までのギャップ」要求に戻し、
  // その応答（a, live-1）を取り込むと、既知の 'a' は除外されて live-1 だけが追加され、境界は再び 'live' になる。
  it('reopens a trimmed live edge with a fresh before-origin and exact retained record', () => {
    const table = createTable();
    const target = table.admitBefore('live-1', 's1', response(['a']))!;
    table.reopenLiveBoundary(target.rangeId, 'live-2', 's2');
    expect(table.beginBoundaryLoad(target.rangeId, 'newer')).toEqual({
      kind: 'gap',
      anchorRecordId: 'live-2',
      beforeAnchor: true,
      afterRecordId: 'a',
      snapshot: 's2',
    });
    table.admitBoundary(
      target.rangeId,
      'newer',
      's2',
      response(['a', 'live-1']),
      { excludedRecordIds: ['a'], fromAnchor: true },
    );
    expect(table.getSnapshot().ranges[0]?.newer.kind).toBe('live');
    expect(
      [...table.getSnapshot().pages.values()].flatMap((page) => [
        ...page.recordIds,
      ]),
    ).toEqual(['a', 'live-1']);
  });

  // 【補足】ギャップ回復の応答に新しい記録が無く、しかも hasMore/nextCursor が付いていても、
  // アンカー側から到達した（fromAnchor=true）なら境界は 'live' とする。そのカーソルは「過去方向」のものなので、
  // newer 側のカーソルとして使うと逆向きに読み込んでしまうため、採用してはいけない。
  it('treats an empty before-origin recovery as live, never as a backward newer cursor', () => {
    const table = createTable();
    const target = table.admitBefore('live-1', 's1', response(['a']))!;
    table.reopenLiveBoundary(target.rangeId, 'live-2', 's2');
    table.beginBoundaryLoad(target.rangeId, 'newer');
    table.admitBoundary(
      target.rangeId,
      'newer',
      's2',
      response(['a'], { hasMore: true, nextCursor: 'backward' }),
      { excludedRecordIds: ['a'], fromAnchor: true },
    );
    expect(table.getSnapshot().ranges[0]?.newer.kind).toBe('live');
  });

  // 【補足】maxPages=0 のような不正な容量はコンストラクタで RangeError にする（設定ミスを早期に検出）。
  it('rejects an invalid page capacity at construction', () => {
    expect(() => createTable({ maxPages: 0 })).toThrow(RangeError);
  });

  // 【補足】予算ぎりぎりの状態で「新規記録 0 件だが巨大なカーソルを持つ」newer 応答を受けた場合の検証。
  // 手順: baseline で 2 ページ分の保持バイトを測り、その +10 バイトを予算にしたテーブルで同じ状態を作る。
  // 巨大カーソルを保持すると予算超過になるため末尾ページ（turn-2）が追い出され、newer 境界は
  // 残ったページ（history-page-1）の直後を指す元のカーソル 'after-1' に戻る。
  // その後 'after-1' で再読み込みすれば turn-2 が正しく復元できる（データが欠けない）ことも確かめる。
  it('restores the retained forward cursor when an empty newer response evicts the tail', () => {
    const populate = (table: HistoricalTranscriptPageTable) => {
      const target = table.admitAnchor(
        1,
        'turn-1',
        'snapshot-1',
        response(['turn-1'], {
          targetRecordId: 'turn-1',
          hasMore: true,
          nextCursor: 'after-1',
        }),
      );
      table.beginBoundaryLoad(target.rangeId, 'newer');
      table.admitBoundary(
        target.rangeId,
        'newer',
        'snapshot-1',
        response(['turn-2'], { hasMore: true, nextCursor: 'after-2' }),
      );
      return target;
    };
    const baseline = createTable();
    populate(baseline);
    const maxBytes = baseline.getSnapshot().retainedBytes + 10;
    const table = createTable({ maxBytes });
    const target = populate(table);
    table.beginBoundaryLoad(target.rangeId, 'newer');
    table.admitBoundary(
      target.rangeId,
      'newer',
      'snapshot-1',
      response(['turn-1', 'turn-2'], {
        hasMore: true,
        nextCursor: 'x'.repeat(1000),
      }),
    );
    expect(table.getSnapshot().ranges[0]).toMatchObject({
      pageIds: ['history-page-1'],
      newer: {
        kind: 'loadable',
        request: { kind: 'cursor', cursor: 'after-1' },
      },
    });
    expect(table.getSnapshot().retainedBytes).toBeLessThanOrEqual(maxBytes);
    expect(table.beginBoundaryLoad(target.rangeId, 'newer')).toEqual({
      kind: 'cursor',
      cursor: 'after-1',
    });
    table.admitBoundary(
      target.rangeId,
      'newer',
      'snapshot-1',
      response(['turn-2']),
    );
    expect(
      [...table.getSnapshot().pages.values()].flatMap((page) => [
        ...page.recordIds,
      ]),
    ).toEqual(['turn-1', 'turn-2']);
  });

  // 【補足】アンカー取り込みの基本形。hasOlder=true なら older 境界は「turn-10 より古い記録」を要求する loadable、
  // hasMore=true なら newer 境界はカーソル 'next-1' の loadable になる（要求は凍結＝後で同条件で再要求できる）。
  // ブロック ID は「ページ ID:元のブロック ID」（history-page-1:user-1）に名前空間化される。
  // 同じターンを再度取り込んでもキャッシュ済みの位置を返し、ページは増えない。
  it('admits an exact anchor with frozen older and newer boundaries', () => {
    const table = createTable();
    const target = table.admitAnchor(
      10,
      'turn-10',
      'snapshot-1',
      response(['turn-10', 'answer-10'], {
        targetRecordId: 'turn-10',
        hasOlder: true,
        hasMore: true,
        nextCursor: 'next-1',
      }),
    );

    expect(target.blockId).toBe('history-page-1:user-1');
    expect(
      table.admitAnchor(
        10,
        'turn-10',
        'snapshot-1',
        response(['turn-10'], { targetRecordId: 'turn-10' }),
      ),
    ).toEqual(target);
    expect(table.getSnapshot().pages.size).toBe(1);
    expect(table.getSnapshot().ranges[0]).toMatchObject({
      anchorOrdinal: 10,
      older: {
        kind: 'loadable',
        request: {
          kind: 'older',
          beforeRecordId: 'turn-10',
          snapshot: 'snapshot-1',
        },
      },
      newer: {
        kind: 'loadable',
        request: { kind: 'cursor', cursor: 'next-1' },
      },
    });
  });

  // 【補足】応答の targetRecordId が要求したターンと違う場合、または対象記録がブロックに変換できなかった場合に
  // エラーにし、途中まで作ったレンジを残さない（原子的 atomic）ことを検証する。
  it('rejects a wrong or unmaterialized target atomically', () => {
    const table = createTable();

    expect(() =>
      table.admitAnchor(
        1,
        'turn-1',
        'snapshot-1',
        response(['other'], { targetRecordId: 'other' }),
      ),
    ).toThrow('did not contain its target');
    expect(() =>
      table.admitAnchor(
        1,
        'turn-1',
        'snapshot-1',
        response(['other'], { targetRecordId: 'turn-1' }),
      ),
    ).toThrow('could not be materialized');
    expect(table.getSnapshot().ranges).toHaveLength(0);
  });

  // 【補足】newer 境界を 'live' にするのは、ページの記録がライブウィンドウの記録と実際に重なったときだけ。
  // 重ならず続きも無いなら 'end'（ライブと繋がっている保証が無いので勝手に接続扱いしない）。
  it('marks the newer boundary live only after exact live overlap', () => {
    const isolated = createTable();
    isolated.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], { targetRecordId: 'turn-1' }),
    );
    expect(isolated.getSnapshot().ranges[0]?.newer).toEqual({ kind: 'end' });

    const overlapping = createTable();
    overlapping.setLiveRecordIds(['turn-2']);
    overlapping.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1', 'turn-2'], { targetRecordId: 'turn-1' }),
    );
    expect(overlapping.getSnapshot().ranges[0]?.newer).toEqual({
      kind: 'live',
    });
  });

  // 【補足】続きの読み込み（newer 方向）の応答に既に表示済みの記録（turn-1）が含まれていても、
  // 新ページには新しい記録（turn-2）だけが入ること（重複排除）を検証する。ブロックの通し番号も続きから振られる。
  it('deduplicates exact record overlap during continuation', () => {
    const table = createTable();
    const target = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], {
        targetRecordId: 'turn-1',
        hasMore: true,
        nextCursor: 'next-1',
      }),
    );
    expect(table.beginBoundaryLoad(target.rangeId, 'newer')).toEqual({
      kind: 'cursor',
      cursor: 'next-1',
    });

    table.admitBoundary(
      target.rangeId,
      'newer',
      'snapshot-1',
      response(['turn-1', 'turn-2']),
    );

    const range = table.getSnapshot().ranges[0]!;
    expect(range.pageIds).toHaveLength(2);
    const continued = table.getSnapshot().pages.get(range.pageIds[1]!);
    expect([...continued!.recordIds]).toEqual(['turn-2']);
    expect(continued!.blocks[0]?.id).toBe('history-page-2:user-2');
  });

  // 【補足】応答が既知の記録だけ（新規 0 件）でも、次のカーソル（next-2）へは進めることを検証する。
  // 進めないと同じカーソルで同じページを読み続ける無限ループになる。
  it('advances a newer cursor when a page contains only known overlap', () => {
    const table = createTable();
    const target = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], {
        targetRecordId: 'turn-1',
        hasMore: true,
        nextCursor: 'next-1',
      }),
    );
    table.beginBoundaryLoad(target.rangeId, 'newer');

    table.admitBoundary(
      target.rangeId,
      'newer',
      'snapshot-1',
      response(['turn-1'], { hasMore: true, nextCursor: 'next-2' }),
    );

    expect(table.getSnapshot().ranges[0]?.newer).toEqual({
      kind: 'loadable',
      request: { kind: 'cursor', cursor: 'next-2' },
    });
  });

  // 【補足】上と同じことを older（過去）方向で検証する。新規ブロックが無くても、older 境界は
  // 応答のカーソル（backward-2）による loadable 要求に進み、次の beginBoundaryLoad でそれが返る。
  it('advances a backward cursor when an older page has no new blocks', () => {
    const table = createTable();
    const target = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], {
        targetRecordId: 'turn-1',
        hasOlder: true,
      }),
    );
    table.beginBoundaryLoad(target.rangeId, 'older');

    table.admitBoundary(
      target.rangeId,
      'older',
      'snapshot-1',
      response(['turn-1'], { hasMore: true, nextCursor: 'backward-2' }),
    );

    expect(table.getSnapshot().ranges[0]?.older).toEqual({
      kind: 'loadable',
      request: { kind: 'cursor', cursor: 'backward-2' },
    });
    expect(table.beginBoundaryLoad(target.rangeId, 'older')).toEqual({
      kind: 'cursor',
      cursor: 'backward-2',
    });
  });

  // 【補足】実際の materialize は連続する記録を 1 ブロックにまとめる（例: ストリーミングの分割チャンクを結合）ことがある。
  // ここでは「残った記録を全部 '+' で連結した 1 ブロック」を作るフェイクを使い、既知の記録（turn-1）は
  // 変換「前」に除外されるので、新ブロックは 'turn-1+turn-2' ではなく 'turn-2' だけになることを検証する。
  it('filters overlapping records before materialization can merge them', () => {
    const table = new HistoricalTranscriptPageTable({
      maxPages: 5,
      maxRetainedBytes: 1024 * 1024,
      materialize(events, nextBlockOrdinal, excludedRecordIds) {
        const encounteredRecordIds = events.map(recordIdOf);
        const retainedRecordIds = encounteredRecordIds.filter(
          (recordId) => !excludedRecordIds.has(recordId),
        );
        return {
          blocks:
            retainedRecordIds.length === 0
              ? []
              : [
                  {
                    ...block(retainedRecordIds[0]!, nextBlockOrdinal),
                    text: retainedRecordIds.join('+'),
                    sourceRecordIds: retainedRecordIds,
                  },
                ],
          nextBlockOrdinal:
            nextBlockOrdinal + (retainedRecordIds.length > 0 ? 1 : 0),
          encounteredRecordIds,
        };
      },
    });
    const target = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], {
        targetRecordId: 'turn-1',
        hasMore: true,
        nextCursor: 'next-1',
      }),
    );
    table.beginBoundaryLoad(target.rangeId, 'newer');

    table.admitBoundary(
      target.rangeId,
      'newer',
      'snapshot-1',
      response(['turn-1', 'turn-2']),
    );

    const range = table.getSnapshot().ranges[0]!;
    const continued = table.getSnapshot().pages.get(range.pageIds[1]!);
    expect(continued?.blocks[0]).toMatchObject({
      text: 'turn-2',
      sourceRecordIds: ['turn-2'],
    });
  });

  // 【補足】newer 方向の続きがライブウィンドウの記録（live-turn）に到達したら、hasMore=true でも境界を 'live' にして
  // 読み込みを止め、ライブ側にある記録はページへ入れない（ライブ表示と二重にならない）ことを検証する。
  it('stops newer continuation when it reaches the live window', () => {
    const table = createTable();
    const target = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], {
        targetRecordId: 'turn-1',
        hasMore: true,
        nextCursor: 'next-1',
      }),
    );
    table.setLiveRecordIds(['live-turn']);
    table.beginBoundaryLoad(target.rangeId, 'newer');

    table.admitBoundary(
      target.rangeId,
      'newer',
      'snapshot-1',
      response(['turn-2', 'live-turn'], {
        hasMore: true,
        nextCursor: 'next-2',
      }),
    );

    const snapshot = table.getSnapshot();
    const range = snapshot.ranges[0]!;
    expect(range.newer).toEqual({ kind: 'live' });
    expect([...snapshot.pages.get(range.pageIds[1]!)!.recordIds]).toEqual([
      'turn-2',
    ]);
  });

  // 【補足】レンジ first の続きを読んだら、別にキャッシュ済みのレンジ second の先頭（turn-2）とちょうど重なった場合、
  // first の newer 境界を { kind: 'cached', rangeId: second } にして 2 つを接続する（同じデータを再取得しない）。
  it('links an exact overlap to a separately cached range', () => {
    const table = createTable();
    const first = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], {
        targetRecordId: 'turn-1',
        hasMore: true,
        nextCursor: 'next-1',
      }),
    );
    const second = table.admitAnchor(
      2,
      'turn-2',
      'snapshot-1',
      response(['turn-2'], { targetRecordId: 'turn-2' }),
    );
    table.beginBoundaryLoad(first.rangeId, 'newer');

    table.admitBoundary(
      first.rangeId,
      'newer',
      'snapshot-1',
      response(['turn-2'], { hasMore: true, nextCursor: 'next-2' }),
    );

    expect(table.getSnapshot().ranges[0]?.newer).toEqual({
      kind: 'cached',
      rangeId: second.rangeId,
    });
  });

  // 【補足】続きが別レンジの「途中」（answer-2。先頭は turn-2）に重なっただけでは接続しない。
  // 途中に繋ぐと turn-2 を飛ばしてしまうため、境界は 'end' にする。
  it('does not link a continuation to the middle of a cached range', () => {
    const table = createTable();
    const first = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], {
        targetRecordId: 'turn-1',
        hasMore: true,
        nextCursor: 'next-1',
      }),
    );
    table.admitAnchor(
      2,
      'turn-2',
      'snapshot-1',
      response(['turn-2', 'answer-2'], { targetRecordId: 'turn-2' }),
    );
    table.beginBoundaryLoad(first.rangeId, 'newer');

    table.admitBoundary(
      first.rangeId,
      'newer',
      'snapshot-1',
      response(['answer-2']),
    );

    expect(table.getSnapshot().ranges[0]?.newer).toEqual({ kind: 'end' });
  });

  // 【補足】別レンジの端（turn-2）と重なっても、その後ろに未知の記録（turn-between）が続くなら、
  // 単純な接続では表現できないので接続しない。未知の記録は first レンジ側に取り込まれ、findTurn で見つかる。
  it('does not link when unknown records follow the cached edge overlap', () => {
    const table = createTable();
    const first = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], {
        targetRecordId: 'turn-1',
        hasMore: true,
        nextCursor: 'next-1',
      }),
    );
    table.admitAnchor(
      2,
      'turn-2',
      'snapshot-1',
      response(['turn-2'], { targetRecordId: 'turn-2' }),
    );
    table.beginBoundaryLoad(first.rangeId, 'newer');

    table.admitBoundary(
      first.rangeId,
      'newer',
      'snapshot-1',
      response(['turn-2', 'turn-between']),
    );

    expect(table.getSnapshot().ranges[0]?.newer).toEqual({ kind: 'end' });
    expect(table.findTurn('turn-between')).toMatchObject({
      rangeId: first.rangeId,
    });
  });

  // 【補足】first → second に cached 接続した後、second の older 側に新しいページ（turn-between）が足されると
  // second の先頭が変わり接続が成り立たなくなる。そのとき first の newer 境界は接続前のカーソル要求（next-1）に戻る。
  it('restores an incoming boundary when the cached range edge changes', () => {
    const table = createTable();
    const first = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], {
        targetRecordId: 'turn-1',
        hasMore: true,
        nextCursor: 'next-1',
      }),
    );
    const second = table.admitAnchor(
      2,
      'turn-2',
      'snapshot-1',
      response(['turn-2'], {
        targetRecordId: 'turn-2',
        hasOlder: true,
      }),
    );
    table.beginBoundaryLoad(first.rangeId, 'newer');
    table.admitBoundary(
      first.rangeId,
      'newer',
      'snapshot-1',
      response(['turn-2']),
    );
    expect(table.getSnapshot().ranges[0]?.newer.kind).toBe('cached');

    table.select(second.rangeId, second.pageId);
    table.beginBoundaryLoad(second.rangeId, 'older');
    table.admitBoundary(
      second.rangeId,
      'older',
      'snapshot-1',
      response(['turn-between']),
    );

    expect(table.getSnapshot().ranges[0]?.newer).toEqual({
      kind: 'loadable',
      request: { kind: 'cursor', cursor: 'next-1' },
    });
  });

  // 【補足】接続先のレンジが追い出された（maxPages=2 で turn-3 を追加）場合も、接続元の境界は
  // 元の取得要求（next-1）に戻る。存在しないレンジ ID を指したままだと続きを辿れなくなるため。
  it('restores the fetch boundary when its cached range is evicted', () => {
    const table = createTable({ maxPages: 2 });
    const first = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], {
        targetRecordId: 'turn-1',
        hasMore: true,
        nextCursor: 'next-1',
      }),
    );
    table.admitAnchor(
      2,
      'turn-2',
      'snapshot-1',
      response(['turn-2'], { targetRecordId: 'turn-2' }),
    );
    table.beginBoundaryLoad(first.rangeId, 'newer');
    table.admitBoundary(
      first.rangeId,
      'newer',
      'snapshot-1',
      response(['turn-2']),
    );

    table.admitAnchor(
      3,
      'turn-3',
      'snapshot-1',
      response(['turn-3'], { targetRecordId: 'turn-3' }),
    );

    expect(table.getSnapshot().ranges[0]?.newer).toEqual({
      kind: 'loadable',
      request: { kind: 'cursor', cursor: 'next-1' },
    });
  });

  // 【補足】接続（cached リンク）を張ると保持バイトが予算を超える場合、選択されていない接続先レンジを追い出し、
  // 接続元の境界は元のカーソル要求に戻る。probe テーブルで「接続前」の保持バイトを測り、それを予算にしている。
  it('evicts a cached link target when the link exceeds the byte budget', () => {
    const prepare = (table: HistoricalTranscriptPageTable) => {
      const first = table.admitAnchor(
        1,
        'turn-1',
        'snapshot-1',
        response(['turn-1'], {
          targetRecordId: 'turn-1',
          hasMore: true,
          nextCursor: 'next-1',
        }),
      );
      table.admitAnchor(
        2,
        'turn-2',
        'snapshot-1',
        response(['turn-2'], { targetRecordId: 'turn-2' }),
      );
      table.select(first.rangeId, first.pageId);
      table.beginBoundaryLoad(first.rangeId, 'newer');
      return first;
    };
    const probe = createTable();
    prepare(probe);
    const table = createTable({
      maxBytes: probe.getSnapshot().retainedBytes,
    });
    const first = prepare(table);

    table.admitBoundary(
      first.rangeId,
      'newer',
      'snapshot-1',
      response(['turn-2']),
    );

    expect(table.getSnapshot().retainedBytes).toBeLessThanOrEqual(
      probe.getSnapshot().retainedBytes,
    );
    expect(table.getSnapshot().ranges).toHaveLength(1);
    expect(table.getSnapshot().ranges[0]?.newer).toEqual({
      kind: 'loadable',
      request: { kind: 'cursor', cursor: 'next-1' },
    });
  });

  // 【補足】ページ上限を超えたら、最も長くアクセスされていない（LRU: Least Recently Used）非アクティブなレンジから追い出す。
  it('evicts the least recently used inactive range', () => {
    const table = createTable({ maxPages: 2 });
    const first = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], { targetRecordId: 'turn-1' }),
    );
    table.admitAnchor(
      2,
      'turn-2',
      'snapshot-1',
      response(['turn-2'], { targetRecordId: 'turn-2' }),
    );
    table.admitAnchor(
      3,
      'turn-3',
      'snapshot-1',
      response(['turn-3'], { targetRecordId: 'turn-3' }),
    );

    expect(table.getSnapshot().ranges).toHaveLength(2);
    expect(
      table.getSnapshot().ranges.some((item) => item.id === first.rangeId),
    ).toBe(false);
  });

  // 【補足】選択されていない（inactive）レンジの続きを読み込んで上限を超えた場合は、ユーザーが見ている
  // 選択中レンジ（最後に admitAnchor した selected）を残し、inactive レンジのほうを丸ごと捨てる。
  it('keeps the selected range when an inactive continuation exceeds budget', () => {
    const table = createTable({ maxPages: 2 });
    const inactive = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], {
        targetRecordId: 'turn-1',
        hasMore: true,
        nextCursor: 'next-1',
      }),
    );
    const selected = table.admitAnchor(
      2,
      'turn-2',
      'snapshot-1',
      response(['turn-2'], { targetRecordId: 'turn-2' }),
    );
    table.beginBoundaryLoad(inactive.rangeId, 'newer');

    table.admitBoundary(
      inactive.rangeId,
      'newer',
      'snapshot-1',
      response(['turn-1-next']),
    );

    expect(table.getSnapshot().ranges.map((range) => range.id)).toEqual([
      selected.rangeId,
    ]);
    expect(table.findTurn('turn-2')).toEqual(selected);
  });

  // 【補足】1 つのレンジ内でページが上限を超えた場合、先頭（最古）のページを追い出し、
  // older 境界を「新しい先頭（turn-2）より古い記録」を要求する loadable に作り直す（後で再読み込み可能にする）。
  // 途中の findTurn('turn-2') は turn-2 のページを選択して、追い出し対象から外すための操作。
  it('restores the older boundary when a head page is evicted', () => {
    const table = createTable({ maxPages: 2 });
    const target = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], {
        targetRecordId: 'turn-1',
        hasMore: true,
        nextCursor: 'next-1',
      }),
    );
    table.beginBoundaryLoad(target.rangeId, 'newer');
    table.admitBoundary(
      target.rangeId,
      'newer',
      'snapshot-1',
      response(['turn-2'], { hasMore: true, nextCursor: 'next-2' }),
    );
    table.findTurn('turn-2');
    table.beginBoundaryLoad(target.rangeId, 'newer');
    table.admitBoundary(
      target.rangeId,
      'newer',
      'snapshot-1',
      response(['turn-3'], { hasMore: false }),
    );

    expect(table.getSnapshot().ranges[0]).toMatchObject({
      pageIds: ['history-page-2', 'history-page-3'],
      older: {
        kind: 'loadable',
        request: {
          kind: 'older',
          beforeRecordId: 'turn-2',
          snapshot: 'snapshot-1',
        },
      },
      newer: { kind: 'end' },
    });
  });

  // 【補足】1 ページだけで予算（1 バイト）を超える場合は PageTooLargeError を投げ、状態は空のまま変えない。
  it('rejects an over-budget page without changing readable state', () => {
    const table = createTable({ maxBytes: 1 });
    expect(() =>
      table.admitAnchor(
        1,
        'turn-1',
        'snapshot-1',
        response(['turn-1'], { targetRecordId: 'turn-1' }),
      ),
    ).toThrow(HistoricalTranscriptPageTooLargeError);
    expect(table.getSnapshot()).toMatchObject({
      retainedBytes: 0,
      ranges: [],
    });
  });

  // 【補足】境界に保持するカーソル文字列（ここでは 1000 文字）も保持バイトに数えることを検証する。
  // カーソルはデーモンが返す不透明な文字列で、大きくなり得るため、数えないとメモリ予算をすり抜ける。
  it('counts retained boundary tokens against the byte budget', () => {
    const table = createTable({ maxBytes: 1000 });

    expect(() =>
      table.admitAnchor(
        1,
        'turn-1',
        'snapshot-1',
        response(['turn-1'], {
          targetRecordId: 'turn-1',
          hasMore: true,
          nextCursor: 'x'.repeat(1000),
        }),
      ),
    ).toThrow(HistoricalTranscriptPageTooLargeError);
    expect(table.getSnapshot()).toMatchObject({
      retainedBytes: 0,
      ranges: [],
    });
  });

  // 【補足】ページが 1 枚しかなく追い出せない状態で、新規 0 件＋巨大カーソルの応答を受けると WindowFullError になり、
  // 状態はロールバックされ予算内に収まったままになる。呼び出し側は failBoundaryLoad で境界を
  // 'error'（retryable=true、元の要求を保持）にでき、後で同じ要求を再試行できる。
  it('restores the prior boundary when an empty continuation token is too large', () => {
    const baseline = createTable();
    baseline.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], {
        targetRecordId: 'turn-1',
        hasMore: true,
        nextCursor: 'next-1',
      }),
    );
    const maxBytes = baseline.getSnapshot().retainedBytes + 10;
    const table = createTable({ maxBytes });
    const target = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1'], {
        targetRecordId: 'turn-1',
        hasMore: true,
        nextCursor: 'next-1',
      }),
    );
    const request = table.beginBoundaryLoad(target.rangeId, 'newer')!;

    expect(() =>
      table.admitBoundary(
        target.rangeId,
        'newer',
        'snapshot-1',
        response(['turn-1'], {
          hasMore: true,
          nextCursor: 'x'.repeat(1000),
        }),
      ),
    ).toThrow(HistoricalTranscriptWindowFullError);

    expect(table.getSnapshot().retainedBytes).toBeLessThanOrEqual(maxBytes);
    table.failBoundaryLoad(target.rangeId, 'newer', request, true);
    expect(table.getSnapshot().ranges[0]?.newer).toMatchObject({
      kind: 'error',
      retryable: true,
      request,
    });
  });

  // 【補足】上の older 方向版。older 側の先頭ページ（history-page-2）を選択した状態で、巨大な older カーソルを
  // 保持すると予算超過になる場合、newer 側のページ（turn-3 の history-page-1）を捨てて辻褄を合わせるのではなく、
  // エラーにして 2 ページとも保持し続けることを検証する（ジャンプ先 turn-3 が消えないように）。
  it('preserves newer pages when an empty older cursor exceeds the budget', () => {
    const populate = (table: HistoricalTranscriptPageTable) => {
      const target = table.admitAnchor(
        3,
        'turn-3',
        'snapshot-1',
        response(['turn-3'], {
          targetRecordId: 'turn-3',
          hasOlder: true,
        }),
      );
      table.beginBoundaryLoad(target.rangeId, 'older');
      table.admitBoundary(
        target.rangeId,
        'older',
        'snapshot-1',
        response(['turn-2'], { hasMore: true, nextCursor: 'older-2' }),
      );
      return target;
    };
    const baseline = createTable();
    populate(baseline);
    const maxBytes = baseline.getSnapshot().retainedBytes + 10;
    const table = createTable({ maxBytes });
    const target = populate(table);
    table.select(target.rangeId, 'history-page-2');
    const request = table.beginBoundaryLoad(target.rangeId, 'older')!;

    expect(() =>
      table.admitBoundary(
        target.rangeId,
        'older',
        'snapshot-1',
        response([], {
          hasMore: true,
          nextCursor: 'x'.repeat(1000),
        }),
      ),
    ).toThrow(HistoricalTranscriptWindowFullError);

    expect(table.getSnapshot().ranges[0]?.pageIds).toEqual([
      'history-page-2',
      'history-page-1',
    ]);
    expect(table.findTurn('turn-3')).toEqual(target);
    table.failBoundaryLoad(target.rangeId, 'older', request, true);
    expect(table.getSnapshot().ranges[0]?.older).toMatchObject({
      kind: 'error',
      retryable: true,
      request,
    });
  });
  // 【補足】サブエージェント等の子ツール呼び出し（child-call）は parentBlockId で親ツールのブロックを参照する。
  // ページに取り込むとブロック ID に「ページ ID:」の接頭辞が付くので、parentBlockId も同じ規則で
  // 付け替えないと親子関係が切れる。ここでは本物のトランスクリプトストア（createDaemonTranscriptStore）で
  // 親子ブロックを作り、付け替え後も親子が繋がっていること、元のブロックは変更されていない（不変）ことを検証する。
  it('remaps a historical child tool to its namespaced parent block', () => {
    const transcript = createDaemonTranscriptStore();
    transcript.dispatch([
      {
        type: 'user.text.delta',
        text: 'Inspect files',
        sourceRecordIds: ['turn-0'],
      },
      {
        type: 'tool.update',
        toolCallId: 'parent-call',
        title: 'Delegate',
        status: 'completed',
      },
      {
        type: 'tool.update',
        toolCallId: 'child-call',
        parentToolCallId: 'parent-call',
        title: 'Read file',
        status: 'completed',
      },
    ]);
    const original = transcript.getSnapshot();
    const originalParent = original.blocks.find(
      (block) => block.kind === 'tool' && block.toolCallId === 'parent-call',
    )!;
    const originalChild = original.blocks.find(
      (block) => block.kind === 'tool' && block.toolCallId === 'child-call',
    )!;
    expect(originalChild).toMatchObject({ parentBlockId: originalParent.id });
    const table = new HistoricalTranscriptPageTable({
      maxPages: 5,
      maxRetainedBytes: 1024 * 1024,
      materialize: () => ({
        blocks: original.blocks,
        nextBlockOrdinal: original.nextOrdinal,
        encounteredRecordIds: ['turn-0'],
      }),
    });
    const target = table.admitAnchor(
      0,
      'turn-0',
      'snapshot-1',
      response(['turn-0'], { targetRecordId: 'turn-0' }),
    );
    const page = table.getSnapshot().pages.get(target.pageId)!;
    const parent = page.blocks.find(
      (block) => block.kind === 'tool' && block.toolCallId === 'parent-call',
    )!;
    const child = page.blocks.find(
      (block) => block.kind === 'tool' && block.toolCallId === 'child-call',
    )!;
    expect(parent.id).toBe(`${page.id}:${originalParent.id}`);
    expect(child).toMatchObject({
      id: `${page.id}:${originalChild.id}`,
      parentBlockId: parent.id,
      parentToolCallId: 'parent-call',
      toolCallId: 'child-call',
    });
    expect(originalChild).toMatchObject({ parentBlockId: originalParent.id });
  });

  // 【補足】既存レンジ（turn-2, turn-3）と重なる新アンカー（turn-1〜3）を取り込んだとき、
  // 新レンジから turn-2 へ辿れること（自分のページに含むか、cached 接続で既存レンジに繋がるか、どちらか）を検証する。
  // 実装がどちらの方式を取っても「途中の記録が見えなくなる」ことだけは無い、という性質を確かめている。
  it('preserves traversal through cached records overlapped by a new anchor', () => {
    const table = createTable();
    const cached = table.admitAnchor(
      2,
      'turn-2',
      'snapshot-1',
      response(['turn-2', 'turn-3'], { targetRecordId: 'turn-2' }),
    );
    const anchor = table.admitAnchor(
      1,
      'turn-1',
      'snapshot-1',
      response(['turn-1', 'turn-2', 'turn-3'], {
        targetRecordId: 'turn-1',
        hasMore: true,
        nextCursor: 'after-3',
      }),
    );
    const snapshot = table.getSnapshot();
    const range = snapshot.ranges.find((item) => item.id === anchor.rangeId)!;
    const records = range.pageIds.flatMap((pageId) => [
      ...snapshot.pages.get(pageId)!.recordIds,
    ]);
    expect(
      records.includes('turn-2') ||
        (range.newer.kind === 'cached' &&
          range.newer.rangeId === cached.rangeId),
    ).toBe(true);
  });
});
