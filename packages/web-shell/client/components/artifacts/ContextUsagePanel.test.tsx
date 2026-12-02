// @vitest-environment jsdom
import { StrictMode, act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionActions,
  DaemonSessionContextUsageStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { ContextUsagePanel } from './ContextUsagePanel';

// 【補足】このファイルの役割: ContextUsagePanel.tsx（右パネルの「コンテキスト使用量」タブ。LLM の
// コンテキストウィンドウのうち何がどれだけ使っているかをデーモンから取得して表示し、手動の圧縮も行う）
// の単体テスト。呼び出し元は ArtifactPanel.tsx。デーモン API の getContextUsage と圧縮操作 controls
// （hooks/useContextUsageControls.ts が提供）をモックして検証する。
// 検証の柱:
// 1. 圧縮権限: 読み取り専用タブや別セッションの controls では圧縮ボタンを押せないこと。
// 2. 圧縮結果（completed / refreshFailed / failed / cancelled / interrupted）の表示と、その後の更新。
// 3. 取得の競合制御: 古い応答・古い失敗の破棄、StrictMode での要求再利用、更新中の多重要求防止。
// 4. エラー分類: 一時的な失敗（切断など）は前回値を残し、致命的な失敗はアラートと再試行ボタン。
// 5. 不正なデータ（セッション不一致・ウィンドウサイズ 0）を表示しないこと、推定値の説明文。
// 6. 指示ファイル（AGENTS.md 等）を開くときのワークスペースルートの選び方（worktree 対応）。

// 【補足】controls プロップの型を被テストコンポーネントの props 型から取り出す。
// `ComponentProps<typeof C>['controls']` で props の controls の型を得て、NonNullable で undefined を除く。

type ContextUsageControls = NonNullable<
  ComponentProps<typeof ContextUsagePanel>['controls']
>;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: Array<{ root: Root; container: HTMLElement }> = [];
// 【補足】マウントしたものを片付け、偽タイマーを使ったテストの後に実タイマーへ戻す。
// `mounted.splice(0)` は配列を空にしつつ元の要素を返す（取り出して即クリア）。
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.useRealTimers();
});

// 【補足】デーモンが返すコンテキスト使用量のフィクスチャ。ウィンドウ 100 トークン中 60 使用（60.0%）、
// 内訳（システムプロンプト・ツール・メモリファイル・スキル・会話・空き・自動圧縮用バッファ）と
// 詳細リストを持つ。isEstimated=true はプロバイダーの実測値ではなく推定値であることを示す。
function fixture(sessionId = 's-1'): DaemonSessionContextUsageStatus {
  return {
    v: 1,
    sessionId,
    workspaceCwd: '/workspace',
    formattedText: '',
    usage: {
      modelName: 'context-model',
      totalTokens: 60,
      contextWindowSize: 100,
      breakdown: {
        systemPrompt: 10,
        builtinTools: 10,
        mcpTools: 5,
        memoryFiles: 5,
        skills: 10,
        messages: 20,
        freeSpace: 30,
        autocompactBuffer: 10,
      },
      builtinTools: [{ name: 'read_file', tokens: 10 }],
      mcpTools: [{ name: 'mcp_search', tokens: 5 }],
      memoryFiles: [{ path: '/workspace/QWEN.md', tokens: 5 }],
      skills: [{ name: 'review', tokens: 5, loaded: true, bodyTokens: 5 }],
      showDetails: true,
      isEstimated: true,
    },
  };
}

// 【補足】外から resolve / reject できる Promise（いわゆる Deferred）を作る。
// 応答の到着タイミングをテスト側で制御し、競合状態を再現するために使う。
function deferred() {
  let resolve!: (value: DaemonSessionContextUsageStatus) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<DaemonSessionContextUsageStatus>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】パネルを描画する共通ヘルパー。getContextUsage を渡すとそれを持つ sessionActions を作る
// （省略時は sessionActions なし＝取得不可）。戻り値の rerender で sessionActions・sessionId・controls を
// 差し替えて再描画でき、セッション切替や圧縮状態の変化を再現できる。
function renderPanel(
  getContextUsage?: ReturnType<typeof vi.fn>,
  controls?: ContextUsageControls,
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const actions = getContextUsage
    ? ({ getContextUsage } as unknown as DaemonSessionActions)
    : undefined;
  const rerender = (
    sessionActions = actions,
    sessionId = 's-1',
    nextControls = controls,
  ) => {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ContextUsagePanel
            sessionActions={sessionActions}
            sessionId={sessionId}
            controls={nextControls}
          />
        </I18nProvider>,
      ),
    );
  };
  rerender();
  return { container, rerender, root };
}

// 【補足】ツールバーの更新ボタン（aria-label を持つ最初のボタン）を返す。
function refresh(container: HTMLElement) {
  return container.querySelector<HTMLButtonElement>('button[aria-label]')!;
}

describe('ContextUsagePanel', () => {
  // 【補足】controls が無い（読み取り専用タブ）場合と、別セッション（'foreign'）の controls の場合のどちらでも、
  // 圧縮ボタンが無効で理由のツールチップが出て、クリックしても compress が呼ばれないことを確認する
  // （他セッションの圧縮権限を借用しない）。
  it('never borrows mutation authority from a read-only or foreign tab', async () => {
    const compress = vi.fn();
    for (const controls of [
      undefined,
      {
        sessionId: 'foreign',
        canCompress: true,
        compressing: false,
        compress,
        getContextUsage: vi.fn(),
      },
    ]) {
      const { container } = renderPanel(
        vi.fn().mockResolvedValue(fixture()),
        controls,
      );
      await act(async () => {});
      const button = Array.from(container.querySelectorAll('button')).find(
        (node) => node.textContent === 'Compress context',
      )!;
      expect(button.disabled).toBe(true);
      expect(button.parentElement?.title).toContain(
        'Requires an idle, connected session with permission to compress context.',
      );
      act(() => button.click());
    }
    expect(compress).not.toHaveBeenCalled();
  });

  // 【補足】同じセッションの controls がある場合の一連の流れ:
  // 1. 読み込み中は圧縮ボタン無効（ツールチップ「Loading...」）
  // 2. 取得完了で有効になり、クリックで compress が呼ばれる
  // 3. 圧縮中は圧縮・更新ボタンとも無効で「Compressing…」を表示
  // 4. 完了結果に含まれる新しい使用量（30.0%）で表示を置き換え、完了メッセージを出す
  it('uses explicit live controls and shows completion with the new reading', async () => {
    const compress = vi.fn().mockResolvedValue(undefined);
    const firstRead = deferred();
    const get = vi.fn().mockReturnValue(firstRead.promise);
    const controls = {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress,
      getContextUsage: get,
    };
    const { container, rerender } = renderPanel(get, controls);
    const button = Array.from(container.querySelectorAll('button')).find(
      (node) => node.textContent === 'Compress context',
    )!;
    expect(button.disabled).toBe(true);
    expect(button.parentElement?.title).toBe('Loading...');
    await act(async () => firstRead.resolve(fixture()));
    expect(get).toHaveBeenCalledWith({ detail: true, silent: true });
    expect(button.disabled).toBe(false);
    expect(button.parentElement?.title).toBe('');
    await act(async () => button.click());
    expect(compress).toHaveBeenCalledTimes(1);
    rerender(undefined, 's-1', {
      ...controls,
      canCompress: false,
      compressing: true,
    });
    expect(button.disabled).toBe(true);
    expect(refresh(container).disabled).toBe(true);
    expect(button.parentElement?.title).toBe('');
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Compressing…',
    );
    const updated = fixture();
    updated.usage.totalTokens = 30;
    updated.usage.breakdown.freeSpace = 60;
    rerender(undefined, 's-1', {
      ...controls,
      result: { kind: 'completed', usage: updated },
    });
    expect(container.textContent).toContain(
      'Compression completed. Context usage refreshed.',
    );
    expect(container.querySelector('[class*="percentage"]')?.textContent).toBe(
      '30.0%',
    );
  });

  // 【補足】圧縮は成功したが直後の使用量取得に失敗した（refreshFailed）場合にアラートを出し、
  // 更新ボタンは再圧縮ではなく読み取りだけを再実行する（syncCounters 付き）。成功するとアラートが消える。
  it('offers a read-only retry after compression succeeded but its reading failed', async () => {
    const compress = vi.fn();
    const get = vi.fn().mockResolvedValue(fixture());
    const controls = {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress,
      getContextUsage: get,
    };
    const { container, rerender } = renderPanel(get, controls);
    await act(async () => {});
    rerender(undefined, 's-1', {
      ...controls,
      result: { kind: 'refreshFailed' },
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Compression completed, but usage could not be refreshed.',
    );
    await act(async () => refresh(container).click());
    expect(compress).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenLastCalledWith({
      detail: true,
      silent: true,
      syncCounters: true,
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  // 【補足】復元されたタブの sessionActions（読み取り専用アダプター）ではなく、生きているセッション所有者の
  // controls.getContextUsage を優先して再取得に使うことを確認する。
  it('retries through the live owner when a restored tab has a read-only adapter', async () => {
    const restoredRead = vi.fn().mockResolvedValue(fixture());
    const ownerRead = vi.fn().mockResolvedValue(fixture());
    const { container } = renderPanel(restoredRead, {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress: vi.fn(),
      getContextUsage: ownerRead,
      result: { kind: 'refreshFailed' },
    });
    await act(async () => {});
    await act(async () => refresh(container).click());
    expect(ownerRead).toHaveBeenLastCalledWith({
      detail: true,
      silent: true,
      syncCounters: true,
    });
    expect(restoredRead).not.toHaveBeenCalled();
  });

  // 【補足】パネルを開き直した（マウント時点で既に result がある）場合、過去の圧縮結果（failed）を
  // 再びアラート表示しないこと。結果がある間の取得は syncCounters 付きになる。
  it('does not reannounce a previous result when the panel remounts', async () => {
    const get = vi.fn().mockResolvedValue(fixture());
    const { container } = renderPanel(get, {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress: vi.fn(),
      getContextUsage: get,
      result: { kind: 'failed' },
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => {});
    expect(get).toHaveBeenCalledWith({
      detail: true,
      silent: true,
      syncCounters: true,
    });
    await act(async () => refresh(container).click());
    expect(get).toHaveBeenLastCalledWith({
      detail: true,
      silent: true,
      syncCounters: true,
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[class*="percentage"]')?.textContent).toBe(
      '60.0%',
    );
  });

  // 【補足】圧縮がキャンセルされた/接続変更で中断された場合、その旨と「更新して確認して」という案内を出し
  // （自動取得はしない）、更新ボタンで最新値（30.0%）に整合させる。再圧縮はしない。
  // `as const` で配列要素をリテラル型（'cancelled' | 'interrupted'）にしている。
  it.each(['cancelled', 'interrupted'] as const)(
    'acknowledges %s and reconciles usage when refreshed',
    async (outcome) => {
      const get = vi.fn().mockResolvedValue(fixture());
      const controls: ContextUsageControls = {
        sessionId: 's-1',
        canCompress: true,
        compressing: false,
        compress: vi.fn(),
        getContextUsage: get,
      };
      const { container, rerender } = renderPanel(get, controls);
      await act(async () => {});
      rerender(undefined, 's-1', {
        ...controls,
        result: { kind: outcome },
      });
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        outcome === 'cancelled'
          ? 'Cancellation requested. Refresh to check current usage.'
          : 'Connection changed during compression. Refresh to check current usage.',
      );
      expect(get).toHaveBeenCalledTimes(1);
      const updated = fixture();
      updated.usage.totalTokens = 30;
      updated.usage.breakdown.freeSpace = 60;
      get.mockResolvedValueOnce(updated);
      await act(async () => refresh(container).click());
      expect(get).toHaveBeenLastCalledWith({
        detail: true,
        silent: true,
        syncCounters: true,
      });
      expect(
        container.querySelector('[class*="percentage"]')?.textContent,
      ).toBe('30.0%');
      expect(controls.compress).not.toHaveBeenCalled();
    },
  );

  // 【補足】圧縮中に始まった古い取得が、圧縮完了後に成功/失敗しても、完了結果の値（30.0%）を上書きせず、
  // アラートも出さないことを確認する（世代番号 compressionRevision による古い応答の破棄）。
  it.each(['resolve', 'reject'] as const)(
    'keeps the completed compression reading when an older panel read %ss',
    async (settlement) => {
      const request = deferred();
      const get = vi.fn().mockReturnValue(request.promise);
      const controls: ContextUsageControls = {
        sessionId: 's-1',
        canCompress: false,
        compressing: true,
        compress: vi.fn(),
        getContextUsage: get,
      };
      const { container, rerender } = renderPanel(get, controls);
      const updated = fixture();
      updated.usage.totalTokens = 30;
      updated.usage.breakdown.freeSpace = 60;
      rerender(undefined, 's-1', {
        ...controls,
        canCompress: true,
        compressing: false,
        result: { kind: 'completed', usage: updated },
      });
      await act(async () => {
        if (settlement === 'resolve') request.resolve(fixture());
        else request.reject(new Error('older read failed'));
      });
      expect(
        container.querySelector('[class*="percentage"]')?.textContent,
      ).toBe('30.0%');
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(refresh(container).disabled).toBe(false);
    },
  );

  // 【補足】マウント時の取得が一時的に失敗した場合、圧縮完了結果のセッションが一致（s-1）すればその値を表示し、
  // 別セッション（foreign）の controls なら使わず「利用不可」と表示する。一致するときだけ取得に
  // syncCounters が付く。
  it.each(['s-1', 'foreign'])(
    'keeps only the matching completed reading when a mount read fails: %s',
    async (ownerId) => {
      const get = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
      const updated = fixture(ownerId);
      updated.usage.totalTokens = 30;
      const { container } = renderPanel(get, {
        sessionId: ownerId,
        canCompress: true,
        compressing: false,
        compress: vi.fn(),
        getContextUsage: get,
        result: { kind: 'completed', usage: updated },
      });
      await act(async () => {});
      expect(
        container.querySelector('[class*="percentage"]')?.textContent,
      ).toBe(ownerId === 's-1' ? '30.0%' : undefined);
      expect(
        container.textContent?.includes('Context usage is unavailable'),
      ).toBe(ownerId !== 's-1');
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(get).toHaveBeenCalledWith({
        detail: true,
        silent: true,
        ...(ownerId === 's-1' ? { syncCounters: true } : {}),
      });
    },
  );

  // 【補足】90% の値を表示した後に次のいずれかを行い、その取得が一時的に失敗した場合の表示を確認する。
  // - remount（開き直し）: 新しいマウントは保持中の完了結果（60.0%）から始まり「前回の値を表示中」と表示
  // - reader（取得関数の差し替え）: 同じセッションなので表示中の 90.0% を保ったまま「前回の値を表示中」
  // - session（セッション切替）: 別セッションなので値も案内も出さない
  // いずれもアラートや「Compression completed.」は出さず、更新ボタンで回復（90.0%）する。
  it.each(['remount', 'reader', 'session'] as const)(
    'labels a previous reading after a failed %s read and recovers on Refresh',
    async (transition) => {
      const current = fixture();
      current.usage.totalTokens = 90;
      current.usage.breakdown.messages = 50;
      current.usage.breakdown.freeSpace = 0;
      const get = vi.fn().mockResolvedValue(current);
      const controls: ContextUsageControls = {
        sessionId: 's-1',
        canCompress: true,
        compressing: false,
        compress: vi.fn(),
        getContextUsage: get,
        result: { kind: 'completed', usage: fixture() },
      };
      const { container, root, rerender } = renderPanel(get, controls);
      await act(async () => {});
      expect(
        container.querySelector('[class*="percentage"]')?.textContent,
      ).toBe('90.0%');
      const replacement = vi
        .fn()
        .mockRejectedValue(new TypeError('fetch failed'));
      const sessionId = transition === 'session' ? 's-2' : 's-1';
      if (transition === 'remount') act(() => root.render(null));
      rerender(undefined, sessionId, {
        ...controls,
        sessionId,
        getContextUsage: replacement,
        result: transition === 'session' ? undefined : controls.result,
      });
      await act(async () => {});
      expect(
        container.querySelector('[class*="percentage"]')?.textContent,
      ).toBe(
        transition === 'session'
          ? undefined
          : transition === 'reader'
            ? '90.0%'
            : '60.0%',
      );
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        transition === 'session'
          ? undefined
          : 'Could not refresh. Showing a previous reading.',
      );
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.textContent).not.toContain('Compression completed.');
      replacement.mockResolvedValue({ ...current, sessionId });
      await act(async () => refresh(container).click());
      expect(
        container.querySelector('[class*="percentage"]')?.textContent,
      ).toBe('90.0%');
      expect(container.querySelector('[role="status"]')).toBeNull();
      expect(controls.compress).not.toHaveBeenCalled();
    },
  );

  // 【補足】取得が失敗している状態で遅れて完了結果が届いても、「Compression completed. … refreshed」と
  // 誤って主張せず、「前回の値を表示中」と表示することを確認する。
  it('does not claim a delayed retained completion was refreshed after a read failure', async () => {
    const get = vi.fn().mockResolvedValue(fixture());
    const { container, rerender } = renderPanel(get);
    await act(async () => {});
    rerender(undefined, 's-1', {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress: vi.fn(),
      getContextUsage: vi.fn().mockRejectedValue(new TypeError('fetch failed')),
      result: { kind: 'completed', usage: fixture() },
    });
    await act(async () => {});
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Could not refresh. Showing a previous reading.',
    );
    expect(container.textContent).not.toContain('Compression completed.');
  });

  // 【補足】致命的な取得エラーの再試行ボタンは圧縮中は無効（押しても取得しない）で、圧縮完了の結果が届くと
  // エラー表示が消え新しい使用量を表示する。
  it('blocks error retry during compression and clears the error on completion', async () => {
    const get = vi.fn().mockRejectedValue(new Error('hard read failure'));
    const controls: ContextUsageControls = {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress: vi.fn(),
      getContextUsage: get,
    };
    const { container, rerender } = renderPanel(get, controls);
    await act(async () => {});
    const retry = container.querySelector<HTMLButtonElement>(
      '[role="alert"] button',
    )!;
    expect(retry).not.toBeNull();
    rerender(undefined, 's-1', {
      ...controls,
      compressing: true,
      canCompress: false,
    });
    expect(retry.disabled).toBe(true);
    act(() => retry.click());
    expect(get).toHaveBeenCalledTimes(1);
    const updated = fixture();
    updated.usage.totalTokens = 30;
    rerender(undefined, 's-1', {
      ...controls,
      result: { kind: 'completed', usage: updated },
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[class*="percentage"]')?.textContent).toBe(
      '30.0%',
    );
  });

  // 【補足】refreshFailed のバナーは、エラー表示の再試行ボタンで現在の使用量の取得に成功すると消える。
  it('dismisses a failed refresh banner when error retry loads the current reading', async () => {
    const get = vi
      .fn()
      .mockRejectedValueOnce(new Error('hard read failure'))
      .mockResolvedValue(fixture());
    const controls: ContextUsageControls = {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress: vi.fn(),
      getContextUsage: get,
    };
    const { container, rerender } = renderPanel(get, controls);
    await act(async () => {});
    rerender(undefined, 's-1', {
      ...controls,
      result: { kind: 'refreshFailed' },
    });
    expect(container.textContent).toContain(
      'Compression completed, but usage could not be refreshed.',
    );
    const retry = container.querySelector<HTMLButtonElement>(
      '[role="alert"] button',
    )!;
    await act(async () => retry.click());
    expect(get).toHaveBeenLastCalledWith({
      detail: true,
      silent: true,
      syncCounters: true,
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[class*="percentage"]')?.textContent).toBe(
      '60.0%',
    );
  });

  // 【補足】React の StrictMode（開発時に effect を 2 回実行して副作用の問題を炙り出す）でも、
  // 実行中の取得要求を再利用して getContextUsage を 1 回しか呼ばないことを確認する。
  it('reuses the in-flight request across a StrictMode-replayed mount', async () => {
    const request = deferred();
    const get = vi.fn().mockReturnValue(request.promise);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <StrictMode>
          <I18nProvider language="en">
            <ContextUsagePanel
              sessionActions={
                { getContextUsage: get } as unknown as DaemonSessionActions
              }
              sessionId="s-1"
            />
          </I18nProvider>
        </StrictMode>,
      ),
    );
    expect(get).toHaveBeenCalledTimes(1);
    await act(async () => request.resolve(fixture()));
    expect(container.textContent).toContain('context-model');
  });

  // 【補足】初回は詳細付き（detail: true）で 1 回だけ取得し、読み込み中は更新ボタンが無効、内訳・各ツール名・
  // メモリファイル・推定値の注記などが表示されること、60 秒経っても自動ポーリングしないこと、
  // 更新ボタンを連打しても要求は 1 回しか増えないことを確認する。
  it('loads detailed data once and refreshes manually without overlapping requests', async () => {
    vi.useFakeTimers();
    const initial = deferred();
    const next = deferred();
    const get = vi
      .fn()
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(next.promise);
    const { container } = renderPanel(get);
    expect(container.textContent).toContain('Loading');
    expect(refresh(container).disabled).toBe(true);
    act(() => refresh(container).click());
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith({ detail: true, silent: true });
    await act(async () => initial.resolve(fixture()));
    for (const text of [
      'context-model',
      'read_file',
      'mcp_search',
      '/workspace/QWEN.md',
      'review',
      'Messages',
      'Token usage is estimated until provider usage is received.',
    ]) {
      expect(container.textContent).toContain(text);
    }
    expect(container.querySelector('[class*="compact"]')).not.toBeNull();
    act(() => vi.advanceTimersByTime(60_000));
    expect(get).toHaveBeenCalledTimes(1);
    act(() => {
      refresh(container).click();
      refresh(container).click();
    });
    expect(get).toHaveBeenCalledTimes(2);
    const updated = fixture();
    updated.usage.modelName = 'updated-model';
    await act(async () => next.resolve(updated));
    expect(container.textContent).toContain('updated-model');
  });

  // 【補足】致命的なエラー時は翻訳済みの汎用メッセージを出し、内部の詳細（private transport detail）は
  // 画面に出さない。再試行で回復できる。
  it('shows a localized error and supports retry', async () => {
    const get = vi
      .fn()
      .mockRejectedValueOnce(new Error('private transport detail'))
      .mockResolvedValueOnce(fixture());
    const { container } = renderPanel(get);
    await act(async () => {});
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).toContain('Failed to load context usage.');
    expect(container.textContent).not.toContain('private transport detail');
    const retry = container.querySelector<HTMLButtonElement>(
      '[role="alert"] button',
    )!;
    await act(async () => retry.click());
    expect(get).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('context-model');
  });

  // 【補足】一時的とみなす失敗（未接続・fetch 失敗・DaemonTransportClosedError）ではアラートを出さず
  // 「利用不可」と表示し、更新ボタンを有効のままにして再取得できることを確認する。
  it.each([
    'Daemon session is not connected',
    'fetch failed',
    'DaemonTransportClosedError',
  ])('suppresses the alert for transient failures: %s', async (message) => {
    const transient =
      message === 'DaemonTransportClosedError'
        ? Object.assign(new Error('transport closed'), {
            name: 'DaemonTransportClosedError',
          })
        : new TypeError(message);
    const get = vi
      .fn()
      .mockRejectedValueOnce(transient)
      .mockResolvedValueOnce(fixture());
    const { container } = renderPanel(get);
    await act(async () => {});
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain(
      'Context usage is unavailable for this session.',
    );
    const retry = refresh(container);
    expect(retry.disabled).toBe(false);
    await act(async () => retry.click());
    expect(get).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('context-model');
  });

  // 【補足】再取得中も直前の正常な値を表示し続け、読み込み中であることは aria-busy=true だけで示す
  // （画面がちらつかない）。
  it('keeps the last good reading while a refresh is in flight', async () => {
    const initial = deferred();
    const second = deferred();
    const get = vi
      .fn()
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(second.promise);
    const { container } = renderPanel(get);
    await act(async () => initial.resolve(fixture()));
    expect(container.textContent).toContain('context-model');
    act(() => refresh(container).click());
    await act(async () => {});
    expect(container.textContent).toContain('context-model');
    expect(container.querySelector('[role="status"]')).toBeNull();
    // aria-busy is the only DOM evidence of a background refetch.
    // 日本語: バックグラウンドでの再取得を示す DOM 上の証拠は aria-busy だけである。
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    await act(async () => second.resolve(fixture()));
    expect(container.textContent).toContain('context-model');
  });

  // 【補足】再取得の結果が使えない（ウィンドウサイズ 0、または別セッションの値）場合は、保持していた前回値を
  // 消して「利用不可」表示にする。
  it('clears a retained reading when a refresh resolves unusable', async () => {
    for (const mutate of [
      (snapshot: ReturnType<typeof fixture>) => {
        snapshot.usage.contextWindowSize = 0;
      },
      (snapshot: ReturnType<typeof fixture>) => {
        snapshot.sessionId = 'other-session';
      },
    ]) {
      const initial = deferred();
      const second = deferred();
      const get = vi
        .fn()
        .mockReturnValueOnce(initial.promise)
        .mockReturnValueOnce(second.promise);
      const { container } = renderPanel(get);
      await act(async () => initial.resolve(fixture()));
      expect(container.textContent).toContain('context-model');
      act(() => refresh(container).click());
      const invalid = fixture();
      mutate(invalid);
      await act(async () => second.resolve(invalid));
      expect(container.textContent).not.toContain('context-model');
      expect(container.textContent).toContain(
        'Context usage is unavailable for this session.',
      );
    }
  });

  // 【補足】再取得が一時的な理由（セッション未接続）で失敗した場合は、アラートを出さず前回値を表示し続ける。
  it('keeps the last good reading when a refresh fails transiently', async () => {
    const initial = deferred();
    const second = deferred();
    const get = vi
      .fn()
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(second.promise);
    const { container } = renderPanel(get);
    await act(async () => initial.resolve(fixture()));
    act(() => refresh(container).click());
    await act(async () =>
      second.reject(new Error('Daemon session is not connected')),
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('context-model');
  });

  // 【補足】長いツール名（MCP ツール名など）を省略記号（…）で切らずに全体を表示する。
  it('renders full detail names', async () => {
    const snapshot = fixture();
    snapshot.usage.showDetails = true;
    const longName = 'mcp__github__create_repository_issue';
    snapshot.usage.builtinTools = [{ name: longName, tokens: 10 }];
    const { container } = renderPanel(vi.fn().mockResolvedValue(snapshot));
    await act(async () => {});
    expect(container.textContent).toContain(longName);
    expect(container.textContent).not.toContain('…');
  });

  // 【補足】再取得が本当に（致命的に）失敗した場合は、前回値の代わりにアラートを表示する。
  it('replaces the retained reading with the alert when a refresh really fails', async () => {
    const initial = deferred();
    const second = deferred();
    const get = vi
      .fn()
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(second.promise);
    const { container } = renderPanel(get);
    await act(async () => initial.resolve(fixture()));
    expect(container.textContent).toContain('context-model');
    act(() => refresh(container).click());
    await act(async () => second.reject(new Error('boom')));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).not.toContain('context-model');
  });

  // 【補足】sessionActions が無い場合は取得を試みず、更新ボタン無効・aria-busy=false・アラートなしで
  // 「利用不可」と表示する。
  it('does not load without actions', () => {
    const { container } = renderPanel();
    expect(refresh(container).disabled).toBe(true);
    expect(container.querySelector('[aria-busy="false"]')).not.toBeNull();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain(
      'Context usage is unavailable for this session.',
    );
  });

  // 【補足】応答のセッション ID が違う場合と、ウィンドウサイズが 0 の場合は、データを表示せず「利用不可」とする
  // （エラー扱いではないので更新ボタンは有効）。
  it.each(['mismatch', 'zero window'])(
    'does not display unavailable data: %s',
    async (reason) => {
      const snapshot = fixture(reason === 'mismatch' ? 'other-session' : 's-1');
      if (reason === 'zero window') snapshot.usage.contextWindowSize = 0;
      const { container } = renderPanel(vi.fn().mockResolvedValue(snapshot));
      await act(async () => {});
      expect(container.textContent).not.toContain('context-model');
      expect(container.textContent).toContain(
        'Context usage is unavailable for this session.',
      );
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(refresh(container).disabled).toBe(false);
    },
  );

  // 【補足】使用トークン数も会話分も 0 の場合、「API 応答が無い」と決めつけず「現在の使用量は利用不可」と
  // 表示し、推定の基本オーバーヘッドを示す。
  it('explains unavailable usage without assuming no API responses', async () => {
    const snapshot = fixture();
    snapshot.usage.totalTokens = 0;
    snapshot.usage.breakdown.messages = 0;
    const { container } = renderPanel(vi.fn().mockResolvedValue(snapshot));
    await act(async () => {});
    expect(container.textContent).toContain(
      'Current context usage is unavailable.',
    );
    expect(container.textContent).toContain('Estimated base overhead');
  });

  // 【補足】プロバイダーの合計が 0 でも会話履歴が残っている場合は、推定値が会話を含むことを説明文で示す
  // （#12235 の不具合対応）。
  it('captions an estimated history as including the conversation (#12235)', async () => {
    // After /model, /restore or a resume the provider total is 0 while the
    // history is intact, so the rows include the conversation.
    // 日本語: /model・/restore・セッション再開の後は、履歴は残っているのにプロバイダーの合計が 0 になる。
    // そのため各行の推定値には会話分が含まれる。
    const snapshot = fixture();
    snapshot.usage.totalTokens = 0;
    const { container } = renderPanel(vi.fn().mockResolvedValue(snapshot));
    await act(async () => {});
    expect(container.textContent).toContain(
      'The estimates below include the conversation.',
    );
    expect(container.textContent).toContain(
      'Estimated usage, including the conversation',
    );
    expect(container.textContent).not.toContain('Estimated base overhead');
  });

  // 【補足】セッション ID または sessionActions が変わった後に古い要求の応答が遅れて届いても、それを表示しない
  // （新しい応答の値が残る）ことを確認する。
  it.each(['session', 'actions'])(
    'ignores stale responses after %s changes',
    async (change) => {
      const old = deferred();
      const current = deferred();
      const get = vi
        .fn()
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(current.promise);
      const { container, rerender } = renderPanel(get);
      if (change === 'session') rerender(undefined, 's-2');
      else
        rerender({
          getContextUsage: vi.fn().mockReturnValue(current.promise),
        } as unknown as DaemonSessionActions);
      await act(async () =>
        current.resolve(fixture(change === 'session' ? 's-2' : 's-1')),
      );
      const stale = fixture();
      stale.usage.modelName = 'stale-model';
      await act(async () => old.resolve(stale));
      expect(container.textContent).toContain('context-model');
      expect(container.textContent).not.toContain('stale-model');
    },
  );

  // 【補足】セッション切替後、古いセッションの取得が失敗してもアラートを出さず（読み込み中のまま更新ボタンは
  // 無効）、新しいセッションの結果を表示する。
  it('ignores stale failures while a new owner is loading', async () => {
    const old = deferred();
    const current = deferred();
    const get = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(current.promise);
    const { container, rerender } = renderPanel(get);
    rerender(undefined, 's-2');
    await act(async () => old.reject(new Error('old owner failed')));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(refresh(container).disabled).toBe(true);
    await act(async () => current.resolve(fixture('s-2')));
    expect(container.textContent).toContain('context-model');
  });

  // Smoke check only: React no-ops setState after unmount, so the stale-state
  // guard's unmount half is pinned by the ownership-change cases above.
  //
  // 日本語
  // スモークチェックのみ: React はアンマウント後の setState を何もしないので、古い状態を防ぐ
  // ガードのうちアンマウント側の半分は、上の所有者変更のケースで固定的に検証している。
  // 【補足】ここではアンマウント後に要求が成功/失敗しても例外が出ないことだけを確認する。
  // mounted.splice(0) で afterEach の二重アンマウントを避けている。
  it.each(['resolve', 'reject'] as const)(
    'does not throw when a request %ss after unmount',
    async (outcome) => {
      const request = deferred();
      const { root, container } = renderPanel(
        vi.fn().mockReturnValue(request.promise),
      );
      act(() => root.unmount());
      mounted.splice(0);
      await act(async () => {
        if (outcome === 'resolve') request.resolve(fixture());
        else request.reject(new Error('late failure'));
      });
      expect(container.textContent).toBe('');
      container.remove();
    },
  );

  // 【補足】worktree セッションでは現在の cwd が登録済みルートの下（.qwen/worktrees/task）に移っている。
  // 指示ファイル（AGENTS.md）を開くとき、onOpenMemoryFile に渡すワークスペースは移動後の cwd ではなく
  // 受け入れ時のルート（workspaceRoot = /repo）であることを確認する。
  // 「Advanced」→「Instruction files」の折りたたみ（summary）を順に開いてボタンを押す操作を再現している。
  it('opens instruction files through the admission root, not a relocated live cwd', async () => {
    const status = fixture();
    // A worktree session: the live cwd moved under the registered root.
    // 日本語: worktree セッション。現在の cwd が登録済みルートの配下へ移動している。
    status.workspaceCwd = '/repo/.qwen/worktrees/task';
    status.workspaceRoot = '/repo';
    status.usage.breakdown.instructionFiles = 5;
    status.usage.instructionFiles = [
      {
        path: 'AGENTS.md',
        tokens: 5,
        absolutePath: '/repo/.qwen/worktrees/task/AGENTS.md',
      },
    ];
    const onOpenMemoryFile = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ContextUsagePanel
            sessionActions={
              {
                getContextUsage: vi.fn().mockResolvedValue(status),
              } as unknown as DaemonSessionActions
            }
            sessionId="s-1"
            onOpenMemoryFile={onOpenMemoryFile}
          />
        </I18nProvider>,
      ),
    );
    await act(async () => {});

    const summaries = Array.from(container.querySelectorAll('summary'));
    const advanced = summaries.find((node) =>
      node.textContent?.includes('Advanced'),
    )!;
    await act(async () => advanced.click());
    const instruction = Array.from(container.querySelectorAll('summary')).find(
      (node) => node.textContent?.includes('Instruction files'),
    )!;
    await act(async () => instruction.click());
    const button = container.querySelector<HTMLButtonElement>(
      'button[title="AGENTS.md"]',
    )!;
    await act(async () => button.click());

    expect(onOpenMemoryFile).toHaveBeenCalledTimes(1);
    // The owner must be resolved from the admission root, not the worktree cwd.
    // 日本語: 所有者（ワークスペース）は worktree の cwd ではなく、受け入れ時のルートから解決しなければならない。
    expect(onOpenMemoryFile).toHaveBeenCalledWith(
      status.usage.instructionFiles![0],
      '/repo',
    );
  });

  // 【補足】workspaceRoot を送らない古いデーモンの場合は、現在の workspaceCwd（/workspace）にフォールバックする。
  it('falls back to the live cwd when the daemon predates workspaceRoot', async () => {
    // The fixture sets only workspaceCwd; older daemons send no workspaceRoot.
    // 日本語: フィクスチャは workspaceCwd だけを設定する。古いデーモンは workspaceRoot を送らない。
    const status = fixture();
    status.usage.breakdown.instructionFiles = 5;
    status.usage.instructionFiles = [
      { path: 'AGENTS.md', tokens: 5, absolutePath: '/workspace/AGENTS.md' },
    ];
    const onOpenMemoryFile = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ContextUsagePanel
            sessionActions={
              {
                getContextUsage: vi.fn().mockResolvedValue(status),
              } as unknown as DaemonSessionActions
            }
            sessionId="s-1"
            onOpenMemoryFile={onOpenMemoryFile}
          />
        </I18nProvider>,
      ),
    );
    await act(async () => {});

    const advanced = Array.from(container.querySelectorAll('summary')).find(
      (node) => node.textContent?.includes('Advanced'),
    )!;
    await act(async () => advanced.click());
    const instruction = Array.from(container.querySelectorAll('summary')).find(
      (node) => node.textContent?.includes('Instruction files'),
    )!;
    await act(async () => instruction.click());
    const button = container.querySelector<HTMLButtonElement>(
      'button[title="AGENTS.md"]',
    )!;
    await act(async () => button.click());

    expect(onOpenMemoryFile).toHaveBeenCalledTimes(1);
    expect(status.workspaceRoot).toBeUndefined();
    expect(onOpenMemoryFile).toHaveBeenCalledWith(
      status.usage.instructionFiles![0],
      '/workspace',
    );
  });
});
