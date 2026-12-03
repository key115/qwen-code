// @vitest-environment jsdom
// 【補足】このファイルの役割: useReportedArtifactRegistration.ts のうち「トランスクリプト購読の間引き
// （throttle）」に特化したテスト。ストリーミング中はアシスタントの文章が 1 文字ずつのような細かい差分で
// 何十回も更新されるため、そのたびにフックのホストが再描画されると重くなる。フックは
// useAnimationFrameTranscriptSnapshot() で requestAnimationFrame 1 回分にまとめて購読しているので、
// その挙動（再描画が増えないこと、間引かれても登録漏れが無いこと）を確認する。
// 登録処理そのものの網羅的なテストは useReportedArtifactRegistration.test.tsx にある。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { useReportedArtifactRegistration } from './useReportedArtifactRegistration';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】トランスクリプトストアの簡易な偽物（fake）。subscribe/getSnapshot という外部ストアの形
// （React の useSyncExternalStore が要求する形）を持ち、notify(next) でブロック列を差し替えて
// 購読者に通知する。vi.hoisted() にしているのは vi.mock() のファクトリから参照するため。
const testStore = vi.hoisted(() => {
  let blocks: readonly DaemonTranscriptBlock[] = [];
  const blockIndexById: Readonly<Record<string, number>> = {};
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => ({ blocks, blockIndexById }),
    getBlockChangeSummary: () => undefined,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify(next: readonly DaemonTranscriptBlock[]) {
      blocks = next;
      listeners.forEach((listener) => listener());
    },
    reset() {
      blocks = [];
      listeners.clear();
    },
  };
});

// 【補足】daemon SDK のモック状態。addArtifact は登録 API、refresh はカタログ再取得、
// guard/owner はセッション所有者判定、connection は「接続済み・追いつき中でない・成果物機能あり」の既定状態。
const sdk = vi.hoisted(() => ({
  owner: 0,
  addArtifact: vi.fn(),
  refresh: vi.fn(),
  guard: { capture: vi.fn() },
  connection: {
    status: 'connected',
    catchingUp: false,
    sessionId: 'session-a',
    capabilities: { features: ['session_artifacts'] },
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async () => {
  const React = await import('react');
  return {
    useActions: () => ({ addArtifact: sdk.addArtifact }),
    useConnection: () => sdk.connection,
    useDaemonSessionOwnerGuard: () => sdk.guard,
    // 【補足】useTranscriptStore は間引き購読の実装が使うストア本体として testStore を返す。
    useTranscriptStore: () => testStore,
    // Kept subscribed so this suite turns red if the hook regresses to the
    // raw, unthrottled `useTranscriptBlocks` subscription.
    // このスイートを購読したままにしておくことで、フックが間引きの無い生の `useTranscriptBlocks`
    // 購読へ退行（regress）した場合にこのテストが失敗するようにしている。
    useTranscriptBlocks: () =>
      React.useSyncExternalStore(
        (notify) => testStore.subscribe(notify),
        () => testStore.getSnapshot().blocks,
      ),
  };
});

// 【補足】エラートーストの表示関数は副作用（DOM 操作）を避けるため空のモックにする。
vi.mock('../components/ToastHost', () => ({ requestToast: vi.fn() }));

// 【補足】renderCount は Host の描画回数。再描画が増えていないかを数えるために使う。
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let renderCount = 0;

function Host() {
  renderCount += 1;
  useReportedArtifactRegistration([], true, sdk.refresh);
  return null;
}

// 【補足】テスト用のアシスタントブロックを作るヘルパー。reported を渡すと、スラッシュコマンドが
// 書き込んだファイルの報告（meta.source='slash_command', meta.sessionArtifacts）を付ける。
// `as unknown as` は型を強制変換する二段キャスト（必須項目を省いたテスト用オブジェクトのため）。
function assistantBlock(
  id: string,
  text: string,
  reported?: unknown,
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'assistant',
    text,
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    ...(reported === undefined
      ? {}
      : { meta: { source: 'slash_command', sessionArtifacts: reported } }),
  } as unknown as DaemonTranscriptBlock;
}

beforeEach(() => {
  sdk.owner = 0;
  sdk.addArtifact.mockReset().mockImplementation(async () => ({}));
  sdk.refresh.mockReset().mockResolvedValue(undefined);
  sdk.guard.capture.mockImplementation(() => {
    const owner = sdk.owner;
    return { isCurrent: () => owner === sdk.owner };
  });
  testStore.reset();
  renderCount = 0;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

describe('useReportedArtifactRegistration transcript subscription', () => {
  // 【補足】requestAnimationFrame をモックしてフレームを「保留」したまま、テキストが 1 文字ずつ伸びる
  // 更新を 40 回通知する。フレームがまだ実行されていないので Host の描画回数は増えず、
  // 次フレームの予約（pendingFrame）だけが残っていることを確認する。
  // performance.now を固定しているのは、間引き実装の時間判定を決定的にするため【推測】。
  it('does not re-render its host once per streamed text delta', () => {
    let pendingFrame: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      pendingFrame = callback;
      return 1;
    });
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    act(() => root!.render(<Host />));
    const initial = renderCount;

    act(() => {
      for (let index = 1; index <= 40; index += 1) {
        testStore.notify([assistantBlock('a', 'x'.repeat(index))]);
      }
    });

    expect(renderCount).toBe(initial);
    expect(pendingFrame).not.toBeNull();
  });

  // 【補足】間引かれた結果、登録すべきファイル報告を取りこぼさないことの確認。テキストの無い
  // アシスタントブロックに報告だけが後から合流（late-merge）したケースで、保留フレームを手動実行すると
  // addArtifact() がちょうど 1 回、報告どおりの内容で呼ばれること。
  it('still registers a descriptor delivered through a throttled frame', async () => {
    let pendingFrame: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      pendingFrame = callback;
      return 1;
    });
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const descriptor = {
      kind: 'file',
      storage: 'workspace',
      title: 'qwen-code-export-2026-01-01T00-00-00-000Z.md',
      workspacePath: 'qwen-code-export-2026-01-01T00-00-00-000Z.md',
    };
    act(() => root!.render(<Host />));
    expect(sdk.addArtifact).not.toHaveBeenCalled();

    // A descriptor riding a late-merged, text-less assistant block must reach
    // the registrar once the coalesced frame lands.
    //
    // 日本語
    // 後から合流した、テキストを持たないアシスタントブロックに載った成果物記述子（descriptor）も、
    // まとめられたフレームが実行された時点で登録処理（registrar）まで届かなければならない。
    act(() => {
      testStore.notify([assistantBlock('a', '', [descriptor])]);
    });
    await act(async () => {
      pendingFrame?.(1_000);
      await Promise.resolve();
    });

    expect(sdk.addArtifact).toHaveBeenCalledTimes(1);
    expect(sdk.addArtifact).toHaveBeenCalledWith(descriptor);
  });
});
