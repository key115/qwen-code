// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionApproval,
} from './managed-agent-provider';
import { useManagedApprovalChange } from './use-managed-approval-change';

// 【補足】このファイルの役割: use-managed-approval-change.ts の useManagedApprovalChange フックのテスト。
// このフックは Managed セッションの承認モード（default / auto-edit / yolo）、プランモード、権限ルールの変更を
// 担当し、ManagedSessionsPage.tsx の承認モード切り替え UI から使われる。
// 主な検証観点:
// - 送信前に変更要求（intent）を sessionStorage へ保存し、応答が失われても同じ冪等キーで再確認（confirm）できること
// - 送信後にセッション概要を読み直し（refresh）、新しいリビジョン・モードが反映されたことを確認するまでロック（blocked）すること
// - サーバーの確定的な拒否（DEFINITIVE_ERRORS）と結果不明な失敗（'unconfirmed'）の区別
// - 機能非対応・ターン実行中・非表示（interactive=false）などの条件で送信しない（fail closed）こと
// sessionStorage のキーは `qwen-managed-approval:<provider.storageKey>:<sessionId>`（下の key 定数）。

// 【補足】外部から resolve できる Promise を作るヘルパー（「遅延 Promise」）。
// 非同期処理を途中で止めておき、任意のタイミングで完了させて状態を検証するために使う。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// 【補足】テスト共通データ:
// summary: 承認モード default・リビジョン 0・アイドル（completed）で、承認モード変更が可能なセッション概要
// options: サーバーが返す選択可能な承認モード一覧
// result: 'yolo' への変更が受理されリビジョン 1 になったという送信結果（受領証、receipt）
// changed: 変更が反映された後のセッション概要（読み直し結果）
const summary: ManagedAgentSessionSummary = {
  sessionId: 's1',
  agentId: `agent_${'a'.repeat(32)}`,
  approvalMode: 'default',
  approvalRevision: 0,
  title: 'Task',
  createdAt: 1,
  updatedAt: 1,
  admittedAt: 1,
  phase: 'completed',
  runtimeReady: true,
  runtimeState: 'ready',
  workspace: { workspaceId: 'workspace', cwdRelative: '.' },
  capabilities: { canSend: true, canCancel: false, approvalModeChange: true },
};
const options: ManagedSessionApproval = {
  supported: true,
  approvalMode: 'default',
  approvalRevision: 0,
  availableApprovalModes: ['default', 'auto-edit', 'yolo'],
};
const result = {
  sessionId: 's1',
  approvalMode: 'yolo' as const,
  approvalRevision: 1,
  replayed: false,
};
const changed = {
  ...summary,
  approvalMode: result.approvalMode,
  approvalRevision: result.approvalRevision,
};
const key = 'qwen-managed-approval:tenant:actor:s1';

describe('useManagedApprovalChange', () => {
  let root: Root;
  let current: ReturnType<typeof useManagedApprovalChange>;
  let provider: ManagedAgentProvider;
  let refresh: ReturnType<typeof vi.fn>;
  // 【補足】フックを実行して最新の戻り値を current に入れるだけのテスト用コンポーネント。
  // render() で session（概要）や interactive（画面に表示中か）を変えて再描画できる。
  function Probe({
    session = summary,
    interactive = true,
  }: {
    session?: ManagedAgentSessionSummary;
    interactive?: boolean;
  }) {
    current = useManagedApprovalChange(
      provider,
      'client',
      session.sessionId,
      session,
      refresh,
      interactive,
    );
    return null;
  }
  async function render(session = summary, interactive = true) {
    await act(async () => {
      root.render(<Probe session={session} interactive={interactive} />);
    });
  }
  beforeEach(() => {
    sessionStorage.clear();
    root = createRoot(document.createElement('div'));
    provider = {
      storageKey: 'tenant:actor',
      approvalChange: {
        queryOptions: vi.fn().mockResolvedValue(options),
        submit: vi.fn().mockResolvedValue(result),
      },
    } as unknown as ManagedAgentProvider;
    refresh = vi.fn().mockResolvedValue(changed);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  });

  // 【補足】送信（provider.submit）が呼ばれる時点で intent が既に sessionStorage に保存されていること、
  // 送信中は isBlocked() が即座に true になり 2 回目の submit は送られないこと、
  // 読み直し（refresh）で新しいリビジョンが確認できて初めてロック解除・保存データ削除されることを検証する。
  it('persists before sending and keeps the lock until an acknowledged revision is read back', async () => {
    const read = deferred<ManagedAgentSessionSummary>();
    refresh.mockReturnValue(read.promise);
    vi.mocked(provider.approvalChange!.submit).mockImplementation(
      async (_id, request, command) => {
        expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual({
          sessionId: 's1',
          ...request,
          idempotencyKey: command.idempotencyKey,
          requestId: command.requestId,
        });
        return result;
      },
    );
    await render();
    let pending!: ReturnType<typeof current.submit>;
    await act(async () => {
      pending = current.submit('yolo');
      expect(current.isBlocked()).toBe(true);
      void current.submit('default');
    });
    expect(current.blocked).toBe(true);
    expect(provider.approvalChange!.submit).toHaveBeenCalledOnce();
    await act(async () => {
      read.resolve(changed);
      await pending;
    });
    expect(current.blocked).toBe(false);
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  // 【補足】承認モードは変えずにプランモードだけを切り替える要求（planMode: true）が送られ、
  // 読み直しでモードとプランモードの両方が確認できたら完了となることを検証する。
  it('persists an independent Plan toggle with the same execution mode and confirms both fields', async () => {
    vi.mocked(provider.approvalChange!.queryOptions).mockResolvedValue({
      ...options,
      planModeSupported: true,
      planMode: false,
    });
    vi.mocked(provider.approvalChange!.submit).mockResolvedValue({
      ...result,
      approvalMode: 'default',
      planMode: true,
    });
    refresh.mockResolvedValue({
      ...summary,
      approvalRevision: 1,
      planMode: true,
    });
    await render();
    await act(async () => {
      await current.submit('default', true);
    });
    expect(provider.approvalChange!.submit).toHaveBeenCalledWith(
      's1',
      { approvalMode: 'default', expectedRevision: 0, planMode: true },
      expect.anything(),
    );
    expect(current.blocked).toBe(false);
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  // 【補足】受領証ではプランモード true なのに、読み直した概要が planMode: false の場合は
  // 反映未確認（unconfirmed）としてロックと保存済み intent を保持することを検証する。
  it('keeps a Plan receipt unconfirmed if readback reports only the mode and revision', async () => {
    vi.mocked(provider.approvalChange!.queryOptions).mockResolvedValue({
      ...options,
      planModeSupported: true,
    });
    vi.mocked(provider.approvalChange!.submit).mockResolvedValue({
      ...result,
      approvalMode: 'default',
      planMode: true,
    });
    refresh.mockResolvedValue({
      ...summary,
      approvalRevision: 1,
      planMode: false,
    });
    await render();
    await act(async () => {
      await current.submit('default', true);
    });
    expect(current.blocked).toBe(true);
    expect(current.pending?.planMode).toBe(true);
    expect(current.errorCode).toBe('unconfirmed');
  });

  // 【補足】送信の応答（ACK）がネットワークエラーで失われた後にページを再読み込み（アンマウント → 再マウント）すると、
  // 保存済み intent が復元され、自動では再送せず、ユーザーが confirm() したときだけ
  // 全く同じ内容・同じ冪等キー・同じリクエスト ID で再送されることを検証する（二重適用を防ぐ）。
  it('restores a lost ACK after refresh and retries the exact frozen request only on confirmation', async () => {
    vi.mocked(provider.approvalChange!.submit).mockRejectedValueOnce(
      new TypeError('lost response'),
    );
    await render();
    await act(async () => {
      await current.submit('yolo');
    });
    const saved: unknown = JSON.parse(sessionStorage.getItem(key)!);
    expect(current.errorCode).toBe('unconfirmed');
    await act(async () => root.unmount());
    root = createRoot(document.createElement('div'));
    await render();
    expect(provider.approvalChange!.submit).toHaveBeenCalledOnce();
    expect(current.pending).toEqual(saved);
    await act(async () => {
      await current.confirm();
    });
    const calls = vi.mocked(provider.approvalChange!.submit).mock.calls;
    expect(calls[1][0]).toBe(calls[0][0]);
    expect(calls[1][1]).toEqual(calls[0][1]);
    expect(calls[1][2].idempotencyKey).toBe(calls[0][2].idempotencyKey);
    expect(calls[1][2].requestId).toBe(calls[0][2].requestId);
    expect(current.blocked).toBe(false);
  });

  it.each([
    // 【補足】確定的な拒否コード（競合・ターン実行中・コンテキスト使用中・非対応モード・権限なし）では、
    // ロックと保存済み intent を解放してエラーコードを表示し、再送せずにオプションと概要を読み直すことを検証する。
    'approval_selection_conflict',
    'turn_active',
    'session_context_busy',
    'unsupported_approval_mode',
    'session_operation_forbidden',
  ])(
    'releases a definitively refused key and refreshes options without resubmission (%s)',
    async (code) => {
      vi.mocked(provider.approvalChange!.submit).mockRejectedValue(
        new JavaManagedAgentHttpError(409, code, code),
      );
      await render();
      await act(async () => {
        await current.submit('yolo');
      });
      expect(current.blocked).toBe(false);
      expect(current.errorCode).toBe(code);
      expect(provider.approvalChange!.submit).toHaveBeenCalledOnce();
      expect(provider.approvalChange!.queryOptions).toHaveBeenCalledTimes(2);
      expect(refresh).toHaveBeenCalledOnce();
    },
  );

  it.each([401, 404, 500, 409])(
    // 【補足】認証失敗（401）・存在しない（404）・サーバーエラー（500）・冪等キー競合（409 idempotency_conflict）
    // は「サーバーで適用されたか不明」なので、intent とロックを保持し unconfirmed とすることを検証する。
    'retains an uncertain key after authentication, availability or idempotency failures (%s)',
    async (status) => {
      vi.mocked(provider.approvalChange!.submit).mockRejectedValue(
        new JavaManagedAgentHttpError(
          status,
          'idempotency_conflict',
          'uncertain',
        ),
      );
      await render();
      await act(async () => {
        await current.submit('yolo');
      });
      expect(current.blocked).toBe(true);
      expect(current.errorCode).toBe('unconfirmed');
      expect(sessionStorage.getItem(key)).not.toBeNull();
    },
  );

  // 【補足】受理後の読み直しが古い（リビジョン 0 のまま）場合や、リビジョンは進んだが別のモード（default）を
  // 示す場合は intent を保持し続け、より新しいリビジョン（2）が読めた時点で完了扱いになることを検証する。
  // 【補足】run 関数は、読み直したリビジョンが受領証のリビジョン（1）より大きければ、自分の変更の後に
  // 別の変更が入ったものとみなし、モードが一致しなくても確認済みとして扱う。
  it('keeps an acknowledged request frozen if the readback is stale or names the wrong policy', async () => {
    refresh.mockResolvedValue(summary);
    await render();
    await act(async () => {
      await current.submit('yolo');
    });
    const saved = sessionStorage.getItem(key);
    expect(current.blocked).toBe(true);
    refresh.mockResolvedValue({
      ...changed,
      approvalMode: 'default',
      approvalRevision: 1,
    });
    await act(async () => {
      await current.confirm();
    });
    expect(sessionStorage.getItem(key)).toBe(saved);
    refresh.mockResolvedValue({
      ...changed,
      approvalMode: 'default',
      approvalRevision: 2,
    });
    await act(async () => {
      await current.confirm();
    });
    expect(current.blocked).toBe(false);
  });

  // 【補足】セッション s1 のオプション読み込み中に s2 へ切り替えた後、s1 の応答が遅れて届いても
  // s2 のオプションを上書きしないこと、切り替え前に取得した submit 関数からは送信されないことを検証する。
  it('ignores stale options from another Session and never changes its selection', async () => {
    const first = deferred<ManagedSessionApproval>();
    vi.mocked(provider.approvalChange!.queryOptions).mockImplementation((id) =>
      id === 's1'
        ? first.promise
        : Promise.resolve({
            ...options,
            availableApprovalModes: ['auto-edit'],
          }),
    );
    await render();
    expect(current.optionsLoading).toBe(true);
    const staleSubmit = current.submit;
    await render({ ...summary, sessionId: 's2' });
    await act(async () => {
      first.resolve(options);
    });
    expect(current.options?.availableApprovalModes).toEqual(['auto-edit']);
    await act(async () => {
      await staleSubmit('auto-edit');
    });
    expect(provider.approvalChange!.submit).not.toHaveBeenCalled();
  });

  // 【補足】sessionStorage への保存が失敗する（容量超過・無効化など）場合は、応答喪失時に復元できないため
  // 送信自体を行わず storage_unavailable エラーにすることを検証する。
  it('does not submit when storage cannot retain the original operation', async () => {
    await render();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('unavailable');
    });
    await act(async () => {
      await current.submit('yolo');
    });
    expect(provider.approvalChange!.submit).not.toHaveBeenCalled();
    expect(current.errorCode).toBe('storage_unavailable');
  });

  // 【補足】次のいずれの条件でも送信しないこと（安全側に倒す）を検証する:
  // 1) 概要の capabilities に承認モード変更機能が無い（オプションも読まない）
  // 2) ターン実行中（agent_running）でライブ変更に非対応
  // 3) 選択したモード（auto-edit）が選択肢に無い 4) オプションが supported: false
  it('fails closed for missing capability, active Turns and unsupported options', async () => {
    await render({
      ...summary,
      capabilities: { ...summary.capabilities, approvalModeChange: undefined },
    });
    expect(provider.approvalChange!.queryOptions).not.toHaveBeenCalled();
    await act(async () => {
      await current.submit('yolo');
    });
    await render({ ...summary, phase: 'agent_running' });
    await act(async () => {
      await current.submit('yolo');
    });
    vi.mocked(provider.approvalChange!.queryOptions).mockResolvedValue({
      ...options,
      availableApprovalModes: ['default', 'yolo'],
    });
    await render();
    await act(async () => current.reloadOptions());
    await act(async () => {
      await current.submit('auto-edit');
    });
    vi.mocked(provider.approvalChange!.queryOptions).mockResolvedValue({
      ...options,
      supported: false,
    });
    await act(async () => current.reloadOptions());
    await act(async () => {
      await current.submit('yolo');
    });
    expect(provider.approvalChange!.submit).not.toHaveBeenCalled();
  });

  it.each(['agent_running', 'tool_running', 'waiting_runtime'] as const)(
    // 【補足】ターン実行中の各フェーズでも liveSupported なら承認モードの変更は送信できるが、
    // プランモードの切り替えはアイドル時のみ許可され送信されないことを検証する。
    'changes the execution policy during %s only with live support and keeps Plan idle-only',
    async (phase) => {
      vi.mocked(provider.approvalChange!.queryOptions).mockResolvedValue({
        ...options,
        liveSupported: true,
        planModeSupported: true,
      });
      await render({ ...summary, phase });
      await act(async () => {
        await current.submit('default', true);
      });
      expect(provider.approvalChange!.submit).not.toHaveBeenCalled();
      await act(async () => {
        await current.submit('yolo');
      });
      expect(provider.approvalChange!.submit).toHaveBeenCalledWith(
        's1',
        { approvalMode: 'yolo', expectedRevision: 0 },
        expect.objectContaining({ clientId: 'client' }),
      );
    },
  );

  // 【補足】ターンを取り消し中（cancelling）のときは、ライブ変更に対応していても新しい選択を送らないこと。
  it('refuses a new live selection while the Turn is cancelling', async () => {
    vi.mocked(provider.approvalChange!.queryOptions).mockResolvedValue({
      ...options,
      liveSupported: true,
    });
    await render({ ...summary, phase: 'cancelling' });
    await act(async () => {
      await current.submit('yolo');
    });
    expect(provider.approvalChange!.submit).not.toHaveBeenCalled();
  });

  // 【補足】interactive=false（非表示）の間はオプション取得も送信もしないこと、
  // 一方で保存済みの intent は、その後に機能が無効化された状態でも confirm() で元の冪等キーのまま
  // 確認（再送）でき、完了後に pending が消えることを検証する。
  it('does not fetch or submit while hidden and can confirm a frozen receipt after capability withdrawal', async () => {
    await render(summary, false);
    expect(provider.approvalChange!.queryOptions).not.toHaveBeenCalled();
    await act(async () => {
      await current.submit('yolo');
    });
    expect(provider.approvalChange!.submit).not.toHaveBeenCalled();
    sessionStorage.setItem(
      key,
      JSON.stringify({
        sessionId: 's1',
        approvalMode: 'yolo',
        expectedRevision: 0,
        idempotencyKey: 'original',
        requestId: 'original-request',
      }),
    );
    await act(async () => root.unmount());
    root = createRoot(document.createElement('div'));
    await render({
      ...summary,
      capabilities: { ...summary.capabilities, approvalModeChange: undefined },
    });
    await act(async () => {
      await current.confirm();
    });
    expect(provider.approvalChange!.submit).toHaveBeenCalledWith(
      's1',
      { approvalMode: 'yolo', expectedRevision: 0 },
      expect.objectContaining({ idempotencyKey: 'original' }),
    );
    expect(current.pending).toBeUndefined();
  });

  // 【補足】権限ルール（allow / ask / deny）の変更も intent として保存され、応答喪失後の confirm() で
  // 元のルール・元の冪等キーのまま再送され、オプションの読み直しでルールが反映済みと確認できたら完了することを検証する。
  it('persists rule changes and retries the original policy after a lost reply', async () => {
    const permissionRules = { allow: ['Read'], ask: [], deny: ['Bash(rm *)'] };
    vi.mocked(provider.approvalChange!.queryOptions).mockResolvedValue({
      ...options,
      permissionRulesSupported: true,
    });
    vi.mocked(provider.approvalChange!.submit)
      .mockRejectedValueOnce(new TypeError('lost reply'))
      .mockResolvedValue({
        ...result,
        approvalMode: 'default',
        permissionRules,
      });
    refresh.mockResolvedValue({ ...summary, approvalRevision: 1 });
    await render();
    await act(async () => {
      await current.submit('default', undefined, permissionRules);
    });
    const intent = JSON.parse(sessionStorage.getItem(key)!);
    expect(intent.permissionRules).toEqual(permissionRules);
    expect(current.blocked).toBe(true);
    vi.mocked(provider.approvalChange!.queryOptions).mockResolvedValue({
      ...options,
      approvalRevision: 1,
      permissionRulesSupported: true,
      permissionRules,
    });
    await act(async () => {
      await current.confirm();
    });
    expect(current.pending).toBeUndefined();
    expect(
      vi.mocked(provider.approvalChange!.submit).mock.calls[1][2]
        .idempotencyKey,
    ).toBe(intent.idempotencyKey);
    expect(provider.approvalChange!.submit).toHaveBeenLastCalledWith(
      's1',
      { approvalMode: 'default', expectedRevision: 0, permissionRules },
      expect.objectContaining({ idempotencyKey: intent.idempotencyKey }),
    );
  });

  // 【補足】ライブでのモード変更が可能でも、ターン実行中の権限ルール編集は送信しないこと。
  it('blocks rule edits during a Turn even when live mode changes are available', async () => {
    vi.mocked(provider.approvalChange!.queryOptions).mockResolvedValue({
      ...options,
      liveSupported: true,
      permissionRulesSupported: true,
    });
    await render({ ...summary, phase: 'agent_running' });
    await act(async () => {
      await current.submit('default', undefined, {
        allow: [],
        ask: ['Read'],
        deny: [],
      });
    });
    expect(provider.approvalChange!.submit).not.toHaveBeenCalled();
  });

  // 【補足】受領証に送ったはずの権限ルールが含まれていない（別のポリシーを示す）場合は、
  // 未確認（unconfirmed）として intent を保持することを検証する。
  it('retains an unconfirmed rule intent when the receipt contains another policy', async () => {
    vi.mocked(provider.approvalChange!.queryOptions).mockResolvedValue({
      ...options,
      permissionRulesSupported: true,
    });
    vi.mocked(provider.approvalChange!.submit).mockResolvedValue({
      ...result,
      approvalMode: 'default',
    });
    await render();
    await act(async () => {
      await current.submit('default', undefined, {
        allow: [],
        ask: ['Read'],
        deny: [],
      });
    });
    expect(current.errorCode).toBe('unconfirmed');
    expect(current.pending?.permissionRules?.ask).toEqual(['Read']);
  });

  // 【補足】応答喪失後に別のターンが実行中になり変更機能が無効化されても、新しい選択（default）は受け付けず、
  // 元の intent の confirm() だけは同じ冪等キーで再送できることを検証する。
  it('confirms the original receipt after another Turn becomes active without admitting a new selection', async () => {
    vi.mocked(provider.approvalChange!.submit).mockRejectedValueOnce(
      new TypeError('lost response'),
    );
    await render();
    await act(async () => {
      await current.submit('yolo');
    });
    const original = current.pending!;
    await render({
      ...summary,
      phase: 'agent_running',
      capabilities: {
        ...summary.capabilities,
        canSend: false,
        approvalModeChange: false,
      },
    });
    await act(async () => {
      await current.submit('default');
      await current.confirm();
    });
    expect(provider.approvalChange!.submit).toHaveBeenCalledTimes(2);
    expect(
      vi.mocked(provider.approvalChange!.submit).mock.calls[1][2]
        .idempotencyKey,
    ).toBe(original.idempotencyKey);
    expect(current.pending).toBeUndefined();
  });
});
