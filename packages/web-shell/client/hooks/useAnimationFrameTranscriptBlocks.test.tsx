// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonTranscriptBlock,
  DaemonTranscriptBlockChangeSummary,
} from '@qwen-code/sdk/daemon';
import { useAnimationFrameTranscriptSnapshot } from './useAnimationFrameTranscriptBlocks';

// 【補足】このファイルの役割: ./useAnimationFrameTranscriptBlocks.ts の useAnimationFrameTranscriptSnapshot のテスト。
// このフックはストリーミング中に大量に届くトランスクリプト更新を、requestAnimationFrame（rAF）と時間窓
// （50ms ≒ 20fps）で間引き、入力中は描画を遅らせ、useDeferredValue で低優先度として描画する。
// テストでは rAF と performance.now() をモックして「いつフレームが来たか」「今何時か」を手動で制御し、
// 描画回数（renderCount）と描画内容（renderLog）から、間引き・入力中の遅延・セッション切替時の整合性を検証する。
//
// 【補足】React の act() を使うテスト環境であることを React に知らせるフラグ（無いと警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】トランスクリプトストアの偽物。vi.mock のファクトリから参照するため vi.hoisted で作る。
// - update(): ブロック列を差し替える「構造的な」更新（tailAppendBarrierRevision も進める）
// - appendTail(): 末尾ブロックへの追記だけの更新（ストリーミング中のテキスト追加）。barrier は進めず tailBlockId を付ける
// - resetBlocks(): ブロック列を初期化（同一セッション内のリセット）
// - disableBlockChangeSummary(): 変更サマリーを返さない古いストアを模す
// 変更サマリー（revision / tailAppendBarrierRevision / tailBlockId）は、消費側が
// 「末尾追記だけか、構造が変わったか」を判定するのに使う。
const testStore = vi.hoisted(() => {
  let blocks: readonly DaemonTranscriptBlock[] = [];
  let blockIndexById: Readonly<Record<string, number>> = {};
  const blockChangeSource = {};
  let blockChangeSummary = {
    source: blockChangeSource,
    revision: 0,
    tailAppendBarrierRevision: 0,
  };
  let blockChangeSummaryEnabled = true;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => ({ blocks, blockIndexById }),
    getBlockChangeSummary: () =>
      blockChangeSummaryEnabled ? blockChangeSummary : undefined,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update(nextBlocks: readonly DaemonTranscriptBlock[]) {
      blocks = nextBlocks;
      blockChangeSummary = {
        source: blockChangeSource,
        revision: blockChangeSummary.revision + 1,
        tailAppendBarrierRevision: blockChangeSummary.revision + 1,
      };
      listeners.forEach((listener) => listener());
    },
    appendTail(
      nextBlocks: readonly DaemonTranscriptBlock[],
      tailBlockId: string,
    ) {
      blocks = nextBlocks;
      blockChangeSummary = {
        source: blockChangeSource,
        revision: blockChangeSummary.revision + 1,
        tailAppendBarrierRevision: blockChangeSummary.tailAppendBarrierRevision,
        tailBlockId,
      };
      listeners.forEach((listener) => listener());
    },
    resetBlocks(nextBlocks: readonly DaemonTranscriptBlock[] = []) {
      blocks = nextBlocks;
      blockIndexById = {};
      blockChangeSummary = {
        source: blockChangeSource,
        revision: blockChangeSummary.revision + 1,
        tailAppendBarrierRevision: blockChangeSummary.revision + 1,
      };
      listeners.forEach((listener) => listener());
    },
    disableBlockChangeSummary() {
      blockChangeSummaryEnabled = false;
    },
    reset() {
      blocks = [];
      blockIndexById = {};
      blockChangeSummary = {
        source: blockChangeSource,
        revision: 0,
        tailAppendBarrierRevision: 0,
      };
      blockChangeSummaryEnabled = true;
      listeners.clear();
    },
  };
});

// 【補足】接続情報の偽物。sessionId を書き換えてセッション切替を再現する。
const testConnection = vi.hoisted(() => ({
  sessionId: 'session-a' as string | undefined,
}));

// 【補足】フックが使う SDK のフックを偽物に差し替える（実際のデーモン接続なしでテストするため）。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useTranscriptStore: () => testStore,
  useConnection: () => testConnection,
}));

// 【補足】描画の観測用変数。renderCount は Harness の描画回数、renderLog は各描画時点のブロック ID・テキスト・リビジョン。
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let renderCount = 0;
let latestBlocks: readonly DaemonTranscriptBlock[] = [];
let latestSummary: DaemonTranscriptBlockChangeSummary | undefined;
let renderLog: Array<{
  ids: string[];
  texts: Array<string | undefined>;
  revision?: number;
}> = [];

// 【補足】フックを呼んで結果を記録するだけのコンポーネント（何も描画しない）。
// 'text' in block は、ブロックに text プロパティがあるかを調べる型ガード（ユニオン型の絞り込み）。
function Harness({ structuralOnly = false }: { structuralOnly?: boolean }) {
  const snapshot = useAnimationFrameTranscriptSnapshot({ structuralOnly });
  latestBlocks = snapshot.blocks;
  latestSummary = snapshot.blockChangeSummary;
  renderCount += 1;
  renderLog.push({
    ids: latestBlocks.map((block) => block.id),
    texts: latestBlocks.map((block) =>
      'text' in block ? block.text : undefined,
    ),
    revision: latestSummary?.revision,
  });
  return null;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  renderCount = 0;
  latestBlocks = [];
  latestSummary = undefined;
  renderLog = [];
  testStore.reset();
  testConnection.sessionId = 'session-a';
  vi.restoreAllMocks();
});

describe('useAnimationFrameTranscriptSnapshot', () => {
  // 【補足】変更サマリーが無いストアでは、どの通知も構造的変更の可能性があるため、
  // structuralOnly でも従来どおり再描画することを確認する。
  it('caches structural snapshots when the store has no change summary', () => {
    let pendingFrame: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      pendingFrame = callback;
      return 1;
    });
    testStore.disableBlockChangeSummary();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    act(() => root!.render(<Harness structuralOnly />));

    expect(renderCount).toBe(1);
    expect(latestBlocks).toEqual([]);

    // Without a change summary every notification may be structural, so the
    // consumer must keep the pre-change update behavior and wake.
    // 変更サマリーが無ければどの通知も構造的変更かもしれないので、消費側は変更前の更新動作を維持して起きなければならない。
    act(() => testStore.update([{ id: 'a' } as DaemonTranscriptBlock]));
    act(() => pendingFrame?.(1_000));

    expect(renderCount).toBeGreaterThan(1);
    expect(latestBlocks).toHaveLength(1);
  });

  // 【補足】structuralOnly の消費者（例: App.tsx）は、末尾への追記だけ（テキストのストリーミング）では
  // フレーム要求すらせず再描画しない。ツールブロックの追加のような構造的変更では再描画する。
  // ストリーミング中に画面全体の重い処理を走らせないための最適化。
  it('keeps structural consumers asleep for pure tail appends', () => {
    let pendingFrame: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      pendingFrame = callback;
      return 1;
    });
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const first = { id: 'thought', text: 'a' } as DaemonTranscriptBlock;
    testStore.update([first]);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root!.render(<Harness structuralOnly />));
    const initialRenderCount = renderCount;

    act(() => testStore.appendTail([{ ...first, text: 'ab' }], 'thought'));

    expect(pendingFrame).toBeNull();
    expect(renderCount).toBe(initialRenderCount);
    expect(latestBlocks).toEqual([first]);

    const tool = { id: 'tool', kind: 'tool' } as DaemonTranscriptBlock;
    act(() => testStore.update([{ ...first, text: 'ab' }, tool]));
    act(() => pendingFrame?.(1_000));

    expect(renderCount).toBeGreaterThan(initialRenderCount);
    expect(latestBlocks).toEqual([{ ...first, text: 'ab' }, tool]);
  });

  // 【補足】同じフレーム内に複数の追記がまとめられた（coalesce）場合でも、描画されるブロックと変更サマリーの
  // リビジョンが常に対応している（'ab' ならリビジョン 2、'abc' なら 3）ことを確認する。
  // ずれると消費側が差分を誤って解釈するため。
  it('keeps coalesced tail blocks paired with their change summary', () => {
    let pendingFrame: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      pendingFrame = callback;
      return 1;
    });
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const first = { id: 'thought', text: 'a' } as DaemonTranscriptBlock;
    testStore.update([first]);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root!.render(<Harness />));
    const barrier = latestSummary?.tailAppendBarrierRevision;

    const second = { ...first, text: 'ab' };
    const third = { ...second, text: 'abc' };
    act(() => {
      testStore.appendTail([second], 'thought');
      testStore.appendTail([third], 'thought');
    });
    act(() => pendingFrame?.(1_000));

    expect(latestBlocks).toEqual([third]);
    expect(latestSummary).toMatchObject({
      revision: 3,
      tailAppendBarrierRevision: barrier,
      tailBlockId: 'thought',
    });
    const revisionByText = new Map([
      ['a', 1],
      ['ab', 2],
      ['abc', 3],
    ]);
    for (const entry of renderLog) {
      expect(entry.revision).toBe(revisionByText.get(entry.texts[0] ?? ''));
    }
  });

  // 【補足】100 回のストア更新があっても、フレームが来るまでは描画せず、フレームでまとめて描画する。
  it('coalesces transcript notifications into one render per frame', () => {
    let pendingFrame: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      pendingFrame = callback;
      return 1;
    });
    vi.spyOn(performance, 'now').mockReturnValue(10);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root!.render(<Harness />));
    const initialRenderCount = renderCount;

    act(() => {
      for (let index = 1; index <= 100; index++) {
        testStore.update(
          Array.from({ length: index }, () => ({}) as DaemonTranscriptBlock),
        );
      }
    });

    expect(renderCount).toBe(initialRenderCount);
    expect(pendingFrame).not.toBeNull();

    act(() => {
      pendingFrame?.(16);
    });

    // The deferred value renders once (stale) then once more to catch up to
    // the latest snapshot — exactly two renders, never one per store update.
    // The upper bound keeps the rAF-coalescing guard: a regression that
    // renders once per update (100 renders) still fails.
    // 遅延値（deferred value）は 1 回目は古い値で描画し、もう 1 回で最新のスナップショットに追いつく。
    // つまり描画はちょうど 2 回で、ストア更新ごとに 1 回描画することは決してない。
    // この上限が rAF によるまとめ処理の防御になる。更新ごとに描画してしまう退行（100 回描画）は失敗する。
    expect(renderCount).toBeLessThanOrEqual(initialRenderCount + 2);
    expect(latestBlocks).toHaveLength(100);
  });

  // 【補足】50ms の時間窓（スロットル）の検証。最初の通知は即描画、20ms 後の通知は描画せず保留、
  // 窓を過ぎた次のフレームで最新（'b'）を描画する。
  it('throttles renders to one per throttle window', () => {
    let pendingFrame: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      pendingFrame = callback;
      return 1;
    });
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root!.render(<Harness />));
    renderCount = 0;

    // First notification is due immediately (lastNotifyTs starts at 0).
    // 最初の通知はすぐ描画対象になる（lastNotifyTs は 0 から始まるため）。
    act(() => testStore.update([{ id: 'a' } as DaemonTranscriptBlock]));
    act(() => pendingFrame?.(now));
    const afterFirst = renderCount;
    expect(latestBlocks.map((block) => block.id)).toEqual(['a']);
    expect(afterFirst).toBeGreaterThan(0);

    // A second notification inside the 50ms window must not render.
    // 50ms の時間窓の中の 2 回目の通知では描画してはならない。
    now = 1_020;
    act(() => testStore.update([{ id: 'b' } as DaemonTranscriptBlock]));
    act(() => pendingFrame?.(now));
    expect(renderCount).toBe(afterFirst);
    expect(latestBlocks.map((block) => block.id)).toEqual(['a']);

    // Once the window elapses, the pending frame renders the latest blocks.
    // 時間窓が過ぎれば、保留中のフレームが最新のブロックを描画する。
    now = 1_060;
    act(() => pendingFrame?.(now));
    expect(renderCount).toBeGreaterThan(afterFirst);
    expect(latestBlocks.map((block) => block.id)).toEqual(['b']);
  });

  // 【補足】入力欄でのキー入力（beforeinput イベント）直後は、100ms 入力が止まるまで描画を遅らせる。
  // 60ms 後のフレームでは描画せず、101ms 後に描画する。タイピングの反応を優先するため。
  it('waits for a quiet window after composer input', () => {
    let pendingFrame: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      pendingFrame = callback;
      return 1;
    });
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root!.render(<Harness />));
    renderCount = 0;

    act(() => testStore.update([{ id: 'a' } as DaemonTranscriptBlock]));
    document.dispatchEvent(new Event('beforeinput'));
    now = 1_060;
    act(() => pendingFrame?.(now));
    expect(renderCount).toBe(0);

    now = 1_101;
    act(() => pendingFrame?.(now));
    expect(renderCount).toBeGreaterThan(0);
    expect(latestBlocks.map((block) => block.id)).toEqual(['a']);
  });

  // 【補足】入力が途切れず続いても、描画を無限に遅らせない（飢餓状態 starvation の防止）。
  // 最大 250ms 待ったら描画する。
  it('does not starve transcript updates during continuous input', () => {
    let pendingFrame: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      pendingFrame = callback;
      return 1;
    });
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root!.render(<Harness />));
    renderCount = 0;

    act(() => testStore.update([{ id: 'a' } as DaemonTranscriptBlock]));
    for (now = 1_050; now < 1_250; now += 50) {
      document.dispatchEvent(new Event('beforeinput'));
      act(() => pendingFrame?.(now));
      expect(renderCount).toBe(0);
    }

    document.dispatchEvent(new Event('beforeinput'));
    act(() => pendingFrame?.(1_250));
    expect(renderCount).toBeGreaterThan(0);
    expect(latestBlocks.map((block) => block.id)).toEqual(['a']);
  });

  // 【補足】アンマウント時に予約済みのフレーム（ID 7）を cancelAnimationFrame で取り消し、後で無駄な処理が走らないようにする。
  it('cancels a pending frame on unmount', () => {
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(7);
    const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root!.render(<Harness />));
    act(() => testStore.update([{} as DaemonTranscriptBlock]));

    act(() => root!.unmount());
    root = null;

    expect(cancelFrame).toHaveBeenCalledWith(7);
  });

  // 【補足】セッション切替直後の最初の描画から新しいセッションのブロックを返す（前のセッションの遅延値を見せない）。
  it('returns the new session blocks on the first render after a session switch', () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root!.render(<Harness />));
    renderLog = [];

    // Session switch: the provider updates the connection sessionId and
    // store.reset() together in one batch, so the first render must already
    // see the new session's blocks instead of the deferred previous-session
    // snapshot. The mocked useConnection is a plain object (no context
    // re-render), so re-render manually to simulate the provider batch.
    // セッション切替: プロバイダは接続の sessionId 更新と store.reset() を 1 回のバッチでまとめて行うので、
    // 最初の描画の時点で、遅延した前セッションのスナップショットではなく新セッションのブロックが見えなければならない。
    // モックの useConnection はただのオブジェクト（コンテキストによる再描画が起きない）なので、
    // プロバイダのバッチを再現するために手動で再描画する。
    const blockB = { id: 'b1' } as DaemonTranscriptBlock;
    act(() => {
      testConnection.sessionId = 'session-b';
      testStore.update([blockB]);
      root!.render(<Harness />);
    });

    // Every render of the switched session must carry the new blocks — the
    // manual render (bypass) and the deferred catch-up — never the previous
    // session's snapshot.
    // 切り替え後のセッションのすべての描画 — 手動の描画（バイパス）と遅延値の追いつき描画の両方 — が
    // 新しいブロックを持っていなければならず、前セッションのスナップショットであってはならない。
    expect(renderLog.length).toBeGreaterThan(0);
    for (const entry of renderLog) {
      expect(entry.ids).toEqual(['b1']);
    }
    expect(latestBlocks).toEqual([blockB]);
  });

  // 【補足】同じセッション内でブロックがリセットされたら、遅延値（useDeferredValue）に残った古いブロックを返さない。
  it('does not return deferred blocks after a same-session reset', () => {
    let pendingFrame: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      pendingFrame = callback;
      return 1;
    });
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const oldBlock = { id: 'old' } as DaemonTranscriptBlock;
    testStore.update([oldBlock]);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root!.render(<Harness />));
    renderLog = [];

    act(() => testStore.resetBlocks());
    act(() => pendingFrame?.(1_000));

    expect(renderLog.some((entry) => entry.ids.includes('old'))).toBe(false);
    expect(latestBlocks).toEqual([]);
  });

  // 【補足】新しいプロンプト送信時、緊急の状態更新（スピナー表示など）と同時の描画で、
  // 遅延値に残った古いトランスクリプト（新しいユーザー発言が無い状態）を返さない。
  it('does not show the previous user turn when a new prompt changes urgent state', () => {
    const oldUser = { id: 'old-user', kind: 'user' } as DaemonTranscriptBlock;
    const newUser = { id: 'new-user', kind: 'user' } as DaemonTranscriptBlock;
    testStore.update([oldUser]);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root!.render(<Harness />));
    renderLog = [];

    // Prompt status changes urgently while useDeferredValue still holds the
    // previous transcript. It must not pair a new spinner with the old turn.
    // useDeferredValue がまだ前のトランスクリプトを保持している間に、プロンプトの状態が緊急に変わる。
    // 新しいスピナーと古いターンを組み合わせて表示してはならない。
    act(() => {
      testStore.update([oldUser, newUser]);
      root!.render(<Harness />);
    });
    expect(renderLog.length).toBeGreaterThan(0);
    for (const entry of renderLog) {
      expect(entry.ids).toEqual(['old-user', 'new-user']);
    }
  });
});
