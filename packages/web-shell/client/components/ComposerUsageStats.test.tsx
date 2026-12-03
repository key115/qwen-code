// @vitest-environment jsdom
// 【補足】このファイルの役割: ComposerUsageStats.tsx（入力欄の下に「ターン数 · 出力速度 · 総トークン · キャッシュヒット率」を
// 1 行表示するコンポーネント。App.tsx などから使われる）と、整形関数 formatCacheHitPercent / formatSpeed のテスト。
// 表示内容の計算とローカライズに加え、統計の再取得タイミング（refreshSignal・実行中ポーリング・1 秒のスロットリング・
// タブ非表示中の停止）、セッション切り替え時の古いレスポンスの破棄と AbortSignal による中断、失敗時の挙動を検証する。
// 【補足】loadStats はデーモンのセッション統計 API の代わりに vi.fn() で差し替え、呼び出し回数・引数・応答タイミングを制御する。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionStatsStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../i18n';
import {
  ComposerUsageStats,
  formatCacheHitPercent,
  formatSpeed,
} from './ComposerUsageStats';

// 【補足】React に act() を使うテスト環境だと伝えるフラグ（無いと警告が出る）。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】各テスト後に描画したルートをすべてアンマウントし、偽タイマー（vi.useFakeTimers）を使ったテストの後でも本物のタイマーに戻す。
afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  vi.useRealTimers();
});

// 【補足】テスト用のセッション統計（DaemonSessionStatsStatus）を作るファクトリ。overrides で一部を上書きできる。
// 既定値から期待される表示（下のテストで使う数値の出どころ）:
// - 総トークン: 4,150,000 + 210,000 = 4.36M、入力 4.2M のうちキャッシュ 3,864,000 → 92%
// - 出力速度: (130,000 + 10,000) トークン ÷ (5,000,000 + 380,000) ms = 約 26 tok/s
// - 出力（candidates）: 150,000 + 10,000 = 160K
// - promptCount: 2 → 「2 turns」
function stats(
  overrides: Partial<DaemonSessionStatsStatus> = {},
): DaemonSessionStatsStatus {
  return {
    v: 1,
    sessionId: 's-1',
    workspaceCwd: '/ws',
    sessionStartTimeMs: 1_000,
    durationMs: 60_000,
    promptCount: 2,
    models: {
      'qwen-plus': {
        api: { totalRequests: 30, totalErrors: 0, totalLatencyMs: 3_200 },
        tokens: {
          prompt: 4_000_000,
          candidates: 150_000,
          total: 4_150_000,
          cached: 3_684_000,
          thoughts: 20_000,
        },
        generation: {
          timedRequests: 30,
          totalTtftMs: 30_000,
          totalGenerationDurationMs: 4_000,
          totalThroughputOutputTokens: 100_000,
          totalTimedGenerationDurationMs: 4_000,
          totalOutputSpeedTokens: 130_000,
          totalOutputSpeedDurationMs: 5_000_000,
        },
      },
      'qwen-max': {
        api: { totalRequests: 5, totalErrors: 0, totalLatencyMs: 1_200 },
        tokens: {
          prompt: 200_000,
          candidates: 10_000,
          total: 210_000,
          cached: 180_000,
          thoughts: 0,
        },
        generation: {
          timedRequests: 5,
          totalTtftMs: 5_000,
          totalGenerationDurationMs: 1_000,
          totalThroughputOutputTokens: 10_000,
          totalTimedGenerationDurationMs: 1_000,
          totalOutputSpeedTokens: 10_000,
          totalOutputSpeedDurationMs: 380_000,
        },
      },
      // A model with no request is not part of the session's usage.
      // （リクエストが 0 件のモデルはセッションの利用量に含めない。）
      unused: {
        api: { totalRequests: 0, totalErrors: 0, totalLatencyMs: 0 },
        tokens: {
          prompt: 9_999_999,
          candidates: 0,
          total: 9_999_999,
          cached: 0,
          thoughts: 0,
        },
      },
    },
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      byName: {},
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    ...overrides,
  };
}

// 【補足】Promise のマイクロタスクを数回進めて、loadStats の非同期結果が state に反映されるまで待つヘルパー。
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

// 【補足】外部から解決（resolve）できる Promise を作るヘルパー（いわゆる Deferred）。
// レスポンスが返るタイミングをテスト側で制御し、「古いリクエストが後から返ってくる」などの競合状態を再現するために使う。
// `let resolve!:` の `!` は「後で必ず代入される」とコンパイラに伝える明確な代入アサーション。
function deferredStats() {
  let resolve!: (value: DaemonSessionStatsStatus) => void;
  const promise = new Promise<DaemonSessionStatsStatus>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

// 【補足】ComposerUsageStats を描画し、container・loadStats・props を差し替えて再描画する update 関数を返すヘルパー。
// 既定の loadStats は渡された sessionId をそのまま持つ統計を返す。
// `Parameters<typeof ComposerUsageStats>[0]` は関数コンポーネントの第 1 引数（props）の型を取り出す書き方。
function render(
  props: Partial<Parameters<typeof ComposerUsageStats>[0]> = {},
  language: 'en' | 'zh-CN' = 'en',
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const loadStats =
    props.loadStats ?? vi.fn(async (id: string) => stats({ sessionId: id }));
  const update = (next: Partial<Parameters<typeof ComposerUsageStats>[0]>) =>
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <ComposerUsageStats
            sessionId="s-1"
            running={false}
            loadStats={loadStats}
            {...props}
            {...next}
          />
        </I18nProvider>,
      );
    });
  update({});
  return { container, loadStats, update };
}

// 【補足】キャッシュヒット率の整形。部分的なヒット（99.96% など）を丸めて「100」と誤表示しないこと、
// 100% を超える入力は 100 に抑えること、入力トークン 0 なら undefined（表示しない）を確認する。
describe('formatCacheHitPercent', () => {
  it('rounds to a whole percent and never shows 100 for a partial hit', () => {
    expect(formatCacheHitPercent(92, 100)).toBe('92');
    expect(formatCacheHitPercent(9_996, 10_000)).toBe('99.96');
    expect(formatCacheHitPercent(10_000, 10_000)).toBe('100');
    expect(formatCacheHitPercent(12_000, 10_000)).toBe('100');
    expect(formatCacheHitPercent(0, 10_000)).toBe('0');
    expect(formatCacheHitPercent(5, 0)).toBeUndefined();
  });
});

// 【補足】出力速度の整形。10 tok/s 以上は整数、未満は小数 1 桁（丸めた結果が 10 以上になれば整数）にすることを確認する。
describe('formatSpeed', () => {
  it('drops decimals from 10 tok/s up', () => {
    expect(formatSpeed(26.4)).toBe('26');
    expect(formatSpeed(9.46)).toBe('9.5');
    expect(formatSpeed(9.94)).toBe('9.9');
    expect(formatSpeed(9.96)).toBe('10');
    expect(formatSpeed(10.46)).toBe('10');
  });
});

describe('ComposerUsageStats', () => {
  // 【補足】既定の統計からボタンの表示文字列と、title（ホバー時の詳細内訳）が期待どおりになることを確認する。
  it('shows turns, output speed, total tokens and cache hit for the session', async () => {
    const { container } = render();
    await flush();
    const button = container.querySelector('button')!;
    // 140,000 tok over 5,380 s; 3,864,000 of 4,200,000 input tokens cached. （5,380 秒で 140,000 トークン、入力 4,200,000 トークンのうち 3,864,000 がキャッシュ。）
    expect(button.textContent).toBe(
      '2 turns·26 tok/s · 4.36M tok·92% cache hit',
    );
    expect(button.getAttribute('title')).toBe(
      'Total 4.36M · Input 4.2M (cache 3.86M) · Output 160K',
    );
  });

  // 【補足】簡体字中国語 UI での表示文言を確認する。
  it('localizes the reading', async () => {
    const { container } = render({}, 'zh-CN');
    await flush();
    expect(container.textContent).toBe(
      '2 轮·26 tok/s · 4.36M tok·缓存命中 92%',
    );
    expect(container.querySelector('button')!.getAttribute('title')).toBe(
      '总计 4.36M · 输入 4.2M（缓存 3.86M） · 输出 160K',
    );
  });

  // 【補足】1 ターンのときは単数形「turn」になることを確認する。
  it('uses the singular label for a single turn', async () => {
    const { container } = render({
      loadStats: vi.fn(async () => stats({ promptCount: 1 })),
    });
    await flush();
    expect(container.textContent).toContain('1 turn·');
    expect(container.textContent).not.toContain('1 turns');
  });

  // 【補足】ターン数 0 でもトークン使用量があればそれは表示し、ターン数の表記だけ省くことを確認する。
  it('omits zero turns while still showing recorded usage', async () => {
    const { container } = render({
      loadStats: vi.fn(async () => stats({ promptCount: 0 })),
    });
    await flush();
    expect(container.textContent).toContain('4.36M tok');
    expect(container.textContent).not.toContain('turn');
  });

  // 【補足】まだトークンを 1 つも使っていない（models が空）セッションでは何も描画しないことを確認する。
  it('renders nothing before the session has used tokens', async () => {
    const { container } = render({
      loadStats: vi.fn(async () =>
        stats({
          promptCount: 0,
          models: {},
        }),
      ),
    });
    await flush();
    expect(container.innerHTML).toBe('');
  });

  // 【補足】速度計測されたリクエストが無い（generation が無い）場合は tok/s を出さないことを確認する。
  it('leaves out the speed when no request was timed', async () => {
    const base = stats();
    const { container } = render({
      loadStats: vi.fn(async () =>
        stats({
          models: {
            'qwen-plus': {
              ...base.models['qwen-plus'],
              generation: undefined,
            },
          },
        }),
      ),
    });
    await flush();
    expect(container.textContent).not.toContain('tok/s');
    expect(container.textContent).toContain('2 turns');
  });

  // 【補足】古いデーモンは「リクエスト全体の速度」用フィールド（totalOutputSpeedTokens など）を返さない。
  // その場合は生成区間の値で計算する（100,000 トークン ÷ 4,000 秒 = 25 tok/s）ことを確認する。
  it('uses the generation-window rate from a daemon without full-request speed', async () => {
    const base = stats();
    const { container } = render({
      loadStats: vi.fn(async () =>
        stats({
          models: {
            'qwen-plus': {
              ...base.models['qwen-plus'],
              generation: {
                timedRequests: 30,
                totalTtftMs: 30_000,
                totalGenerationDurationMs: 4_000_000,
                totalThroughputOutputTokens: 100_000,
              },
            },
          },
        }),
      ),
    });
    await flush();
    expect(container.textContent).toContain('25 tok/s');
  });

  // 【補足】返ってきた統計の sessionId が表示中のセッションと違えば無視する（誤ったセッションの数値を出さない）ことを確認する。
  it('ignores a reading that belongs to another session', async () => {
    const { container } = render({
      loadStats: vi.fn(async () => stats({ sessionId: 'other' })),
    });
    await flush();
    expect(container.innerHTML).toBe('');
  });

  // 【補足】再取得が失敗（例外）しても、直前に取得できた表示を消さずに残すことを確認する。
  // 偽タイマーで 1 秒（スロットリング間隔）進めて 2 回目の取得を発生させている。
  it('keeps the last reading when a refresh fails', async () => {
    vi.useFakeTimers();
    let fail = false;
    const loadStats = vi.fn(async (id: string) => {
      if (fail) throw new Error('offline');
      return stats({ sessionId: id });
    });
    const { container, update } = render({ loadStats });
    await flush();
    expect(container.textContent).toContain('2 turns');
    fail = true;
    update({ refreshSignal: 1 });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('2 turns');
  });

  // 【補足】refreshSignal が短時間に何度変わっても、取得は最短 1 秒間隔に間引かれる（スロットリング）ことを確認する。
  // 1 回目の取得直後の 2 回の変化は即座には取得せず、1 秒後にまとめて 1 回だけ取得する。
  it('refreshes when usage changes, at most once a second', async () => {
    vi.useFakeTimers();
    const { loadStats, update } = render();
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(1);
    update({ refreshSignal: 1 });
    update({ refreshSignal: 2 });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(2);
  });

  // 【補足】ポーリング（定期取得）の挙動を確認する:
  // 1. 実行中でなければ 20 秒待っても再取得しない
  // 2. running=true になると即座に 1 回取得し、その後 5 秒ごとに取得する
  // 3. running=false に戻ると、前回から最小間隔（1 秒）を空けて最終値をもう 1 回取得する（settle）
  // 4. その後はポーリングしない
  it('polls only while the session is running', async () => {
    vi.useFakeTimers();
    const { loadStats, update } = render();
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(loadStats).toHaveBeenCalledTimes(1);
    update({ running: true });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(3);
    // Settling reads once more, after the minimum gap since the last poll. （実行終了時の確定読み込みを、前回のポーリングから最小間隔を空けてもう 1 回行う。）
    update({ running: false });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(4);
    const settled = vi.mocked(loadStats).mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(settled);
  });

  // 【補足】セッションが s-1 → s-2 に切り替わったら、前の表示を即座に消し、s-2 の統計を AbortSignal 付きで取得し直し、
  // 応答が来たら新しい値（7 turns）を表示することを確認する。
  it('clears the reading and reads again for a new session', async () => {
    let resolveSecond: (value: DaemonSessionStatsStatus) => void = () => {};
    const loadStats = vi.fn((id: string) =>
      id === 's-1'
        ? Promise.resolve(stats({ sessionId: id }))
        : new Promise<DaemonSessionStatsStatus>((resolve) => {
            resolveSecond = resolve;
          }),
    );
    const { container, update } = render({ loadStats });
    await flush();
    expect(container.textContent).toContain('2 turns');
    update({ sessionId: 's-2' });
    await flush();
    expect(loadStats).toHaveBeenLastCalledWith('s-2', expect.any(AbortSignal));
    expect(container.innerHTML).toBe('');
    resolveSecond(stats({ sessionId: 's-2', promptCount: 7 }));
    await flush();
    expect(container.textContent).toContain('7 turns');
  });

  // 【補足】前のセッションの取得が終わっていなくても、新しいセッションの取得を待たずに開始することを確認する:
  // 1. s-1 の取得中に s-2 へ切り替え → s-1 のリクエストの AbortSignal が中断（aborted）され、すぐ s-2 を取得
  // 2. s-2 取得中に refreshSignal が変わり、遅れて s-1 の応答が返っても表示しない
  // 3. s-2 の取得が終わるまでは次の取得を始めない（同じセッションでは重複リクエストしない）
  // 4. s-2 の応答後に、保留していた再取得を行い最新値（8 turns）を表示する
  it('reads a new session without waiting for the previous request', async () => {
    vi.useFakeTimers();
    const first = deferredStats();
    const second = deferredStats();
    const loadStats = vi
      .fn<
        (id: string, signal?: AbortSignal) => Promise<DaemonSessionStatsStatus>
      >()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue(stats({ sessionId: 's-2', promptCount: 8 }));
    const { container, update } = render({ loadStats });
    await flush();
    const firstSignal = loadStats.mock.calls[0]?.[1];
    expect(firstSignal).toBeInstanceOf(AbortSignal);
    expect(firstSignal?.aborted).toBe(false);
    update({ sessionId: 's-2' });
    await flush();
    expect(firstSignal?.aborted).toBe(true);
    expect(loadStats).toHaveBeenCalledTimes(2);
    expect(loadStats).toHaveBeenLastCalledWith('s-2', expect.any(AbortSignal));

    update({ sessionId: 's-2', refreshSignal: 1 });
    first.resolve(stats({ promptCount: 99 }));
    await flush();
    expect(container.innerHTML).toBe('');
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(2);

    second.resolve(stats({ sessionId: 's-2', promptCount: 7 }));
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(3);
    expect(loadStats).toHaveBeenLastCalledWith('s-2', expect.any(AbortSignal));
    expect(container.textContent).toContain('8 turns');
  });

  // 【補足】s-1 → s-2 → s-1 と戻ったとき、最初の s-1 のリクエストが一番最後に返ってきても、
  // セッション ID は同じでも古いリクエストの結果（99 turns）で上書きしないことを確認する（最新リクエストのみ採用）。
  it('ignores an old request after switching away and back', async () => {
    const first = deferredStats();
    const latest = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(stats({ sessionId: 's-2' }))
      .mockReturnValueOnce(latest.promise);
    const { container, update } = render({ loadStats });
    await flush();
    update({ sessionId: 's-2' });
    await flush();
    update({ sessionId: 's-1' });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(3);

    latest.resolve(stats({ promptCount: 7 }));
    await flush();
    expect(container.textContent).toContain('7 turns');
    first.resolve(stats({ promptCount: 99 }));
    await flush();
    expect(container.textContent).toContain('7 turns');
    expect(container.textContent).not.toContain('99 turns');
    expect(loadStats).toHaveBeenCalledTimes(3);
  });

  // 【補足】ブラウザのタブが非表示（document.visibilityState === 'hidden'）の間は取得せず、
  // visibilitychange で表示状態に戻ったときに取得して追いつくことを確認する（無駄なリクエストを避けるため）。
  // visibilityState は読み取り専用プロパティなので、getter を spyOn で差し替えている。
  it('reads nothing while the page is hidden and catches up when shown', async () => {
    let visibility: DocumentVisibilityState = 'hidden';
    const spy = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockImplementation(() => visibility);
    try {
      const { container, loadStats, update } = render({ running: true });
      update({ refreshSignal: 1 });
      await flush();
      expect(loadStats).not.toHaveBeenCalled();
      expect(container.innerHTML).toBe('');
      visibility = 'visible';
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await flush();
      expect(loadStats).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain('2 turns');
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】loadStats が Promise を返さず同期的に例外を投げても、コンポーネントが壊れず、次回の再取得も行われることを確認する。
  it('survives a loader that throws synchronously', async () => {
    const loadStats = vi.fn(() => {
      throw new Error('no route');
    });
    const { container, update } = render({ loadStats });
    await flush();
    expect(container.innerHTML).toBe('');
    vi.useFakeTimers();
    update({ refreshSignal: 1 });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(2);
  });

  // 【補足】クリックで onOpen（トークン使用量パネルを開く）が呼ばれることを確認する。
  it('opens the token usage panel on click', async () => {
    const onOpen = vi.fn();
    const { container } = render({ onOpen });
    await flush();
    act(() => container.querySelector('button')!.click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  // 【補足】2 つの観点をまとめて確認する:
  // 1. 取得中にアンマウントすると、そのリクエストの AbortSignal が中断される（不要な通信を止め、破棄済みの state を更新しない）
  // 2. cacheHitUnknown: true（キャッシュ情報が信頼できない）ならキャッシュヒット率と詳細内訳の title を出さない
  it('aborts an in-flight loadStats signal on unmount and omits cache hit when cacheHitUnknown is true', async () => {
    const inFlight = deferredStats();
    const loadInFlight = vi.fn(
      (_id: string, _signal?: AbortSignal) => inFlight.promise,
    );
    render({ loadStats: loadInFlight });
    await flush();
    const signal = loadInFlight.mock.calls[0]?.[1];
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
    const mountedEntry = mounted.pop()!;
    act(() => mountedEntry.root.unmount());
    mountedEntry.container.remove();
    expect(signal?.aborted).toBe(true);

    const { container } = render({
      loadStats: vi.fn(async () => ({
        ...stats({ promptCount: 0 }),
        cacheHitUnknown: true,
      })),
    });
    await flush();
    expect(container.textContent).toContain('4.36M tok');
    expect(container.textContent).not.toContain('cache hit');
    expect(container.textContent).not.toContain('turn');
    expect(container.querySelector('button')?.getAttribute('title')).toBeNull();
  });
});
