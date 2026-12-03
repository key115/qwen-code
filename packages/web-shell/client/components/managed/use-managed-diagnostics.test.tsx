// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedDiagnosticStats,
  ManagedDiagnosticsProvider,
} from './managed-agent-provider';
import { useManagedDiagnostics } from './use-managed-diagnostics';
import {
  diagnosticContext,
  diagnosticResources,
  diagnosticStats,
  diagnosticTrace,
} from './managed-diagnostics.test-fixtures';

// 【補足】このファイルの役割: use-managed-diagnostics.ts の useManagedDiagnostics フックのテスト。
// このフックは Managed セッションの診断パネル（コンテキスト使用量・統計・リソース・エージェントトレース）の
// 表示中タブに応じて provider（ManagedDiagnosticsProvider）からデータを取得する（ManagedDiagnosticsPanel.tsx から使われる）。
// 主な検証観点: セッション／利用者（clientId）が変わったときの古いリクエストの中断と遅延応答の破棄、
// アクセス失効時の表示クリア、実行中かつタブ表示中だけの 5 秒ポーリング、トレースのページング状態の分離、
// 別セッションの応答の拒否。フィクスチャは managed-diagnostics.test-fixtures.ts。
describe('useManagedDiagnostics', () => {
  let root: Root;
  let container: HTMLDivElement;
  let provider: ManagedDiagnosticsProvider;
  let latest: ReturnType<typeof useManagedDiagnostics>;
  let props: Parameters<typeof useManagedDiagnostics>[0];
  // 【補足】フックを実行して最新の戻り値を latest に入れるテスト用コンポーネント。
  // render(change) は props の一部を差し替えて再描画する。
  function Harness() {
    latest = useManagedDiagnostics(props);
    return null;
  }
  async function render(change: Partial<typeof props> = {}) {
    props = { ...props, ...change };
    await act(async () => root.render(<Harness />));
  }
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    provider = {
      getContextUsage: vi.fn().mockResolvedValue(diagnosticContext),
      getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
      getResources: vi.fn().mockResolvedValue(diagnosticResources),
      listAgentTrace: vi.fn().mockResolvedValue(diagnosticTrace),
    };
    props = {
      provider,
      sessionId: 's1',
      clientId: 'actor-a',
      tab: 'statistics',
      running: false,
    };
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // 【補足】セッションと利用者が s1/actor-a → s2/actor-b に変わったら、古い統計リクエストの AbortSignal が
  // 中断され、その後に古い応答が届いても s2 の表示を上書きしないことを検証する。
  it('aborts the old owner and refuses late data after Session and actor replacement', async () => {
    let resolveOld!: (value: ManagedDiagnosticStats) => void;
    vi.mocked(provider.getStatistics).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    );
    await render();
    const oldSignal = vi.mocked(provider.getStatistics).mock.calls[0][1].signal;
    vi.mocked(provider.getStatistics).mockResolvedValue({
      ...diagnosticStats,
      sessionId: 's2',
    });
    await render({ sessionId: 's2', clientId: 'actor-b' });
    expect(oldSignal?.aborted).toBe(true);
    expect(latest.snapshot?.value.sessionId).toBe('s2');
    await act(async () => resolveOld(diagnosticStats));
    expect(latest.snapshot?.value.sessionId).toBe('s2');
  });

  // 【補足】再取得でエラー（例: セッションが見つからない＝アクセス失効）になったら、
  // 以前表示していたデータを残さずに消すことを検証する（権限を失ったデータを見せ続けないため）。
  it('clears previously visible observations when access is revoked', async () => {
    await render();
    expect(latest.snapshot).toBeDefined();
    vi.mocked(provider.getStatistics).mockRejectedValue(
      new Error('session_not_found'),
    );
    await act(async () => latest.refresh());
    expect(latest.error).toBe(true);
    expect(latest.snapshot).toBeUndefined();
  });

  // 【補足】統計タブはセッション実行中（running）かつブラウザタブが表示中（visibilityState: visible）のときだけ
  // 5 秒間隔でポーリングし、非表示中やアイドルに戻った後は取得しないことを検証する。
  // vi.spyOn(document, 'visibilityState', 'get') でゲッターを差し替えて表示状態を偽装している。
  it('polls only visible running statistics and cancels polling when idle', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    await render({ running: true });
    expect(provider.getStatistics).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(provider.getStatistics).toHaveBeenCalledTimes(2);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(provider.getStatistics).toHaveBeenCalledTimes(2);
    await render({ running: false });
    const count = vi.mocked(provider.getStatistics).mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(provider.getStatistics).toHaveBeenCalledTimes(count);
  });

  // 【補足】エージェントトレースのページング（次ページ用カーソル 'older'、20 件単位）と前ページへの戻りが動作し、
  // 別タブへ切り替えて戻るとページング履歴がリセットされる（hasPrevious が false）ことを検証する。
  it('keeps trace cursors local to a Session and tab', async () => {
    vi.mocked(provider.listAgentTrace).mockResolvedValue({
      ...diagnosticTrace,
      nextCursor: 'older',
      hasMore: true,
    });
    await render({ tab: 'agents' });
    await act(async () => latest.next());
    expect(provider.listAgentTrace).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ cursor: 'older', limit: 20 }),
    );
    expect(latest.hasPrevious).toBe(true);
    await act(async () => latest.previous());
    expect(provider.listAgentTrace).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ cursor: undefined }),
    );
    await render({ tab: 'resources' });
    expect(latest.snapshot?.kind).toBe('resources');
    await render({ tab: 'agents' });
    expect(latest.hasPrevious).toBe(false);
  });

  // 【補足】応答の sessionId が要求したセッションと異なれば、エラー扱いにして表示しないことを検証する。
  it('rejects a mismatched response instead of displaying another Session', async () => {
    vi.mocked(provider.getStatistics).mockResolvedValue({
      ...diagnosticStats,
      sessionId: 'foreign',
    });
    await render();
    expect(latest.error).toBe(true);
    expect(latest.snapshot).toBeUndefined();
  });
  // 【補足】取得中に enabled=false になったら、リクエストを中断して loading を false に戻し、
  // 後から届いた応答も表示しない（loading が true のまま固まらない）ことを検証する。
  it('settles a disabled read after aborting an in-flight statistics request', async () => {
    let resolve!: (value: ManagedDiagnosticStats) => void;
    vi.mocked(provider.getStatistics).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await render();
    expect(latest.loading).toBe(true);
    const signal = vi.mocked(provider.getStatistics).mock.calls[0][1].signal;
    await render({ enabled: false });
    expect(signal?.aborted).toBe(true);
    expect(latest.loading).toBe(false);
    await act(async () => resolve(diagnosticStats));
    expect(latest.loading).toBe(false);
    expect(latest.snapshot).toBeUndefined();
  });
});
