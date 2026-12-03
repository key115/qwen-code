// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { cleanup, renderHook } from '@testing-library/react';
import type { DaemonStatusReport } from '@qwen-code/sdk/daemon';
import {
  OVERLOAD_POLL_INTERVAL_MS,
  OVERLOAD_REFUSAL_TTL_MS,
  useDaemonOverloadPause,
} from './useDaemonOverloadPause.js';

// 【補足】このファイルの役割: useDaemonOverloadPause.ts（デーモンが過負荷かどうかを判定し、UI の
// 「新規作成を一時停止」判断に使う paused を返す React フック。client/App.tsx から呼ばれる）の単体テスト。
// paused の判定材料は 2 つ: (a) 5 秒ごとの状態ポーリング（loadDaemonStatus('summary') の
// runtime.loadAdmission.overloaded）、(b) リクエストが過負荷で拒否されたときの期限付きヒント（refusal）。
// 検証の観点:
//   1. マウント直後の初回取得、インターバルごとの再取得、リクエストを重ねないこと
//   2. タブ非表示・無効化（enabled=false）の間はポーリングしないこと
//   3. 拒否ヒントの期限切れ通知、ポーリング失敗時に古い過負荷判定を引きずらないこと
// vi.useFakeTimers() で setInterval/setTimeout を仮想時間にし、advanceTimersByTimeAsync で時間を進める。
// renderHook（@testing-library/react）はフックだけを描画して result.current で戻り値を読めるユーティリティ。

// 【補足】Provider から得るワークスペース（actions.loadDaemonStatus を持つ）を、テストごとに差し替えられる
// 可変オブジェクトとして vi.hoisted で用意する。undefined にすると「Provider が無い」状態を再現できる。
const providerMock = vi.hoisted(() => ({
  workspace: undefined as
    | { actions: { loadDaemonStatus: ReturnType<typeof vi.fn> } }
    | undefined,
}));

vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useOptionalDaemonWorkspace: () => providerMock.workspace,
}));

// 【補足】過負荷かどうかだけを変えた最小限の状態レポートを作る。DaemonStatusReport の他の必須項目は
// 省略しているので `as unknown as` で型チェックを迂回している（テストデータ用の常套手段）。
function reportWith(overloaded: boolean): DaemonStatusReport {
  return {
    runtime: {
      loadAdmission: {
        enabled: true,
        overloaded,
        reason: overloaded ? 'cpu_load' : null,
        loadRatio: overloaded ? 2.5 : 0.3,
        eventLoopLagP99Ms: 20,
        sampledAtMs: 1_000,
      },
    },
  } as unknown as DaemonStatusReport;
}

// 【補足】外部から resolve できる Promise を作る。状態取得を「処理中」のまま止め、
// その間の paused の値を確認するために使う。
function deferredReport() {
  let resolve!: (report: DaemonStatusReport) => void;
  const promise = new Promise<DaemonStatusReport>((executor) => {
    resolve = executor;
  });
  return { promise, resolve };
}

describe('useDaemonOverloadPause', () => {
  let loadDaemonStatus: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    loadDaemonStatus = vi.fn().mockResolvedValue(reportWith(false));
    providerMock.workspace = { actions: { loadDaemonStatus } };
  });

  // 【補足】描画を片付け、実タイマーに戻し、テスト中に書き換えた document.hidden を元に戻す。
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', {
      value: false,
      configurable: true,
    });
  });

  // 【補足】フックを描画するヘルパー。refusal（拒否ヒント）と enabled を指定でき、
  // 期限切れ通知を受け取る onRefusalExpired のモックも一緒に返す。
  const renderPause = (
    refusal: { message: string; expiresAt: number } | null = null,
    enabled = true,
  ) => {
    const onRefusalExpired = vi.fn();
    const view = renderHook(() =>
      useDaemonOverloadPause({ enabled, refusal, onRefusalExpired }),
    );
    return { view, onRefusalExpired };
  };

  // 【補足】時間を進めずに保留中の Promise やタイマー 0 の処理を流し切り、React の状態更新を反映させる。
  const flush = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  };

  // 【補足】最初のインターバル（5 秒）を待たずにマウント直後に 1 回取得すること（既に過負荷なら即座に分かるように）。
  it('fetches the summary once on mount, before any interval tick', async () => {
    renderPause();
    await flush();
    expect(loadDaemonStatus).toHaveBeenCalledTimes(1);
    expect(loadDaemonStatus).toHaveBeenCalledWith('summary');
  });

  // 【補足】ポーリング結果が過負荷なら paused / pollOverloaded が true になり、負荷情報も返すこと。
  it('pauses while the poll reports overload', async () => {
    loadDaemonStatus.mockResolvedValue(reportWith(true));
    const { view } = renderPause();
    await flush();
    expect(view.result.current.paused).toBe(true);
    expect(view.result.current.pollOverloaded).toBe(true);
    expect(view.result.current.loadAdmission?.loadRatio).toBe(2.5);
  });

  it('stays unpaused with a normal poll and no refusal', async () => {
    const { view } = renderPause();
    await flush();
    expect(view.result.current.paused).toBe(false);
  });

  // 【補足】loadAdmission を返さない古いデーモンでも例外にならず、停止しないこと。
  it('stays unpaused when the daemon omits the field entirely', async () => {
    loadDaemonStatus.mockResolvedValue({
      runtime: {},
    } as unknown as DaemonStatusReport);
    const { view } = renderPause();
    await flush();
    expect(view.result.current.paused).toBe(false);
  });

  // 【補足】Provider の外で使われた（useOptionalDaemonWorkspace が undefined）場合も落ちずに何もしないこと。
  it('tolerates a missing workspace provider without throwing', async () => {
    providerMock.workspace = undefined;
    const { view } = renderPause();
    await flush();
    expect(view.result.current.paused).toBe(false);
    expect(loadDaemonStatus).not.toHaveBeenCalled();
  });

  // 【補足】ポーリングは正常でも、期限内の拒否ヒントがあれば停止し、そのメッセージを返すこと。
  // ポーリングは 5 秒ごとなので、その間に実際の拒否が起きたら即座に UI に反映したいため。
  it('pauses on an unexpired refusal even while the poll looks normal', async () => {
    const { view } = renderPause({
      message: 'System overloaded (cpu_load…)',
      expiresAt: Date.now() + OVERLOAD_REFUSAL_TTL_MS,
    });
    await flush();
    expect(view.result.current.paused).toBe(true);
    expect(view.result.current.pollOverloaded).toBe(false);
    expect(view.result.current.refusalMessage).toBe(
      'System overloaded (cpu_load…)',
    );
  });

  // 【補足】ヒントの有効期限（OVERLOAD_REFUSAL_TTL_MS）が過ぎたら onRefusalExpired を 1 回呼び、
  // 再描画後は停止が解除されること。
  it('expires the refusal hint and notifies the caller', async () => {
    const { view, onRefusalExpired } = renderPause({
      message: 'hint',
      expiresAt: Date.now() + OVERLOAD_REFUSAL_TTL_MS,
    });
    await flush();
    expect(view.result.current.paused).toBe(true);
    await vi.advanceTimersByTimeAsync(OVERLOAD_REFUSAL_TTL_MS + 1);
    expect(onRefusalExpired).toHaveBeenCalledTimes(1);
    view.rerender();
    expect(view.result.current.paused).toBe(false);
  });

  // 【補足】ヒントが期限切れになっても、ポーリングが過負荷を確認していれば停止を続けること。
  it('keeps pausing when the poll confirms overload past the hint expiry', async () => {
    loadDaemonStatus.mockResolvedValue(reportWith(true));
    const { view, onRefusalExpired } = renderPause({
      message: 'hint',
      expiresAt: Date.now() + OVERLOAD_REFUSAL_TTL_MS,
    });
    await flush();
    await vi.advanceTimersByTimeAsync(OVERLOAD_REFUSAL_TTL_MS + 1);
    expect(onRefusalExpired).toHaveBeenCalledTimes(1);
    view.rerender();
    expect(view.result.current.paused).toBe(true);
  });

  // 【補足】インターバル 3 回分進めると 3 回取得すること。
  it('reloads on the poll interval while enabled', async () => {
    renderPause();
    await flush();
    loadDaemonStatus.mockClear();
    await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS * 3);
    expect(loadDaemonStatus).toHaveBeenCalledTimes(3);
  });

  // 【補足】取得が終わらない（永遠に保留の Promise）間は次のインターバルで新たに要求しないこと。
  // 飽和したデーモンは応答に最大 30 秒かかり得るので、重ねて送るとさらに負荷を上げてしまう。
  it('does not stack requests while one summary is still in flight', async () => {
    renderPause();
    await flush();
    loadDaemonStatus.mockClear();
    loadDaemonStatus.mockImplementationOnce(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS * 3);
    expect(loadDaemonStatus).toHaveBeenCalledTimes(1);
  });

  // 【補足】タブが非表示（document.hidden=true）の間はポーリングしないこと。
  it('does not poll while the tab is hidden', async () => {
    renderPause();
    await flush();
    loadDaemonStatus.mockClear();
    Object.defineProperty(document, 'hidden', {
      value: true,
      configurable: true,
    });
    await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS * 3);
    expect(loadDaemonStatus).not.toHaveBeenCalled();
  });

  // 【補足】enabled=false（例: デーモン未接続）の間は初回取得もポーリングもしないこと。
  it('does not poll while disabled', async () => {
    renderPause(null, false);
    await flush();
    await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS * 3);
    expect(loadDaemonStatus).not.toHaveBeenCalled();
  });

  // 【補足】一度過負荷と判定された後、状態取得が失敗し続ける（例: プロキシの 502）場合、
  // 古い「過負荷」判定を保持して作成を止め続けないこと（実装は error がある間は pollOverloaded=false）。
  it('drops a stale overloaded verdict once status polls keep failing', async () => {
    loadDaemonStatus.mockResolvedValueOnce(reportWith(true));
    const { view } = renderPause();
    await flush();
    expect(view.result.current.paused).toBe(true);
    loadDaemonStatus.mockRejectedValue(new Error('502 from proxy'));
    await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS * 3);
    await flush();
    expect(view.result.current.paused).toBe(false);
  });

  // 【補足】初期状態が過負荷/正常の両方で、以下を検証する:
  //   1. 取得失敗後は paused=false
  //   2. 次の再試行が保留中の間も、失敗前の古いデータで paused が復活しないこと（error が残っているため）
  //   3. 再試行が成功したら、その結果どおりの paused になること
  // テスト名の %o には各ケースの値（true/false）が埋め込まれる。
  it.each([true, false])(
    'does not revive an old pause while the next retry is pending (overload=%o)',
    async (initiallyOverloaded) => {
      loadDaemonStatus.mockResolvedValueOnce(reportWith(initiallyOverloaded));
      const { view } = renderPause();
      await flush();
      expect(view.result.current.paused).toBe(initiallyOverloaded);

      loadDaemonStatus.mockRejectedValueOnce(new Error('502 from proxy'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS);
      });
      await flush();
      expect(loadDaemonStatus).toHaveBeenCalledTimes(2);
      expect(view.result.current.paused).toBe(false);

      const recovery = deferredReport();
      loadDaemonStatus.mockImplementationOnce(() => recovery.promise);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS);
      });
      expect(loadDaemonStatus).toHaveBeenCalledTimes(3);
      expect(view.result.current.paused).toBe(false);
      expect(view.result.current.pollOverloaded).toBe(false);

      recovery.resolve(reportWith(initiallyOverloaded));
      await flush();
      expect(view.result.current.paused).toBe(initiallyOverloaded);
    },
  );

  // 【補足】上とは逆に、エラーでない通常の再取得が保留中の間は、直前の過負荷判定を維持すること。
  // 正常な更新の途中で一瞬だけ停止が解除される「ちらつき」を防ぐ。
  it('preserves an old pause while a healthy refresh is pending', async () => {
    loadDaemonStatus.mockResolvedValue(reportWith(true));
    const { view } = renderPause();
    await flush();
    expect(view.result.current.paused).toBe(true);

    const refresh = deferredReport();
    loadDaemonStatus.mockImplementationOnce(() => refresh.promise);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS);
    });
    expect(loadDaemonStatus).toHaveBeenCalledTimes(2);
    expect(view.result.current.paused).toBe(true);

    refresh.resolve(reportWith(false));
    await flush();
    expect(view.result.current.paused).toBe(false);
  });

  // 【補足】マウント時の初回取得が終わらないうちに、インターバル側から追加の取得をしないこと
  // （実装の pendingRef が初回取得も数えているため）。
  it('does not stack an interval request on a pending mount request', async () => {
    loadDaemonStatus.mockImplementationOnce(() => new Promise(() => {}));
    renderPause();
    await flush();
    expect(loadDaemonStatus).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS * 3);
    expect(loadDaemonStatus).toHaveBeenCalledTimes(1);
  });

  // 【補足】非表示のタブで開かれた場合は初回取得もせず、表示された（visibilitychange）時点で 1 回取得すること。
  it('issues no mount request while hidden and loads once visible', async () => {
    Object.defineProperty(document, 'hidden', {
      value: true,
      configurable: true,
    });
    renderPause();
    await flush();
    expect(loadDaemonStatus).not.toHaveBeenCalled();
    Object.defineProperty(document, 'hidden', {
      value: false,
      configurable: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(loadDaemonStatus).toHaveBeenCalledTimes(1);
  });

  // 【補足】過負荷で停止中にデーモンがオフラインになって enabled=false になったら、停止を解除すること。
  it('drops the poll pause when enabled flips false (daemon offline)', async () => {
    loadDaemonStatus.mockResolvedValue(reportWith(true));
    let enabled = true;
    const onRefusalExpired = vi.fn();
    const view = renderHook(() =>
      useDaemonOverloadPause({ enabled, refusal: null, onRefusalExpired }),
    );
    await flush();
    expect(view.result.current.paused).toBe(true);
    expect(view.result.current.pollOverloaded).toBe(true);

    // useDaemonResource retains the last payload with error unset when
    // disabled; the hook must not keep creation paused across an outage.
    //
    // 日本語
    // useDaemonResource は無効化されると、error を未設定のまま最後のペイロードを保持する。
    // フックは障害（接続断）の間ずっと作成を停止したままにしてはならない。
    enabled = false;
    view.rerender();
    expect(view.result.current.paused).toBe(false);
    expect(view.result.current.pollOverloaded).toBe(false);
  });
});
