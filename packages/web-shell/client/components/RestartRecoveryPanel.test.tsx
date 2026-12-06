// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  type DaemonRestartRecoveryBatchResult,
  type DaemonRestartRecoveryContinueBatchResult,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { formatTimestamp } from './MessageTimestamp';
import { RestartRecoveryPanel } from './RestartRecoveryPanel';

// 【補足】このファイルの役割: RestartRecoveryPanel（デーモン再起動で処理が中断されたセッションを一覧し、
// 「続行（Continue）」でデーモンに再開を依頼するバナー兼パネル。client/App.tsx から描画される）の単体テスト。
// デーモン API は 2 つ: getRestartRecoveries()（中断タスクの一覧取得 = スキャン）と
// continueRestartRecoveries()（選択セッションの続行要求）。多くのテストではこの 2 つを vi.fn() の
// モック（下の client）に差し替え、1 件だけ本物の DaemonClient に偽の fetch を渡して期限切れを検証する。
// 主な検証観点:
// 1. 一覧表示・並び順（新しい順）・続行後にパネルが消えること
// 2. ツール呼び出し途中の中断は 2 段階確認（confirmToolTurn）が必要なこと
// 3. 大量件数の分割（スキャンは 20 ワークスペースずつ、続行は 10 セッションずつ）と途中失敗時の扱い
// 4. 応答なし・行ごとのエラー・続行不可（not_continuable）などの通知表示
// 5. 機能非対応（supported=false）やデーモン利用不可時はリクエストもパネル表示もしないこと
// 6. 古い応答（機能が一度消えて復活した後に届いた結果）を無視すること

// 【補足】テスト用のセッション ID（UUID 形式）。表示では先頭 8 文字（'11111111' 等）が使われる。
const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';

// 【補足】DaemonClient のうちパネルが使う 2 メソッドだけを持つモック。beforeEach で mockReset する。
const client = {
  getRestartRecoveries: vi.fn(),
  continueRestartRecoveries: vi.fn(),
};

// 【補足】getRestartRecoveries() の応答（ワークスペース '/ws' 1 件分）を組み立てるヘルパー。
// lastActivityAt を省略した行には固定時刻を入れる。truncated=true は「スキャン上限を超えて
// まだ他にも中断タスクがあるかもしれない」ことを示すフラグ。
function recoveryResult(
  items: Array<{
    sessionId: string;
    interruption: string;
    lastActivityAt?: string;
  }>,
  truncated = false,
): DaemonRestartRecoveryBatchResult {
  return {
    workspaces: [
      {
        workspace: '/ws',
        workspaceId: 'workspace-1',
        cwd: '/ws',
        v: 1,
        items: items.map((item) => ({
          sessionId: item.sessionId,
          lastActivityAt: item.lastActivityAt ?? '2026-11-17T09:12:31.000Z',
          interruption: item.interruption,
        })),
        truncated,
      },
    ],
  };
}

describe('RestartRecoveryPanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    client.getRestartRecoveries.mockReset();
    client.continueRestartRecoveries.mockReset();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】パネルを描画するヘルパー。オプションで差し替えられるのは client・available（デーモンに
  // 接続できているか）・supported（デーモンがこの機能に対応しているか）・対象ワークスペース・言語。
  // 同じ root に再度 render すると props の更新として扱われる（アンマウントされない）。
  // workspaceLabels で '/ws' を 'workspace-one' と表示させる。
  function render(
    options: {
      client?: Pick<
        DaemonClient,
        'getRestartRecoveries' | 'continueRestartRecoveries'
      >;
      available?: boolean;
      supported?: boolean;
      workspaceCwds?: string[];
      language?: 'en' | 'zh-CN';
    } = {},
  ) {
    const {
      client: panelClient = client,
      available = true,
      supported = true,
      workspaceCwds = ['/ws'],
      language = 'en',
    } = options;
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <RestartRecoveryPanel
            client={panelClient}
            available={available}
            supported={supported}
            workspaceCwds={workspaceCwds}
            workspaceLabels={new Map([['/ws', 'workspace-one']])}
          />
        </I18nProvider>,
      );
    });
  }

  // 【補足】非同期処理（Promise）の完了を待つ簡易版 waitFor。マイクロタスクを 1 つ進めては check を
  // 試すことを最大 20 回繰り返し、成功すれば戻り、最後まで失敗したら最後のエラーを投げる。
  // （Testing Library の waitFor と違いタイマーを使わないので、偽タイマー使用中でも動く。）
  async function waitFor(check: () => void) {
    let lastError: unknown;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await act(async () => {
        await Promise.resolve();
      });
      try {
        check();
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  // 【補足】表示テキストが完全一致するボタンを探す。見つからなければ、メッセージ付きの expect で失敗させる。
  function buttonByText(text: string): HTMLButtonElement {
    const button = [...container.querySelectorAll('button')].find(
      (candidate) => candidate.textContent === text,
    );
    expect(button, `button "${text}"`).toBeTruthy();
    return button as HTMLButtonElement;
  }

  // 基本の流れ: バナーに件数が出る → 「Review」で展開するとワークスペース名・セッション ID 先頭・
  // 中断理由（Daemon restarted）・最終活動時刻が見える → 「Continue」で該当セッションの続行を要求し、
  // 受理（accepted）されたらパネルが消える。セッション画面を開かずに再開できることが要点。
  it('lists interrupted tasks and continues one without opening the session', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([
        { sessionId: SESSION_A, interruption: 'daemon_shutdown' },
      ]),
    );
    client.continueRestartRecoveries.mockResolvedValue({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'accepted',
          kind: 'interrupted_prompt',
        },
      ],
    });

    render();
    await waitFor(() =>
      expect(container.textContent).toContain(
        '1 task interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());
    expect(container.textContent).toContain('workspace-one');
    expect(container.textContent).toContain('11111111');
    expect(container.textContent).toContain('Daemon restarted');
    expect(container.textContent).toContain(
      formatTimestamp(Date.parse('2026-11-17T09:12:31.000Z')),
    );

    expect(client.getRestartRecoveries).toHaveBeenCalledWith({
      workspaces: ['/ws'],
    });
    act(() => buttonByText('Continue').click());
    await waitFor(() =>
      expect(client.continueRestartRecoveries).toHaveBeenCalledWith({
        sessions: [{ workspace: '/ws', sessionId: SESSION_A }],
      }),
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="restart-recovery-panel"]'),
      ).toBeNull(),
    );
  });

  // 最終活動時刻が新しいものから順に並ぶことを確認する（SESSION_B の方が新しいので b, a の順）。
  it('shows the newest interrupted task first', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([
        {
          sessionId: SESSION_A,
          interruption: 'daemon_shutdown',
          lastActivityAt: '2026-11-16T09:12:31.000Z',
        },
        {
          sessionId: SESSION_B,
          interruption: 'in_flight',
          lastActivityAt: '2026-11-17T10:12:31.000Z',
        },
      ]),
    );
    render();
    await waitFor(() =>
      expect(container.textContent).toContain(
        '2 tasks interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());

    const order = [...container.querySelectorAll('li')].map((row) => {
      const text = row.textContent;
      if (text.includes(SESSION_A.slice(0, 8))) return 'a';
      if (text.includes(SESSION_B.slice(0, 8))) return 'b';
      return undefined;
    });
    expect(order).toEqual(['b', 'a']);
  });

  // ツール呼び出し中（in_flight）に中断されたターンは、再開するとツールが二重に実行される恐れがあるため、
  // デーモンが confirmation_required（code: tool_turn）を返したら警告を表示し、
  // 「Confirm and continue」で confirmToolTurn: true を付けて再要求する 2 段階確認になっていることを確認する。
  it('requires a second confirmation before continuing a tool turn', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([{ sessionId: SESSION_A, interruption: 'in_flight' }]),
    );
    client.continueRestartRecoveries.mockResolvedValueOnce({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'confirmation_required',
          kind: 'interrupted_turn',
          code: 'tool_turn',
        },
      ],
    });
    client.continueRestartRecoveries.mockResolvedValueOnce({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'accepted',
          kind: 'interrupted_turn',
        },
      ],
    });

    render();
    await waitFor(() =>
      expect(container.textContent).toContain(
        '1 task interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());
    expect(container.textContent).toContain('Process interrupted');

    act(() => buttonByText('Continue').click());
    await waitFor(() =>
      expect(container.textContent).toContain(
        'This task stopped during a tool call.',
      ),
    );
    act(() => buttonByText('Confirm and continue').click());
    await waitFor(() =>
      expect(client.continueRestartRecoveries).toHaveBeenLastCalledWith({
        sessions: [{ workspace: '/ws', sessionId: SESSION_A }],
        confirmToolTurn: true,
      }),
    );
  });

  // 続行要求に応答が無い場合のタイムアウト処理を、本物の DaemonClient と偽の fetch で検証する。
  // 偽 fetch は一覧取得（/sessions/recovery）にはすぐ応答し、続行要求には 70.1 秒後まで応答しない
  // （その間に AbortSignal で中断されたら reject する）。
  // 手順: 偽タイマー（vi.useFakeTimers）に切り替えて Continue → 69,999ms 経過時点ではボタンは無効のまま →
  // さらに 100ms 進めると期限（1 セッションなら 70 秒。DaemonClient の DEFAULT_SESSION_RESTORE_TIMEOUT_MS
  // 由来【推測】）に達して要求が abort され、「デーモンから応答なし」の通知が出てボタンが再び押せるようになる。
  // finally で実タイマーに戻し、他のテストへ偽タイマーが漏れないようにしている。
  it('shows a batch-stop notice and re-enables continue at the derived deadline', async () => {
    try {
      const recoveryBody = recoveryResult([
        { sessionId: SESSION_A, interruption: 'daemon_shutdown' },
      ]);
      let signal: AbortSignal | null | undefined;
      let abortEvents = 0;
      const deadlineClient = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith('/sessions/recovery')) {
            return new Response(JSON.stringify(recoveryBody), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          signal = init?.signal;
          return new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(
              () =>
                resolve(
                  new Response('{"results":[]}', {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  }),
                ),
              70_100,
            );
            signal?.addEventListener(
              'abort',
              () => {
                abortEvents += 1;
                clearTimeout(timer);
                reject(signal?.reason);
              },
              { once: true },
            );
          });
        },
      });
      render({ client: deadlineClient });
      await waitFor(() =>
        expect(container.textContent).toContain(
          '1 task interrupted by a restart',
        ),
      );

      act(() => buttonByText('Review').click());
      vi.useFakeTimers();
      const button = buttonByText('Continue');
      act(() => button.click());
      await vi.advanceTimersByTimeAsync(0);
      expect(signal).toBeDefined();
      expect(button.disabled).toBe(true);
      await vi.advanceTimersByTimeAsync(69_999);
      expect(button.disabled).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(abortEvents).toBe(1);
      expect(signal?.aborted).toBe(true);
      expect(container.textContent).toContain(
        'No reply from the daemon. Earlier sessions may already be running; check their state before retrying.',
      );
      expect(button.disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 「Continue all」で対象の全行を 1 回のバッチ要求にまとめて送り、すべて受理されたらパネルが消える。
  it('continues all eligible rows in one batch', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([
        { sessionId: SESSION_A, interruption: 'daemon_shutdown' },
        { sessionId: SESSION_B, interruption: 'in_flight' },
      ]),
    );
    client.continueRestartRecoveries.mockResolvedValue({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'accepted',
          kind: 'interrupted_prompt',
        },
        {
          workspace: '/ws',
          sessionId: SESSION_B,
          status: 'accepted',
          kind: 'interrupted_prompt',
        },
      ],
    });

    render();
    await waitFor(() =>
      expect(container.textContent).toContain(
        '2 tasks interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Continue all').click());

    await waitFor(() =>
      expect(client.continueRestartRecoveries).toHaveBeenCalledWith({
        sessions: [
          { workspace: '/ws', sessionId: SESSION_A },
          { workspace: '/ws', sessionId: SESSION_B },
        ],
      }),
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="restart-recovery-panel"]'),
      ).toBeNull(),
    );
  });

  // スキャン対象が 21 ワークスペースあると、20 件 + 1 件の 2 回に分けて一覧取得することを確認する
  // （1 リクエストあたりのワークスペース数上限 WORKSPACE_BATCH_SIZE=20 に合わせる）。
  it('splits more than 20 workspaces into separate scan requests', async () => {
    client.getRestartRecoveries.mockResolvedValue({ workspaces: [] });
    render({
      workspaceCwds: Array.from({ length: 21 }, (_, index) => `/ws-${index}`),
    });

    await waitFor(() =>
      expect(client.getRestartRecoveries).toHaveBeenCalledTimes(2),
    );
    expect(
      client.getRestartRecoveries.mock.calls[0]![0].workspaces,
    ).toHaveLength(20);
    expect(
      client.getRestartRecoveries.mock.calls[1]![0].workspaces,
    ).toHaveLength(1);
  });

  // 改行を含むパスでも壊れずそのまま送られることを確認する。パネルは workspaceCwds を JSON 文字列化して
  // 依存キーにしており、改行区切りで連結・分割すると 1 つのパスが 2 つに割れてしまうため【推測】。
  it('keeps a workspace path containing a newline intact', async () => {
    client.getRestartRecoveries.mockResolvedValue({ workspaces: [] });
    render({ workspaceCwds: ['/ws\nline'] });

    await waitFor(() =>
      expect(client.getRestartRecoveries).toHaveBeenCalledWith({
        workspaces: ['/ws\nline'],
      }),
    );
  });

  // 続行要求自体が失敗（reject）したら「デーモンから応答なし。既に動き出したセッションがあるかもしれないので
  // 再試行前に状態を確認して」という通知を出す。
  it('shows a rejected continue request', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([
        { sessionId: SESSION_A, interruption: 'daemon_shutdown' },
      ]),
    );
    client.continueRestartRecoveries.mockRejectedValue(new Error('offline'));
    render();

    await waitFor(() =>
      expect(container.textContent).toContain(
        '1 task interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Continue').click());

    await waitFor(() =>
      expect(container.textContent).toContain(
        'No reply from the daemon. Earlier sessions may already be running; check their state before retrying.',
      ),
    );
  });

  // バッチ応答のうち特定の行が status: 'error' のとき、その行にエラーコードを表示する。
  it('shows a per-row continuation error', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([
        { sessionId: SESSION_A, interruption: 'daemon_shutdown' },
      ]),
    );
    client.continueRestartRecoveries.mockResolvedValue({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'error',
          code: 'workspace_runtime_unavailable',
        },
      ],
    });
    render();

    await waitFor(() =>
      expect(container.textContent).toContain(
        '1 task interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Continue').click());

    await waitFor(() =>
      expect(container.textContent).toContain('workspace_runtime_unavailable'),
    );
  });

  // キャンセルの確認待ち（cancellation_confirmation）はパネルでは処理せず、「会話を開いて確認して」と案内する。
  // 行の閉じるボタンで消せば、行が無くなったパネル全体も消える。
  it('leaves cancellation confirmation in the conversation', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([{ sessionId: SESSION_A, interruption: 'in_flight' }]),
    );
    client.continueRestartRecoveries.mockResolvedValue({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'confirmation_required',
          code: 'cancellation_confirmation',
        },
      ],
    });
    render();

    await waitFor(() =>
      expect(container.textContent).toContain(
        '1 task interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Continue').click());

    await waitFor(() =>
      expect(container.textContent).toContain(
        'Open the conversation to confirm this cancellation.',
      ),
    );
    act(() =>
      (
        container.querySelector(
          '[data-testid="restart-recovery-row-dismiss"]',
        ) as HTMLButtonElement
      ).click(),
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="restart-recovery-panel"]'),
      ).toBeNull(),
    );
  });

  // デーモンが not_continuable（もう回復待ちではない）と返した行は一覧から外し、理由コード付きの通知を出す。
  // 「Hide」で通知を消すとパネルも消える。
  it('drops a session the daemon says is no longer continuable', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([{ sessionId: SESSION_A, interruption: 'in_flight' }]),
    );
    client.continueRestartRecoveries.mockResolvedValue({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'not_continuable',
          kind: 'degraded_history',
        },
      ],
    });
    render();

    await waitFor(() =>
      expect(container.textContent).toContain(
        '1 task interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Continue').click());

    await waitFor(() =>
      expect(container.textContent).toContain(
        'This task is no longer waiting for recovery. (degraded_history)',
      ),
    );
    act(() => buttonByText('Hide').click());
    expect(
      container.querySelector('[data-testid="restart-recovery-panel"]'),
    ).toBeNull();
  });

  // 未知の中断コード（daemon_lost）でも、翻訳済みの汎用ラベル「已中断（中断済み）」+ コードで表示する。
  it('falls back to a translated label for unknown interruption codes', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([{ sessionId: SESSION_A, interruption: 'daemon_lost' }]),
    );
    render({ language: 'zh-CN' });

    await waitFor(() =>
      expect(container.textContent).toContain('上次重启中断了 1 个任务'),
    );
    act(() => buttonByText('查看').click());
    await waitFor(() =>
      expect(container.textContent).toContain('已中断 (daemon_lost)'),
    );
  });

  // 「Continue all」で 11 セッションあると、10 件 + 1 件の 2 回の要求に分割されることを確認する（BATCH_SIZE=10）。
  // 【補足】mockImplementation で、受け取った sessions をそのまま accepted として返す動的なモックにしている。
  it('splits continue-all into ten-session requests', async () => {
    const items = Array.from({ length: 11 }, (_, index) => ({
      sessionId: `session-${index}`,
      interruption: 'daemon_shutdown',
    }));
    client.getRestartRecoveries.mockResolvedValue(recoveryResult(items));
    client.continueRestartRecoveries.mockImplementation(
      async (request: {
        sessions: Array<{ workspace: string; sessionId: string }>;
      }) => ({
        results: request.sessions.map((session) => ({
          workspace: session.workspace,
          sessionId: session.sessionId,
          status: 'accepted' as const,
          kind: 'interrupted_prompt' as const,
        })),
      }),
    );
    render();

    await waitFor(() =>
      expect(container.textContent).toContain(
        '11 tasks interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Continue all').click());

    await waitFor(() =>
      expect(client.continueRestartRecoveries).toHaveBeenCalledTimes(2),
    );
    expect(
      client.continueRestartRecoveries.mock.calls[0]![0].sessions,
    ).toHaveLength(10);
    expect(
      client.continueRestartRecoveries.mock.calls[1]![0].sessions,
    ).toHaveLength(1);
  });

  // 21 件を 10 件ずつ続行し、2 回目の要求が失敗した場合: 1 回目で受理された 10 行（00〜09）は一覧から消えたまま、
  // 失敗以降は処理を止める（3 回目は送らない）。残り 11 行（10〜20）が表示され、応答なしの通知が出る。
  // 受理済みの行を再表示すると、二重に続行してしまう危険があるため。
  it('keeps accepted rows removed and stops after a later chunk is unanswered', async () => {
    const items = Array.from({ length: 21 }, (_, index) => ({
      sessionId: `${String(index).padStart(2, '0')}aaaaaa-aaaa-4111-8111-111111111111`,
      interruption: 'daemon_shutdown',
    }));
    client.getRestartRecoveries.mockResolvedValue(recoveryResult(items));
    let calls = 0;
    client.continueRestartRecoveries.mockImplementation(
      async (request: {
        sessions: Array<{ workspace: string; sessionId: string }>;
      }) => {
        calls += 1;
        if (calls === 2) throw new Error('offline');
        return {
          results: request.sessions.map((session) => ({
            workspace: session.workspace,
            sessionId: session.sessionId,
            status: 'accepted' as const,
            kind: 'interrupted_prompt' as const,
          })),
        };
      },
    );
    render();

    await waitFor(() =>
      expect(container.textContent).toContain(
        '21 tasks interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Continue all').click());

    await waitFor(() =>
      expect(container.textContent).toContain(
        'No reply from the daemon. Earlier sessions may already be running; check their state before retrying.',
      ),
    );
    expect(client.continueRestartRecoveries).toHaveBeenCalledTimes(2);
    expect(container.querySelectorAll('li')).toHaveLength(11);
    expect(container.textContent).not.toContain('00aaaaaa');
    expect(container.textContent).not.toContain('09aaaaaa');
    expect(container.textContent).toContain('10aaaaaa');
    expect(container.textContent).toContain('20aaaaaa');
  });

  // 1 回目のチャンクで出た not_continuable の通知が、2 回目のチャンク処理後も消えずに残ることを確認する
  // （後続チャンクの結果で通知を上書きしない）。
  it('keeps a not-continuable notice across later continue-all chunks', async () => {
    const items = Array.from({ length: 11 }, (_, index) => ({
      sessionId: `session-${index}`,
      interruption: 'daemon_shutdown',
    }));
    client.getRestartRecoveries.mockResolvedValue(recoveryResult(items));
    client.continueRestartRecoveries.mockImplementation(
      async (request: {
        sessions: Array<{ workspace: string; sessionId: string }>;
      }) => ({
        results: request.sessions.map((session) => ({
          workspace: session.workspace,
          sessionId: session.sessionId,
          status:
            session.sessionId === 'session-0'
              ? ('not_continuable' as const)
              : ('accepted' as const),
          ...(session.sessionId === 'session-0'
            ? { kind: 'degraded_history' as const }
            : { kind: 'interrupted_prompt' as const }),
        })),
      }),
    );
    render();

    await waitFor(() =>
      expect(container.textContent).toContain(
        '11 tasks interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Continue all').click());

    await waitFor(() =>
      expect(client.continueRestartRecoveries).toHaveBeenCalledTimes(2),
    );
    await waitFor(() =>
      expect(container.textContent).toContain(
        'This task is no longer waiting for recovery. (degraded_history)',
      ),
    );
    expect(
      container.querySelector('[data-testid="restart-recovery-panel"]'),
    ).not.toBeNull();
  });

  // 一覧が truncated（スキャン上限で打ち切り）だった場合、表示中の行を全部続行してもパネルを閉じず、
  // 「上限より先にも中断タスクがあるかもしれない。再スキャンして」と案内して Retry を残す。
  // Retry で再スキャンし、0 件ならパネルが消える。
  it('keeps a rescan affordance after continuing all visible truncated rows', async () => {
    client.getRestartRecoveries
      .mockResolvedValueOnce(
        recoveryResult(
          [{ sessionId: SESSION_A, interruption: 'daemon_shutdown' }],
          true,
        ),
      )
      .mockResolvedValueOnce({ workspaces: [] });
    client.continueRestartRecoveries.mockResolvedValue({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'accepted',
          kind: 'interrupted_prompt',
        },
      ],
    });
    render();
    await waitFor(() =>
      expect(container.textContent).toContain(
        '1 task interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Continue').click());

    await waitFor(() =>
      expect(container.textContent).toContain(
        'More interrupted tasks may be available beyond the scan limit. Retry to scan again.',
      ),
    );
    expect(
      container.querySelector('[data-testid="restart-recovery-panel"]'),
    ).not.toBeNull();
    act(() => buttonByText('Retry').click());
    await waitFor(() =>
      expect(client.getRestartRecoveries).toHaveBeenCalledTimes(2),
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="restart-recovery-panel"]'),
      ).toBeNull(),
    );
  });

  // 続行要求の応答待ち中に機能が一度無効（supported=false）になり、再び有効になって一覧を取り直した後で、
  // 古い要求の結果（not_continuable）が届いても反映しないことを確認する。
  // 【補足】finish は Promise の resolve 関数を外に取り出したもの。任意のタイミングで応答を返せるようにしている。
  // パネル側は requestEpoch（世代番号）で古い応答を識別して捨てる。
  it('ignores a late continuation result after the capability is restored', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([{ sessionId: SESSION_A, interruption: 'in_flight' }]),
    );
    let finish!: (value: DaemonRestartRecoveryContinueBatchResult) => void;
    const pending = new Promise<DaemonRestartRecoveryContinueBatchResult>(
      (resolve) => {
        finish = resolve;
      },
    );
    client.continueRestartRecoveries.mockReturnValue(pending);
    render();
    await waitFor(() =>
      expect(container.textContent).toContain(
        '1 task interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Continue').click());
    await waitFor(() =>
      expect(client.continueRestartRecoveries).toHaveBeenCalledOnce(),
    );
    render({ supported: false });
    expect(
      container.querySelector('[data-testid="restart-recovery-panel"]'),
    ).toBeNull();
    render();
    await waitFor(() =>
      expect(client.getRestartRecoveries).toHaveBeenCalledTimes(2),
    );
    await waitFor(() =>
      expect(container.textContent).toContain(
        '1 task interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());

    await act(async () => {
      finish({
        results: [
          {
            workspace: '/ws',
            sessionId: SESSION_A,
            status: 'not_continuable',
            kind: 'degraded_history',
          },
        ],
      });
      await Promise.resolve();
    });
    expect(container.textContent).toContain('11111111');
    expect(container.textContent).not.toContain(
      'This task is no longer waiting for recovery. (degraded_history)',
    );
  });

  // 通知表示中に機能が無くなったら（supported=false）、通知ごとパネルを消す。
  it('clears a notice when the capability disappears', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([{ sessionId: SESSION_A, interruption: 'in_flight' }]),
    );
    client.continueRestartRecoveries.mockResolvedValue({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'not_continuable',
          kind: 'degraded_history',
        },
      ],
    });
    render();

    await waitFor(() =>
      expect(container.textContent).toContain(
        '1 task interrupted by a restart',
      ),
    );
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Continue').click());
    await waitFor(() =>
      expect(container.textContent).toContain(
        'This task is no longer waiting for recovery. (degraded_history)',
      ),
    );

    render({ supported: false });
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="restart-recovery-panel"]'),
      ).toBeNull(),
    );
  });

  // 一覧取得（スキャン）が失敗したらエラーを表示し、「Hide」で閉じられることを確認する。
  it('lets the user dismiss a failed scan', async () => {
    client.getRestartRecoveries.mockRejectedValue(new Error('scan failed'));
    render();

    await waitFor(() =>
      expect(container.textContent).toContain(
        'Could not read interrupted tasks',
      ),
    );
    act(() => buttonByText('Hide').click());
    expect(
      container.querySelector('[data-testid="restart-recovery-panel"]'),
    ).toBeNull();
  });

  // 複数ワークスペースのうち 1 つ（/other）だけスキャンに失敗した場合、黙って隠さず「Could not scan: /other」と
  // 表示する。Retry で再スキャンし、全て成功（0 件）ならパネルが消える。
  it('surfaces a failed workspace member instead of hiding it', async () => {
    client.getRestartRecoveries
      .mockResolvedValueOnce({
        workspaces: [
          {
            workspace: '/ws',
            workspaceId: 'workspace-1',
            cwd: '/ws',
            v: 1 as const,
            items: [],
            truncated: false,
          },
          {
            workspace: '/other',
            error: {
              code: 'workspace_runtime_unavailable',
              message: 'Workspace runtime is not active.',
              status: 503,
            },
          },
        ],
      })
      .mockResolvedValue({ workspaces: [] });
    render({ workspaceCwds: ['/ws', '/other'] });

    await waitFor(() =>
      expect(container.textContent).toContain('Could not scan: /other'),
    );
    act(() => buttonByText('Retry').click());
    await waitFor(() =>
      expect(client.getRestartRecoveries).toHaveBeenCalledTimes(2),
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="restart-recovery-panel"]'),
      ).toBeNull(),
    );
  });

  // デーモンがこの機能に対応していない（supported=false）なら API を呼ばず、パネルも出さない。
  it('does not request when the daemon lacks the capability', async () => {
    render({ supported: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(client.getRestartRecoveries).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="restart-recovery-panel"]'),
    ).toBeNull();
  });

  // デーモンに接続できない（available=false）間も API を呼ばず、パネルも出さない。
  it('does not request while the daemon is unavailable', async () => {
    render({ available: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(client.getRestartRecoveries).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="restart-recovery-panel"]'),
    ).toBeNull();
  });

  // zh-CN ではバナー文言が中国語（「上次重启中断了 1 个任务」= 前回の再起動で 1 件のタスクが中断）になる。
  it('localizes the banner', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([
        { sessionId: SESSION_A, interruption: 'daemon_shutdown' },
      ]),
    );

    render({ language: 'zh-CN' });
    await waitFor(() =>
      expect(container.textContent).toContain('上次重启中断了 1 个任务'),
    );
  });
});
