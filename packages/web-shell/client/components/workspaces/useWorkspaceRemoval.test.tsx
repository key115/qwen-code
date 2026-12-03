// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import {
  useWorkspaceRemoval,
  type UseWorkspaceRemovalOptions,
  type WorkspaceRemovalController,
} from './useWorkspaceRemoval';

// 【補足】このファイルの役割: ./useWorkspaceRemoval.ts（useWorkspaceRemoval フック）のテスト。
// このフックはワークスペース削除の確認ダイアログの状態機械で、WorkspacesOverviewPanel.tsx・
// sidebar/WebShellSidebar.tsx などが共有し、表示は WorkspaceRemovalDialog.tsx が担う。
// 戻り値（WorkspaceRemovalController）の主な要素:
// - request(ws): 削除候補を設定してダイアログを開く / dismiss(): 閉じる / confirm(): 削除を実行。
// - candidate: 削除候補（null ならダイアログは閉じている）/ submitting: 送信中フラグ。
// - activity: daemon が 409 workspace_busy で返した使用状況（セッション数など）。これがあると次の confirm は強制削除。
// - remoteInProgress: daemon 側で別の削除・登録が進行中（*_in_progress）で、自動再試行している最中か。
// daemon の応答コードごとの扱い（成功・busy・mismatch・in_progress・その他エラー）と、
// 再試行ループの停止条件、二重操作の防止、強制削除の安全装置（blockForce）を検証する。

// 【補足】React に act() 対応のテスト環境であることを知らせるフラグ。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】削除候補のワークスペース（削除可能・信頼済み）。
const workspace: DaemonWorkspaceCapability = {
  id: 'ws-api',
  cwd: '/tmp/api',
  primary: false,
  trusted: true,
  removable: true,
};

// 【補足】409 workspace_busy の応答に含まれる使用状況（セッション 2・実行中プロンプト 1・ACP 接続 1 など）。
const activity = {
  sessions: 2,
  activePrompts: 1,
  pendingSessionStarts: 0,
  acpConnections: 1,
  memoryTasks: 0,
  channelWorkers: 0,
};

let root: Root;
let container: HTMLDivElement;
let latest: WorkspaceRemovalController | undefined;

// 【補足】フックを呼んで最新の戻り値を latest に保存するだけの検査用コンポーネント。
function Probe({ options }: { options: UseWorkspaceRemovalOptions }) {
  latest = useWorkspaceRemoval(options);
  return null;
}

async function render(options: UseWorkspaceRemovalOptions): Promise<void> {
  await act(async () => {
    root.render(<Probe options={options} />);
  });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  latest = undefined;
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

// 【補足】既定のオプション: removeWorkspace は即成功、onRemoved（削除後の後処理）と onError はモック、
// エラーメッセージは 'removal failed'。overrides で一部を差し替える。
function baseOptions(
  overrides: Partial<UseWorkspaceRemovalOptions> = {},
): UseWorkspaceRemovalOptions {
  return {
    removeWorkspace: vi.fn().mockResolvedValue({ removed: true }),
    onRemoved: vi.fn(),
    onError: vi.fn(),
    errorMessage: 'removal failed',
    ...overrides,
  };
}

describe('useWorkspaceRemoval', () => {
  // 【補足】正常系: request で候補が設定され、confirm で removeWorkspace(id, { force: false }) →
  // onRemoved(ws)（キャッシュ無効化などの後処理）→ 候補クリア（ダイアログを閉じる）の順に進む。
  it('removes the candidate and reconciles before clearing the dialog', async () => {
    const options = baseOptions();
    await render(options);
    act(() => latest!.request(workspace));
    expect(latest?.candidate).toEqual(workspace);
    await act(async () => {
      await latest!.confirm();
    });
    expect(options.removeWorkspace).toHaveBeenCalledWith('ws-api', {
      force: false,
    });
    expect(options.onRemoved).toHaveBeenCalledWith(workspace);
    expect(latest?.candidate).toBeNull();
  });

  // 【補足】onRemoved が Promise を返す（呼び出し側が capabilities 再取得などで状態を突き合わせ中）間は、
  // 候補をクリアせず submitting も true のままにする。onRemoved の完了を待ってからダイアログを閉じる。
  it('keeps the dialog open until the caller finishes reconciling', async () => {
    let resolveReconcile: () => void = () => {};
    const options = baseOptions({
      onRemoved: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveReconcile = resolve;
          }),
      ),
    });
    await render(options);
    act(() => latest!.request(workspace));
    let confirmDone: Promise<void>;
    act(() => {
      confirmDone = latest!.confirm();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // The daemon confirmed, but the caller is still reconciling (in the
    // panel this is a capabilities round-trip): the dialog state must not
    // clear yet — clearing first would close the dialog before a failed
    // or hung refresh settles, leaving a ghost row with nothing to retry.
    //
    // 日本語
    // daemon は削除を確認したが、呼び出し側はまだ状態の突き合わせ中（パネルでは capabilities の往復）: ダイアログの状態は
    // まだクリアしてはならない。先にクリアすると、再取得が失敗または停止したまま決着する前にダイアログが閉じ、
    // 再試行の手段が無い「幽霊行」が残ってしまう。
    expect(options.onRemoved).toHaveBeenCalledWith(workspace);
    expect(latest?.candidate).toEqual(workspace);
    // ... and the dialog gates must stay locked for the whole window: a
    // confirm that stops awaiting the reconcile would drop submitting here
    // and reopen Confirm/Cancel mid round-trip.
    //
    // 日本語
    // ……そしてダイアログの操作ロックはその間ずっと維持されなければならない: 突き合わせを待たない confirm だと
    // ここで submitting が落ち、往復の途中で「確定/キャンセル」が再び押せるようになってしまう。
    expect(latest?.submitting).toBe(true);
    await act(async () => {
      resolveReconcile();
      await confirmDone!;
    });
    expect(latest?.candidate).toBeNull();
  });

  // 【補足】1 回目の削除が 409 workspace_busy（使用中）なら、エラーとして報告せず activity を公開してダイアログを開いたままにする
  // （ユーザーに「使用中のセッションがあるが強制削除するか」を確認させるため）。
  // 2 回目の confirm は force: true で送られ、成功すればダイアログを閉じる。
  it('surfaces workspace_busy activity and retries with force', async () => {
    const removeWorkspace = vi
      .fn()
      .mockRejectedValueOnce(
        new DaemonHttpError(409, { code: 'workspace_busy', activity }, 'busy'),
      )
      .mockResolvedValueOnce({ removed: true });
    const options = baseOptions({ removeWorkspace });
    await render(options);
    act(() => latest!.request(workspace));
    await act(async () => {
      await latest!.confirm();
    });
    expect(latest?.activity).toEqual(activity);
    expect(latest?.candidate).toEqual(workspace);
    expect(options.onError).not.toHaveBeenCalled();
    await act(async () => {
      await latest!.confirm();
    });
    expect(removeWorkspace).toHaveBeenLastCalledWith('ws-api', {
      force: true,
    });
    expect(options.onRemoved).toHaveBeenCalledWith(workspace);
    expect(latest?.candidate).toBeNull();
  });

  // 【補足】400 workspace_mismatch は「そのワークスペースはもう存在しない」（別タブなどで削除済み）という意味なので、
  // 失敗ではなく削除済みとして扱い、onRemoved を呼んでダイアログを閉じる。
  it('treats workspace_mismatch as already removed', async () => {
    const removeWorkspace = vi
      .fn()
      .mockRejectedValue(
        new DaemonHttpError(400, { code: 'workspace_mismatch' }, 'gone'),
      );
    const options = baseOptions({ removeWorkspace });
    await render(options);
    act(() => latest!.request(workspace));
    await act(async () => {
      await latest!.confirm();
    });
    expect(options.onRemoved).toHaveBeenCalledWith(workspace);
    expect(options.onError).not.toHaveBeenCalled();
    expect(latest?.candidate).toBeNull();
  });

  // 【補足】呼び出し側が blockForce() で true を返す（例: 今開いているセッションがそのワークスペースにある）場合、
  // busy 後の強制削除の confirm は daemon に送らずに拒否する。busy の状態（activity）も残したままにする。
  it('refuses a forced confirm the caller blocks', async () => {
    const removeWorkspace = vi
      .fn()
      .mockRejectedValueOnce(
        new DaemonHttpError(409, { code: 'workspace_busy', activity }, 'busy'),
      );
    const options = baseOptions({
      removeWorkspace,
      blockForce: () => true,
    });
    await render(options);
    act(() => latest!.request(workspace));
    await act(async () => {
      await latest!.confirm();
    });
    expect(latest?.activity).toEqual(activity);
    await act(async () => {
      await latest!.confirm();
    });
    // The forced retry never reached the daemon...
    // 強制での再試行は daemon に届いていない……
    expect(removeWorkspace).toHaveBeenCalledTimes(1);
    expect(options.onRemoved).not.toHaveBeenCalled();
    // ...and the busy report survives the refusal: force derives from it,
    // so clearing it would silently downgrade the next click to a
    // non-forced attempt and restart the consent flow.
    //
    // 日本語
    // ……そして使用中の報告は拒否の後も残る: force はこの報告から導かれるので、これを消すと次のクリックが
    // 黙って非強制の試行に格下げされ、同意の流れが最初からやり直しになってしまう。
    expect(latest?.activity).toEqual(activity);
    expect(latest?.candidate).toEqual(workspace);
  });

  // 【補足】上記以外のエラー（ネットワーク断など）は onError(エラー, 'removal failed') で報告し、ダイアログは開いたまま、
  // submitting は解除してユーザーが再試行できるようにする。
  it('reports other errors through onError and keeps the dialog open', async () => {
    const removeWorkspace = vi
      .fn()
      .mockRejectedValue(new Error('network down'));
    const options = baseOptions({ removeWorkspace });
    await render(options);
    act(() => latest!.request(workspace));
    await act(async () => {
      await latest!.confirm();
    });
    expect(options.onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'network down' }),
      'removal failed',
    );
    expect(latest?.candidate).toEqual(workspace);
    expect(latest?.submitting).toBe(false);
  });

  // 【補足】daemon が 409 workspace_removal_in_progress / workspace_registration_in_progress（別の削除・登録が進行中）を
  // 返した場合は、250ms 間隔で自動再試行し（その間 remoteInProgress=true）、成功したら通常どおり完了する。
  // 偽タイマーで 250ms ずつ 2 回進め、計 3 回目の呼び出しで成功することを確認する。
  // 各 act 内で Promise.resolve() を複数回 await しているのは、タイマー発火後の非同期処理の連鎖を消化させるため。
  it('retries an in-progress removal until the daemon converges', async () => {
    vi.useFakeTimers();
    try {
      const removeWorkspace = vi
        .fn()
        .mockRejectedValueOnce(
          new DaemonHttpError(
            409,
            { code: 'workspace_removal_in_progress' },
            'in progress',
          ),
        )
        .mockRejectedValueOnce(
          new DaemonHttpError(
            409,
            { code: 'workspace_registration_in_progress' },
            'in progress',
          ),
        )
        .mockResolvedValueOnce({ removed: true });
      const options = baseOptions({ removeWorkspace });
      await render(options);
      act(() => latest!.request(workspace));
      let confirmDone: Promise<void>;
      act(() => {
        confirmDone = latest!.confirm();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latest?.remoteInProgress).toBe(true);
      for (let tick = 0; tick < 2; tick += 1) {
        await act(async () => {
          vi.advanceTimersByTime(250);
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
      }
      await act(async () => {
        await confirmDone!;
      });
      expect(removeWorkspace).toHaveBeenCalledTimes(3);
      expect(options.onRemoved).toHaveBeenCalledWith(workspace);
      expect(options.onError).not.toHaveBeenCalled();
      expect(latest?.candidate).toBeNull();
      expect(latest?.remoteInProgress).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】再試行の途中で workspace_busy が返ったら再試行を止め、通常の busy と同様に activity を公開して
  // 強制削除の確認待ちにする（エラー報告はしない）。
  it('surfaces workspace_busy discovered mid-retry and stops retrying', async () => {
    vi.useFakeTimers();
    try {
      const removeWorkspace = vi
        .fn()
        .mockRejectedValueOnce(
          new DaemonHttpError(
            409,
            { code: 'workspace_removal_in_progress' },
            'in progress',
          ),
        )
        .mockRejectedValueOnce(
          new DaemonHttpError(
            409,
            { code: 'workspace_busy', activity },
            'busy',
          ),
        );
      const options = baseOptions({ removeWorkspace });
      await render(options);
      act(() => latest!.request(workspace));
      let confirmDone: Promise<void>;
      act(() => {
        confirmDone = latest!.confirm();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(250);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await confirmDone!;
      });
      expect(removeWorkspace).toHaveBeenCalledTimes(2);
      expect(latest?.remoteInProgress).toBe(false);
      expect(latest?.activity).toEqual(activity);
      expect(latest?.candidate).toEqual(workspace);
      expect(options.onError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】再試行ループ中にダイアログを閉じたら（dismiss）、次の再試行はせず、エラーも完了も報告しない。
  // ユーザーが取りやめた操作を裏で続けないため。
  it('stops the in-progress retry loop when the dialog is dismissed', async () => {
    vi.useFakeTimers();
    try {
      const removeWorkspace = vi
        .fn()
        .mockRejectedValue(
          new DaemonHttpError(
            409,
            { code: 'workspace_removal_in_progress' },
            'in progress',
          ),
        );
      const options = baseOptions({ removeWorkspace });
      await render(options);
      act(() => latest!.request(workspace));
      let confirmDone: Promise<void>;
      act(() => {
        confirmDone = latest!.confirm();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latest?.remoteInProgress).toBe(true);
      act(() => latest!.dismiss());
      await act(async () => {
        vi.advanceTimersByTime(250);
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await confirmDone!;
      });
      // The dismissed loop never retried and reported nothing.
      // 閉じられたループは再試行せず、何も報告しなかった。
      expect(removeWorkspace).toHaveBeenCalledTimes(1);
      expect(options.onError).not.toHaveBeenCalled();
      expect(options.onRemoved).not.toHaveBeenCalled();
      expect(latest?.candidate).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】in_progress がずっと続く場合、最初の 1 回＋再試行 20 回（250ms × 20 ≒ 5 秒）の計 21 回で諦め、
  // 「再試行後も削除が進行中のまま」という合成エラーを onError で報告する。ダイアログは開いたまま残す。
  it('reports exhausted in-progress retries through onError', async () => {
    vi.useFakeTimers();
    try {
      const removeWorkspace = vi
        .fn()
        .mockRejectedValue(
          new DaemonHttpError(
            409,
            { code: 'workspace_removal_in_progress' },
            'in progress',
          ),
        );
      const options = baseOptions({ removeWorkspace });
      await render(options);
      act(() => latest!.request(workspace));
      let confirmDone: Promise<void>;
      act(() => {
        confirmDone = latest!.confirm();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      for (let tick = 0; tick < 20; tick += 1) {
        await act(async () => {
          vi.advanceTimersByTime(250);
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
      }
      await act(async () => {
        await confirmDone!;
      });
      expect(removeWorkspace).toHaveBeenCalledTimes(21);
      expect(options.onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Workspace removal remained in progress after retries.',
        }),
        'removal failed',
      );
      expect(latest?.remoteInProgress).toBe(false);
      expect(latest?.candidate).toEqual(workspace);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】再試行中に workspace_mismatch が返った場合も（進行中だった削除が完了した等）、削除済みとして成功扱いにする。
  it('treats a mid-retry workspace_mismatch as already removed', async () => {
    vi.useFakeTimers();
    try {
      const removeWorkspace = vi
        .fn()
        .mockRejectedValueOnce(
          new DaemonHttpError(
            409,
            { code: 'workspace_removal_in_progress' },
            'in progress',
          ),
        )
        .mockRejectedValueOnce(
          new DaemonHttpError(400, { code: 'workspace_mismatch' }, 'gone'),
        );
      const options = baseOptions({ removeWorkspace });
      await render(options);
      act(() => latest!.request(workspace));
      let confirmDone: Promise<void>;
      act(() => {
        confirmDone = latest!.confirm();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(250);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await confirmDone!;
      });
      expect(options.onRemoved).toHaveBeenCalledWith(workspace);
      expect(options.onError).not.toHaveBeenCalled();
      expect(latest?.candidate).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】再試行中に一時的でないエラー（500 など）が返ったら、合成の「再試行切れ」メッセージではなく、
  // daemon の実際のエラーをそのまま onError に渡す（原因調査に役立つ情報を失わないため）。
  it('forwards a mid-retry non-transient error instead of the synthetic message', async () => {
    vi.useFakeTimers();
    try {
      const boom = new DaemonHttpError(500, { code: 'internal' }, 'daemon 500');
      const removeWorkspace = vi
        .fn()
        .mockRejectedValueOnce(
          new DaemonHttpError(
            409,
            { code: 'workspace_removal_in_progress' },
            'in progress',
          ),
        )
        .mockRejectedValueOnce(boom);
      const options = baseOptions({ removeWorkspace });
      await render(options);
      act(() => latest!.request(workspace));
      let confirmDone: Promise<void>;
      act(() => {
        confirmDone = latest!.confirm();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(250);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await confirmDone!;
      });
      // The real daemon error surfaces, not the exhausted-retries text.
      // 表に出るのは daemon の本当のエラーで、「再試行を使い切った」旨の文言ではない。
      expect(options.onError).toHaveBeenCalledWith(boom, 'removal failed');
      expect(options.onRemoved).not.toHaveBeenCalled();
      expect(latest?.remoteInProgress).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】1 件目の再試行ループを dismiss で止めた後、別のワークスペースの削除を request → confirm したとき、
  // 前回の「閉じられた」印が残って新しいループまで止まってしまわないこと（request が印をリセットすること）を確認する。
  it('lets a second removal retry after a dismissed in-progress loop', async () => {
    vi.useFakeTimers();
    try {
      const removeWorkspace = vi
        .fn()
        .mockRejectedValueOnce(
          new DaemonHttpError(
            409,
            { code: 'workspace_removal_in_progress' },
            'in progress',
          ),
        )
        .mockRejectedValueOnce(
          new DaemonHttpError(
            409,
            { code: 'workspace_removal_in_progress' },
            'in progress',
          ),
        )
        .mockResolvedValueOnce({ removed: true });
      const options = baseOptions({ removeWorkspace });
      await render(options);
      act(() => latest!.request(workspace));
      let firstConfirm: Promise<void>;
      act(() => {
        firstConfirm = latest!.confirm();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latest?.remoteInProgress).toBe(true);
      act(() => latest!.dismiss());
      await act(async () => {
        vi.advanceTimersByTime(250);
        await firstConfirm!;
      });
      // request() must clear the stale dismiss so the next loop can run.
      // 次のループが動けるよう、request() は古い dismiss の印を消さなければならない。
      const second = { ...workspace, id: 'ws-two', cwd: '/tmp/two' };
      act(() => latest!.request(second));
      let secondConfirm: Promise<void>;
      act(() => {
        secondConfirm = latest!.confirm();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(250);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await secondConfirm!;
      });
      expect(options.onRemoved).toHaveBeenCalledWith(second);
      expect(options.onError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】1 件目で busy（activity あり）になった後に別のワークスペースを request したら、activity と
  // remoteInProgress はリセットされ、2 件目の最初の confirm は force: false で送られる（強制を引き継がない）。
  it('clears stale busy state when a new removal is requested', async () => {
    const removeWorkspace = vi
      .fn()
      .mockRejectedValueOnce(
        new DaemonHttpError(409, { code: 'workspace_busy', activity }, 'busy'),
      )
      .mockResolvedValueOnce({ removed: true });
    const options = baseOptions({ removeWorkspace });
    await render(options);
    act(() => latest!.request(workspace));
    await act(async () => {
      await latest!.confirm();
    });
    expect(latest?.activity).toEqual(activity);
    const second = { ...workspace, id: 'ws-two', cwd: '/tmp/two' };
    act(() => latest!.request(second));
    // The previous workspace's busy report must not leak into the new
    // dialog, and the first attempt must not inherit force.
    // 前のワークスペースの使用中報告が新しいダイアログに漏れてはならず、最初の試行は force を引き継いではならない。
    expect(latest?.activity).toBeNull();
    expect(latest?.remoteInProgress).toBe(false);
    await act(async () => {
      await latest!.confirm();
    });
    expect(removeWorkspace).toHaveBeenLastCalledWith('ws-two', {
      force: false,
    });
  });

  // 【補足】confirm は「初回描画時に捕まえた古いオプション（stale closure）」ではなく、confirm 時点の最新オプションを読む。
  // blockForce を false → true に変えて再描画した後の強制 confirm が拒否されることで確認する。
  // React のフックでは、useCallback などで閉じ込めた値が古くなる（stale closure）問題がよく起きるため、その回帰テスト。
  it('reads the latest options at confirm time, not first-render captures', async () => {
    const removeWorkspace = vi
      .fn()
      .mockRejectedValueOnce(
        new DaemonHttpError(409, { code: 'workspace_busy', activity }, 'busy'),
      )
      .mockResolvedValue({ removed: true });
    const base = baseOptions({ removeWorkspace, blockForce: () => false });
    await render(base);
    act(() => latest!.request(workspace));
    await act(async () => {
      await latest!.confirm();
    });
    expect(latest?.activity).toEqual(activity);
    // The connection state moved between renders: the active session now
    // lives in the candidate workspace. blockForce must be read fresh at
    // confirm time — a stale first-render capture would let the forced
    // removal fire against the workspace hosting the live session.
    //
    // 日本語
    // 描画と描画の間で接続状態が変わった: アクティブなセッションが今は削除候補のワークスペースにある。blockForce は
    // confirm 時点で新たに読まなければならない — 初回描画時の古い値を使うと、動作中のセッションを抱えるワークスペースに
    // 対して強制削除が実行されてしまう。
    await render({ ...base, blockForce: () => true });
    await act(async () => {
      await latest!.confirm();
    });
    expect(removeWorkspace).toHaveBeenCalledTimes(1);
    expect(base.onRemoved).not.toHaveBeenCalled();
    expect(latest?.candidate).toEqual(workspace);
  });

  // 【補足】成功後に submitting が false に戻り、続けて別のワークスペースの削除を実行できることを確認する
  // （フラグが立ちっぱなしで 2 回目以降が無視される不具合の防止）。
  it('resets submitting after success so a second removal can run', async () => {
    const options = baseOptions();
    await render(options);
    act(() => latest!.request(workspace));
    await act(async () => {
      await latest!.confirm();
    });
    expect(latest?.submitting).toBe(false);
    const second = { ...workspace, id: 'ws-two', cwd: '/tmp/two' };
    act(() => latest!.request(second));
    await act(async () => {
      await latest!.confirm();
    });
    expect(options.removeWorkspace).toHaveBeenNthCalledWith(2, 'ws-two', {
      force: false,
    });
    expect(options.onRemoved).toHaveBeenLastCalledWith(second);
    expect(latest?.candidate).toBeNull();
  });

  // 【補足】削除の送信中に別のワークスペースで request() しても候補は差し替わらない。
  // 差し替わると、完了時に onRemoved へ誤ったワークスペースが渡ってしまうため。
  it('ignores request() while a removal is submitting', async () => {
    let resolveRemove: (value: unknown) => void = () => {};
    const removeWorkspace = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveRemove = resolve;
        }),
    );
    const options = baseOptions({ removeWorkspace });
    await render(options);
    act(() => latest!.request(workspace));
    let confirmDone: Promise<void>;
    act(() => {
      confirmDone = latest!.confirm();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(latest?.submitting).toBe(true);
    act(() =>
      latest!.request({ ...workspace, id: 'ws-other', cwd: '/tmp/other' }),
    );
    expect(latest?.candidate?.id).toBe('ws-api');
    await act(async () => {
      resolveRemove({ removed: true });
      await confirmDone!;
    });
    expect(options.onRemoved).toHaveBeenCalledWith(workspace);
  });
});
