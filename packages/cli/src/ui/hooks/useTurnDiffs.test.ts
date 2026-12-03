/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { renderHook, waitFor } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import type { FileHistoryService, TurnDiff } from '@qwen-code/qwen-code-core';
import { useTurnDiffs } from './useTurnDiffs.js';
import type { HistoryItem } from '../types.js';
// 【補足】このファイルの役割: useTurnDiffs.ts（/diff ダイアログ ui/components/DiffDialog.tsx で
// 「各ターンでどのファイルがどう変わったか」の一覧を読み込むフック）の単体テスト。
// FileHistoryService（core のファイル変更履歴サービス）は getTurnDiff だけを持つ偽物に差し替え、
// 次を検証する: 無効時/サービス無しの空結果、対象外ターンの除外、新しい順の並び、
// 1 ターンの失敗が他に波及しないこと、同時実行数（TURN_CONCURRENCY=4）の上限が守られること。

// The shared debug logger pulls in the full core module graph during test
// startup, which is overkill for a focused renderHook spec. Stub it so the
// hook can call `createDebugLogger(...)` without instantiating Storage etc.
//
// 日本語
// 共有のデバッグロガーはテスト起動時に core モジュール全体を読み込んでしまい、
// renderHook だけの小さなテストには重すぎる。スタブ化して、フックが
// `createDebugLogger(...)` を呼んでも Storage などが生成されないようにする。
vi.mock('@qwen-code/qwen-code-core', () => ({
  createDebugLogger: () => ({
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

// 【補足】テスト用の「ユーザー発言」履歴項目を作るヘルパー。promptId はそのターンの差分を引くキーで、
// 省略した場合はプロパティ自体を付けない（条件付きスプレッド `...(cond ? {...} : {})` の書き方）。
function userTurn(id: number, text: string, promptId?: string): HistoryItem {
  return {
    id,
    type: 'user',
    text,
    ...(promptId !== undefined ? { promptId } : {}),
  } as HistoryItem;
}

function slashTurn(id: number, text: string): HistoryItem {
  // Slash commands are also `type: 'user'` but `isRealUserTurn` filters them
  // out — useful for the "empty filter" assertion.
  // スラッシュコマンドも `type: 'user'` だが `isRealUserTurn` で除外される。
  // 「除外されること」の検証に使う。
  return { id, type: 'user', text } as HistoryItem;
}

// 【補足】指定数のファイルが変更された偽の TurnDiff を作る。fileCount=0 なら「変更なし」の差分になる。
function fakeDiff(promptId: string, fileCount: number): TurnDiff {
  return {
    promptId,
    timestamp: new Date(),
    files: Array.from({ length: fileCount }, (_, i) => ({
      filePath: `f${i}.txt`,
      hunks: [],
      isNewFile: false,
      isDeleted: false,
      linesAdded: 1,
      linesRemoved: 0,
      oversized: false,
      isBinary: false,
    })),
    stats: {
      filesChanged: fileCount,
      linesAdded: fileCount,
      linesRemoved: 0,
      filesOmitted: 0,
    },
  };
}

function makeService(
  responder: (promptId: string) => Promise<TurnDiff | undefined>,
): FileHistoryService {
  // Only `getTurnDiff` is touched by the hook; everything else stays
  // undefined and would throw if accessed (which itself is a useful guard).
  // フックが触るのは `getTurnDiff` だけ。他のメンバーは undefined のままで、
  // 万一アクセスされれば例外になる（それ自体が想定外の利用を検出するガードになる）。
  return { getTurnDiff: responder } as unknown as FileHistoryService;
}

describe('useTurnDiffs', () => {
  // 【補足】enabled=false（ダイアログが閉じている等）なら読み込まず空配列を返す。
  it('returns empty when disabled', async () => {
    const service = makeService(async () => fakeDiff('p1', 1));
    // Stable history reference: useEffect deps include `history`, so a new
    // array on every render would re-fire the effect → infinite loop.
    // 履歴の参照を固定する: useEffect の依存配列に `history` が含まれるので、
    // レンダーごとに新しい配列を作ると effect が再実行され続け無限ループになる。
    const history = [userTurn(1, 'hello', 'p1')];
    const { result } = renderHook(() => useTurnDiffs(history, service, false));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.turns).toEqual([]);
  });

  // 【補足】FileHistoryService が無い（チェックポイント機能が無効など）場合も空配列。
  it('returns empty when fileHistoryService is undefined', async () => {
    const history = [userTurn(1, 'hello', 'p1')];
    const { result } = renderHook(() => useTurnDiffs(history, undefined, true));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.turns).toEqual([]);
  });

  // 【補足】次のターンは一覧から除外されること: スラッシュコマンド、promptId の無い発言、
  // 変更ファイル 0 件の差分、スナップショットが無い（undefined）ターン。残るのは p-good のみ。
  it('filters out slash-commands, missing promptId, and empty diffs', async () => {
    const service = makeService(async (id) => {
      if (id === 'p-empty') return fakeDiff(id, 0); // empty: should drop （空の差分: 除外されるべき）
      if (id === 'p-good') return fakeDiff(id, 2);
      return undefined; // no snapshot: should drop （スナップショット無し: 除外されるべき）
    });

    const history: HistoryItem[] = [
      slashTurn(1, '/help'),
      userTurn(2, 'no prompt id'), // no promptId → filtered （promptId 無し → 除外）
      userTurn(3, 'empty diff', 'p-empty'),
      userTurn(4, 'good one', 'p-good'),
      userTurn(5, 'missing snapshot', 'p-missing'),
    ];

    const { result } = renderHook(() => useTurnDiffs(history, service, true));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.turns).toHaveLength(1);
    expect(result.current.turns[0].diff.promptId).toBe('p-good');
  });

  // 【補足】結果は新しいターンが先頭（表示順）になること、ターン番号は元の履歴順に振られることを確認する。
  it('orders results most-recent-first', async () => {
    const service = makeService(async (id) => fakeDiff(id, 1));
    const history: HistoryItem[] = [
      userTurn(1, 'oldest', 'p1'),
      userTurn(2, 'middle', 'p2'),
      userTurn(3, 'newest', 'p3'),
    ];

    const { result } = renderHook(() => useTurnDiffs(history, service, true));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.turns.map((t) => t.diff.promptId)).toEqual([
      'p3',
      'p2',
      'p1',
    ]);
    // 1-based turn index follows the original history order, not the
    // most-recent-first display order — newest turn = highest index.
    // 1 始まりのターン番号は表示順（新しい順）ではなく元の履歴順に従う。
    // つまり最新ターンが最大の番号になる。
    expect(result.current.turns.map((t) => t.turnIndex)).toEqual([3, 2, 1]);
  });

  // 【補足】あるターンの getTurnDiff が例外を投げても握りつぶされ、他のターンの結果は取得できること。
  // 1 ターンの破損で /diff 全体が表示できなくなるのを防ぐための挙動。
  it('isolates per-turn errors so one bad turn does not poison the rest', async () => {
    const service = makeService(async (id) => {
      if (id === 'p-bad') throw new Error('disk fell over');
      return fakeDiff(id, 1);
    });
    const history: HistoryItem[] = [
      userTurn(1, 'good a', 'p-a'),
      userTurn(2, 'bad', 'p-bad'),
      userTurn(3, 'good c', 'p-c'),
    ];

    const { result } = renderHook(() => useTurnDiffs(history, service, true));
    await waitFor(() => expect(result.current.loading).toBe(false));

    // p-bad's throw is swallowed; the two good turns still arrive. （p-bad の例外は握りつぶされ、正常な 2 ターンは届く）
    expect(result.current.turns.map((t) => t.diff.promptId).sort()).toEqual([
      'p-a',
      'p-c',
    ]);
  });

  // 【補足】フックは TURN_CONCURRENCY 件ずつのバッチで処理する。10 件なら 3 バッチ以上になり、
  // 最初のバッチだけで終わらず全件処理されることを確認する。
  it('processes more than TURN_CONCURRENCY (4) turns without dropping any', async () => {
    // 10 turns × concurrency 4 forces ≥3 batches. Verifies the for-loop
    // walks every batch instead of returning after the first.
    // 10 ターン × 同時実行数 4 で最低 3 バッチになる。for ループが最初のバッチで
    // return せず、すべてのバッチを回ることを検証する。
    const promptIds = Array.from({ length: 10 }, (_, i) => `p${i + 1}`);
    const service = makeService(async (id) => fakeDiff(id, 1));
    const history: HistoryItem[] = promptIds.map((id, i) =>
      userTurn(i + 1, `turn ${i + 1}`, id),
    );

    const { result } = renderHook(() => useTurnDiffs(history, service, true));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.turns).toHaveLength(10);
    // All promptIds present, ordering still newest-first. （全 promptId が揃い、並びも新しい順のまま）
    expect(result.current.turns.map((t) => t.diff.promptId)).toEqual(
      [...promptIds].reverse(),
    );
  });

  // 【補足】同時に走っている getTurnDiff の数（inFlight）の最大値（peak）を記録し、4 を超えないことを確認する。
  // 各ターンの差分取得は多数のファイルを開くため、上限が無いと fd（ファイルディスクリプタ）枯渇を招く。
  it('caps in-flight calls at TURN_CONCURRENCY (concurrent fan-out bounded)', async () => {
    let inFlight = 0;
    let peak = 0;
    const service = makeService(async (id) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      // Yield so other queued calls can observe the gate. （他の待機中の呼び出しが上限に達した状態を観測できるよう、制御を譲る）
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return fakeDiff(id, 1);
    });

    const history: HistoryItem[] = Array.from({ length: 12 }, (_, i) =>
      userTurn(i + 1, `t${i + 1}`, `p${i + 1}`),
    );
    const { result } = renderHook(() => useTurnDiffs(history, service, true));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.turns).toHaveLength(12);
    // Hook's TURN_CONCURRENCY = 4; never more than 4 simultaneous calls. （フックの TURN_CONCURRENCY は 4。同時呼び出しは 4 を超えない）
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(0);
  });
});
