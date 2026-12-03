// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedContextCompressionOperation,
} from './managed-agent-provider';
import { useManagedContextCompression } from './use-managed-context-compression';

// 【補足】このファイルの役割: use-managed-context-compression.ts の useManagedContextCompression フックのテスト。
// このフックはコンテキスト圧縮（会話履歴を要約してトークン使用量を減らす処理）をサーバーに依頼し、
// 完了までポーリングで見届ける（ManagedSessionsPage.tsx のコンテキスト使用量 UI から使われる）。
// 主な検証観点:
// - 送信前に要求（intent）を sessionStorage に保存し、応答喪失・リロード後も同じ冪等キー／operationId で追跡を再開できること
// - 受理後は operationId で query をポーリングし、完了後に概要を読み直して compactionRevision の進みを確認すること
// - 確定的な拒否（403/409）と結果不明な失敗の区別、別セッションへの切り替え後の遅延応答の破棄
// 【補足】テスト共通データ: summary は圧縮リビジョン 0 のアイドルなセッション、operation は
// 圧縮が完了（compressed）してリビジョンが 9 に進んだという操作結果。storageKey は保存先のキー。
const summary: ManagedAgentSessionSummary = {
  sessionId: 's1',
  title: 'Session',
  workspace: { workspaceId: 'ws', cwdRelative: '.', contextRevision: 1 },
  compactionRevision: 0,
  createdAt: 1,
  admittedAt: 1,
  updatedAt: 1,
  phase: 'completed',
  runtimeReady: true,
  runtimeState: 'ready',
  capabilities: { canSend: true, canCancel: false, contextCompression: true },
};
const operation: ManagedContextCompressionOperation = {
  sessionId: 's1',
  operationId: 'op',
  type: 'context_compression',
  status: 'completed',
  expectedCompactionRevision: 0,
  compactionRevision: 9,
  outcome: 'compressed',
  replayed: false,
};
const storageKey = 'qwen-managed-compression:tenant:actor:s1';

describe('useManagedContextCompression', () => {
  let root: Root;
  let current: ReturnType<typeof useManagedContextCompression>;
  let provider: ManagedAgentProvider;
  let refresh: ReturnType<typeof vi.fn>;

  // 【補足】フックを実行して最新の戻り値を current に入れるテスト用コンポーネント。
  // 第 6 引数は「今圧縮を実行してよいか」を返す関数（available で切り替える）。
  function Probe({
    session,
    available,
  }: {
    session: ManagedAgentSessionSummary;
    available: boolean;
  }) {
    current = useManagedContextCompression(
      provider,
      'client',
      session.sessionId,
      session,
      refresh,
      () => available,
    );
    return null;
  }
  const render = (session = summary, available = true) =>
    act(async () => {
      root.render(<Probe session={session} available={available} />);
    });
  beforeEach(() => {
    sessionStorage.clear();
    root = createRoot(document.createElement('div'));
    provider = {
      storageKey: 'tenant:actor',
      contextCompression: {
        submit: vi.fn().mockResolvedValue(operation),
        query: vi.fn().mockResolvedValue(operation),
      },
    } as unknown as ManagedAgentProvider;
    refresh = vi.fn().mockResolvedValue({ ...summary, compactionRevision: 9 });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // 【補足】リビジョン 0 の圧縮要求が POST の前に sessionStorage に保存されていること、
  // 送信中は blocked かつ usageInvalidated（使用量表示が古い）になり、概要の読み直しでリビジョン 9 が
  // 確認できたら blocked が解除され結果 compressed が出て、保存データが削除されることを検証する。
  it('saves a revision-zero request before POST and waits for its committed projection', async () => {
    let resolve!: (value: ManagedAgentSessionSummary) => void;
    refresh.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    vi.mocked(provider.contextCompression!.submit).mockImplementation(
      async (_id, request, options) => {
        expect(JSON.parse(sessionStorage.getItem(storageKey)!)).toMatchObject({
          expectedCompactionRevision: 0,
          idempotencyKey: options.idempotencyKey,
        });
        expect(request).toEqual({ expectedCompactionRevision: 0 });
        return operation;
      },
    );
    await render();
    let pending!: Promise<void>;
    await act(async () => {
      pending = current.controls!.compress();
    });
    expect(current.blocked).toBe(true);
    expect(current.usageInvalidated).toBe(true);
    await act(async () => {
      resolve({ ...summary, compactionRevision: 9 });
      await pending;
    });
    expect(current.blocked).toBe(false);
    expect(current.controls?.result).toEqual({ kind: 'compressed' });
    expect(sessionStorage.length).toBe(0);
  });

  // 【補足】応答（ACK）が失われた要求はリロード後も保持されて blocked のままとなり、自動で再送はせず、
  // confirm() で同じ内容・同じ冪等キーで再送されることを検証する（サーバーでの二重圧縮を防ぐ）。
  it('retains a lost-ACK request through refresh and reuses its key on confirmation', async () => {
    vi.mocked(provider.contextCompression!.submit).mockRejectedValueOnce(
      new TypeError('lost ACK'),
    );
    await render();
    await act(async () => current.controls!.compress());
    const first = vi.mocked(provider.contextCompression!.submit).mock.calls[0];
    expect(current.errorCode).toBe('unconfirmed');
    await act(async () => root.unmount());
    root = createRoot(document.createElement('div'));
    await render();
    expect(current.blocked).toBe(true);
    expect(provider.contextCompression!.submit).toHaveBeenCalledOnce();
    await act(async () => current.confirm());
    const second = vi.mocked(provider.contextCompression!.submit).mock.calls[1];
    expect(second[1]).toEqual(first[1]);
    expect(second[2].idempotencyKey).toBe(first[2].idempotencyKey);
    expect(current.blocked).toBe(false);
  });

  // 【補足】operationId を持つ保存済み intent があれば、再マウント時に圧縮機能が無効化されていても
  // 新規送信はせず、その操作の状態を query で確認して決着させることを検証する。
  it('queries a known operation on remount even after capability revocation', async () => {
    sessionStorage.setItem(
      storageKey,
      JSON.stringify({
        sessionId: 's1',
        operationId: 'op',
        expectedCompactionRevision: 0,
        idempotencyKey: 'original',
      }),
    );
    await render({
      ...summary,
      capabilities: { ...summary.capabilities, contextCompression: false },
    });
    expect(provider.contextCompression!.query).toHaveBeenCalledWith(
      's1',
      'op',
      expect.anything(),
    );
    expect(provider.contextCompression!.submit).not.toHaveBeenCalled();
    expect(current.blocked).toBe(false);
  });

  // 【補足】概要の contextCompressionOperationId（他のタブ等で開始された圧縮）を検知したら、
  // 新しい要求を作らずにその操作を query で追跡し、同じ operationId での再描画では再問い合わせしないことを検証する。
  it('adopts another tab operation from the summary without creating a new request', async () => {
    await render({ ...summary, contextCompressionOperationId: 'op' });
    expect(provider.contextCompression!.query).toHaveBeenCalledWith(
      's1',
      'op',
      expect.anything(),
    );
    expect(provider.contextCompression!.submit).not.toHaveBeenCalled();
    expect(current.controls?.result).toEqual({ kind: 'compressed' });
    expect(current.blocked).toBe(false);
    await render({ ...summary, contextCompressionOperationId: 'op' });
    expect(provider.contextCompression!.query).toHaveBeenCalledOnce();
  });

  // 【補足】サーバーが「圧縮不要（noop）」と返した場合、リビジョンが進まなくても正常完了とし、
  // 使用量表示を無効化しないことを検証する。
  it('accepts a durable noop without advancing the revision or invalidating usage', async () => {
    vi.mocked(provider.contextCompression!.submit).mockResolvedValue({
      ...operation,
      outcome: 'noop',
      compactionRevision: 0,
    });
    refresh.mockResolvedValue(summary);
    await render();
    await act(async () => current.controls!.compress());
    expect(current.controls?.result).toEqual({ kind: 'noop' });
    expect(current.usageInvalidated).toBe(false);
    expect(current.blocked).toBe(false);
  });

  // 【補足】状態が recovery_blocked（回復待ち）の場合は同じ操作のまま blocked を維持し、
  // 1 秒後のポーリング（query）で完了を確認したら解除すること、再送（submit）はしないことを検証する。
  it('keeps recovery-blocked work in the same operation and queries until complete', async () => {
    vi.useFakeTimers();
    vi.mocked(provider.contextCompression!.submit).mockResolvedValue({
      ...operation,
      status: 'recovery_blocked',
      outcome: undefined,
      compactionRevision: undefined,
    });
    await render();
    let pending!: Promise<void>;
    await act(async () => {
      pending = current.controls!.compress();
    });
    expect(current.blocked).toBe(true);
    expect(current.errorCode).toBe('recovery_blocked');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      await pending;
    });
    expect(provider.contextCompression!.submit).toHaveBeenCalledOnce();
    expect(provider.contextCompression!.query).toHaveBeenCalledOnce();
    expect(current.blocked).toBe(false);
  });

  // 【補足】受理された操作が running のまま 60 秒のタイムアウトに達したら、追跡を止めて unconfirmed とするが
  // intent は保持し、confirm() では再送せず query で完了を確認できることを検証する。
  it('retains accepted work after a request timeout and confirms by query', async () => {
    vi.useFakeTimers();
    vi.mocked(provider.contextCompression!.submit).mockResolvedValue({
      ...operation,
      status: 'running',
      outcome: undefined,
      compactionRevision: undefined,
    });
    vi.mocked(provider.contextCompression!.query).mockResolvedValue({
      ...operation,
      status: 'running',
      outcome: undefined,
      compactionRevision: undefined,
    });
    await render();
    let pending!: Promise<void>;
    await act(async () => {
      pending = current.controls!.compress();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      await pending;
    });
    expect(current.blocked).toBe(true);
    expect(current.busy).toBe(false);
    expect(current.errorCode).toBe('unconfirmed');
    vi.mocked(provider.contextCompression!.query).mockResolvedValue(operation);
    await act(async () => current.confirm());
    expect(provider.contextCompression!.submit).toHaveBeenCalledOnce();
    expect(current.blocked).toBe(false);
  });

  // 【補足】受理結果の sessionId が要求と異なる（応答の取り違え）場合は成功とみなさず、unconfirmed で保持することを検証する。
  it('does not treat a mismatched accepted result as permission to send', async () => {
    vi.mocked(provider.contextCompression!.submit).mockResolvedValue({
      ...operation,
      sessionId: 'other',
    });
    await render();
    await act(async () => current.controls!.compress());
    expect(current.blocked).toBe(true);
    expect(current.controls?.result).toBeUndefined();
    expect(current.errorCode).toBe('unconfirmed');
  });

  // 【補足】操作がサーバー側で failed（例: model_error）と確定した場合は、概要の読み直しが失敗しても
  // blocked を解除してエラーを表示し、保存データを削除することを検証する。
  it('settles a known failure even when refreshing the summary fails', async () => {
    vi.mocked(provider.contextCompression!.submit).mockResolvedValue({
      ...operation,
      status: 'failed',
      outcome: undefined,
      failureCode: 'model_error',
    });
    refresh.mockRejectedValue(new Error('offline'));
    await render();
    await act(async () => current.controls!.compress());
    expect(current.blocked).toBe(false);
    expect(current.errorCode).toBe('model_error');
    expect(current.controls?.result).toEqual({ kind: 'failed' });
    expect(sessionStorage.length).toBe(0);
  });

  it.each([403, 409])(
    // 【補足】受理前に 403/409 の確定的な拒否（session_context_busy）を受けたら、intent を破棄して
    // blocked を解除しエラーを表示することを検証する。
    'releases an unaccepted request after a definitive %s refusal',
    async (status) => {
      vi.mocked(provider.contextCompression!.submit).mockRejectedValue(
        new JavaManagedAgentHttpError(status, 'session_context_busy', 'busy'),
      );
      await render();
      await act(async () => current.controls!.compress());
      expect(current.blocked).toBe(false);
      expect(current.errorCode).toBe('session_context_busy');
      expect(sessionStorage.length).toBe(0);
    },
  );

  it.each([401, 404, 408, 429, 500])(
    // 【補足】401/404/408/429/500 は適用されたか不明なので、元の冪等キーを保持して unconfirmed とすることを検証する。
    'retains the original key after an uncertain %s response',
    async (status) => {
      vi.mocked(provider.contextCompression!.submit).mockRejectedValue(
        new JavaManagedAgentHttpError(status, 'unavailable', 'unavailable'),
      );
      await render();
      await act(async () => current.controls!.compress());
      expect(current.blocked).toBe(true);
      expect(current.errorCode).toBe('unconfirmed');
      expect(JSON.parse(sessionStorage.getItem(storageKey)!)).toHaveProperty(
        'idempotencyKey',
      );
    },
  );

  // 【補足】sessionStorage に保存できなければ、応答喪失時に追跡できないため送信しないこと。
  it('does not submit when storage is unavailable', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    await render();
    await act(async () => current.controls!.compress());
    expect(provider.contextCompression!.submit).not.toHaveBeenCalled();
    expect(current.blocked).toBe(false);
    expect(current.errorCode).toBe('storage_unavailable');
  });

  // 【補足】成功後に保存データの削除が失敗しても成功表示は維持し（storage_update_failed を通知）、
  // リロード後は残った intent の operationId を query して再送せずに成功を再確認することを検証する。
  it('keeps a confirmed success when removing the saved intent fails and reads it again on refresh', async () => {
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    await render();
    await act(async () => current.controls!.compress());
    expect(current.blocked).toBe(false);
    expect(current.controls?.result).toEqual({ kind: 'compressed' });
    expect(current.errorCode).toBe('storage_update_failed');
    await act(async () => root.unmount());
    root = createRoot(document.createElement('div'));
    await render();
    expect(provider.contextCompression!.query).toHaveBeenCalledWith(
      's1',
      'op',
      expect.anything(),
    );
    expect(provider.contextCompression!.submit).toHaveBeenCalledOnce();
    expect(current.controls?.result).toEqual({ kind: 'compressed' });
  });

  // 【補足】操作は完了したが概要の読み直しに失敗した場合、使用量表示は不明扱い（usageInvalidated）のまま、
  // blocked と保存済みの operationId を保持して後で確認できるようにすることを検証する。
  it('keeps usage unknown and retains the operation if its completed projection cannot be refreshed', async () => {
    refresh.mockRejectedValue(new Error('offline'));
    await render();
    await act(async () => current.controls!.compress());
    expect(current.usageInvalidated).toBe(true);
    expect(current.blocked).toBe(true);
    expect(JSON.parse(sessionStorage.getItem(storageKey)!)).toHaveProperty(
      'operationId',
      'op',
    );
  });

  // 【補足】送信中に別セッション（s2）へ切り替えた後に s1 の応答が届いても、s2 の状態（blocked・結果）に
  // 反映せず概要の読み直しもしないが、s1 の保存データは残る（後で s1 に戻ったとき確認できる）ことを検証する。
  it('ignores late responses after selecting a different Session', async () => {
    let resolve!: (value: ManagedContextCompressionOperation) => void;
    vi.mocked(provider.contextCompression!.submit).mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await render();
    let pending!: Promise<void>;
    await act(async () => {
      pending = current.controls!.compress();
    });
    await render({ ...summary, sessionId: 's2' });
    await act(async () => {
      resolve(operation);
      await pending;
    });
    expect(current.blocked).toBe(false);
    expect(current.controls?.result).toBeUndefined();
    expect(refresh).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(storageKey)).not.toBeNull();
  });

  // 【補足】ボタンの連打（同期的な 2 回呼び出し）でも送信は 1 回だけであること、
  // また古い描画で取得した compress 関数でも、最新の「実行可否」判定（available=false）に従い送信しないことを検証する。
  it('blocks duplicate clicks synchronously and observes the current availability guard', async () => {
    let resolve!: (value: ManagedContextCompressionOperation) => void;
    vi.mocked(provider.contextCompression!.submit).mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await render();
    const staleCompress = current.controls!.compress;
    let pending!: Promise<void>;
    await act(async () => {
      pending = staleCompress();
      await staleCompress();
    });
    expect(provider.contextCompression!.submit).toHaveBeenCalledOnce();
    await act(async () => {
      resolve(operation);
      await pending;
    });
    await render(summary, false);
    await act(async () => staleCompress());
    expect(provider.contextCompression!.submit).toHaveBeenCalledOnce();
  });
});
