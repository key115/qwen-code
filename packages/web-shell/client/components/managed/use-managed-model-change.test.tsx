// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedModelChangeResult,
  ManagedSessionModels,
} from './managed-agent-provider';
import { useManagedModelChange } from './use-managed-model-change';

// 【補足】このファイルの役割: use-managed-model-change.ts の useManagedModelChange フック
// （マネージドセッションの LLM モデル切替。ManagedSessionsPage.tsx のモデル選択 UI から利用）を検証するテスト。
// 1 行目の `@vitest-environment jsdom` は DOM と sessionStorage を使える環境で実行させる指定。
// 主な検証観点:
// - 有効な成功応答（receipt）を受け取った時点で切替完了とし、後続の summary 再取得の成否に左右されないこと
// - 送信の直列化（同時に 1 件だけ）とタイムアウト時の解放・中断
// - revision（サーバーが変更ごとに増やす版番号）が大きい選択を常に採用し、古い読み取りで巻き戻らないこと
// - 失敗を自動再送しないこと、セッション切替後の古い応答・古い一覧・古い submit 関数を無視すること
// - 権限（modelChange）・interactive・対応状況（supported）が揃わないと送信しないこと

// 【補足】外から resolve できる Promise を作るヘルパー（いわゆる deferred）。
// 応答のタイミングをテスト側で制御し、「送信中」の状態を観察するために使う。
// `let resolve!:` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// 【補足】以下はテスト共通のデータ。summary はモデル変更が許可された（modelChange: true）セッション s1、
// options はモデル A / B を選べる一覧（現在の revision は 0）、result は B への切替成功応答（revision 1）、
// changed は切替後の summary。key は旧実装が送信中状態を保存していた sessionStorage のキーで、
// 現在の実装が何も保存しない（null のまま）ことの確認に使う。
const summary: ManagedAgentSessionSummary = {
  sessionId: 's1',
  title: 'Task',
  createdAt: 1,
  updatedAt: 1,
  admittedAt: 1,
  phase: 'completed',
  runtimeReady: true,
  runtimeState: 'ready',
  workspace: { workspaceId: 'workspace', cwdRelative: '.' },
  capabilities: { canSend: true, canCancel: false, modelChange: true },
};
const options: ManagedSessionModels = {
  supported: true,
  modelSelection: { revision: 0 },
  models: [
    { modelId: 'A', label: 'Model A' },
    { modelId: 'B', label: 'Model B' },
  ],
};
const result: ManagedModelChangeResult = {
  sessionId: 's1',
  modelSelection: { modelId: 'B', revision: 1 },
  replayed: false,
};
const changed = { ...summary, modelSelection: result.modelSelection };
const key = 'qwen-managed-model:tenant:actor:s1';

describe('useManagedModelChange', () => {
  let root: Root;
  let current: ReturnType<typeof useManagedModelChange>;
  let provider: ManagedAgentProvider;
  let refresh: ReturnType<typeof vi.fn>;
  // 【補足】フックを呼んで戻り値を current に保存するだけの検証用コンポーネント。
  // session と interactive を props で差し替え、セッション切替や操作可否の変化を再現する。
  function Probe({
    session = summary,
    interactive = true,
  }: {
    session?: ManagedAgentSessionSummary;
    interactive?: boolean;
  }) {
    current = useManagedModelChange(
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
  // 【補足】provider.modelChange は queryOptions（モデル一覧取得）と submit（切替送信）のモック。
  // refresh は切替後に呼ばれる summary 再取得のモックで、既定では切替後の summary を返す。
  beforeEach(() => {
    sessionStorage.clear();
    root = createRoot(document.createElement('div'));
    provider = {
      storageKey: 'tenant:actor',
      modelChange: {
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

  // 【補足】切替後の summary 再取得（refresh）が終わらない場合と失敗する場合の 2 通りで、
  // 送信自体は成功応答の受信で完了する（true を返し、選択が B/revision 1 になり、ブロックもエラーも残らない）
  // ことを確認する。再取得はバックグラウンドの補助処理であり、成功を「確認待ち」に戻してはならないため。
  it.each(['pending', 'failed'])(
    'finishes on the successful receipt while the background summary read is %s',
    async (read) => {
      if (read === 'pending') refresh.mockReturnValue(new Promise(() => {}));
      else refresh.mockRejectedValue(new TypeError('read failed'));
      await render();
      let succeeded: boolean | undefined;
      await act(async () => {
        succeeded = await current.submit('B');
      });
      expect(succeeded).toBe(true);
      expect(current.selection).toEqual(result.modelSelection);
      expect(current.blocked).toBe(false);
      expect(current.isBlocked()).toBe(false);
      expect(current.errorCode).toBeUndefined();
      expect(provider.modelChange!.submit).toHaveBeenCalledOnce();
      expect(refresh).toHaveBeenCalledOnce();
      expect(sessionStorage.getItem(key)).toBeNull();
    },
  );

  // 【補足】送信中にもう一度 submit（A）を呼んでも 2 件目は送られず（直列化）、isBlocked() が
  // 即座に true になること、ストレージ保存や再確認なしに冪等キー付きで送信されることを確認する。
  it('serializes in-flight writes without requiring storage or a second confirmation', async () => {
    const receipt = deferred<ManagedModelChangeResult>();
    vi.mocked(provider.modelChange!.submit).mockReturnValue(receipt.promise);
    await render();
    let write!: ReturnType<typeof current.submit>;
    await act(async () => {
      write = current.submit('B');
      expect(current.isBlocked()).toBe(true);
      void current.submit('A');
    });
    expect(current.blocked).toBe(true);
    expect(provider.modelChange!.submit).toHaveBeenCalledOnce();
    expect(
      vi.mocked(provider.modelChange!.submit).mock.calls[0][2].idempotencyKey,
    ).toEqual(expect.any(String));
    await act(async () => {
      receipt.resolve(result);
      await write;
    });
    expect(current.blocked).toBe(false);
    expect(current.selection).toEqual(result.modelSelection);
  });

  // 【補足】プロバイダーが永遠に応答せず中断シグナルも無視する場合でも、30 秒のタイムアウト
  // （utils/action-timeout.ts の withActionTimeout）で送信を失敗扱いにして UI のブロックを解除し、
  // 放棄した要求の AbortSignal を中断済みにすることを確認する。偽タイマーで 30 秒進めている。
  it('releases a timed-out write even when the provider ignores cancellation', async () => {
    vi.mocked(provider.modelChange!.submit).mockReturnValue(
      new Promise(() => {}),
    );
    await render();
    vi.useFakeTimers();
    try {
      let write!: ReturnType<typeof current.submit>;
      await act(async () => {
        write = current.submit('B');
      });
      expect(current.blocked).toBe(true);
      let succeeded: boolean | undefined;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
        succeeded = await write;
      });
      expect(succeeded).toBe(false);
      expect(current.blocked).toBe(false);
      expect(current.isBlocked()).toBe(false);
      expect(current.errorCode).toBe('failed');
      expect(provider.modelChange!.submit).toHaveBeenCalledOnce();
      // The released UI must not leave the abandoned write running.
      // （訳: 解放された UI は、放棄した書き込みを実行中のまま残してはならない。）
      expect(
        vi.mocked(provider.modelChange!.submit).mock.calls[0][2].signal.aborted,
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】切替成功（B/revision 1）の後に、古い summary（A/revision 0）や古い一覧が届いても
  // 選択が A に巻き戻らないこと、次の切替では成功応答の revision（1）を expectedRevision として
  // 送ることを確認する（楽観的排他制御で使う版番号を正しく引き継ぐため）。
  it('does not roll back a receipt under stale reads and uses its revision for the next choice', async () => {
    const stale = { ...summary, modelSelection: { modelId: 'A', revision: 0 } };
    refresh.mockResolvedValue(stale);
    await render();
    await act(async () => {
      await current.submit('B');
    });
    await render(stale);
    await act(async () => current.reloadOptions());
    expect(current.selection).toEqual(result.modelSelection);
    vi.mocked(provider.modelChange!.submit).mockResolvedValue({
      sessionId: 's1',
      modelSelection: { modelId: 'A', revision: 2 },
      replayed: false,
    });
    await act(async () => {
      await current.submit('A');
    });
    expect(provider.modelChange!.submit).toHaveBeenLastCalledWith(
      's1',
      { modelId: 'A', expectedRevision: 1 },
      expect.anything(),
    );
    expect(current.selection).toEqual({ modelId: 'A', revision: 2 });
  });

  // 【補足】ターン実行中（agent_running、canSend: false）でもモデル切替は受け付けること
  // （次のターンから使うモデルの選択なので、実行中ターンを妨げない）を確認する。
  it('accepts a future model selection while a Turn is running', async () => {
    await render({
      ...summary,
      phase: 'agent_running',
      capabilities: { ...summary.capabilities, canSend: false },
    });
    await act(async () => {
      await current.submit('B');
    });
    expect(provider.modelChange!.submit).toHaveBeenCalledOnce();
    expect(current.selection).toEqual(result.modelSelection);
    expect(current.blocked).toBe(false);
  });

  // 【補足】summary の再取得が失敗し、一覧の revision が 3 → 2 と遅れて（後退して）届いた場合でも、
  // 最も大きい revision（A/3）を保持し、次の送信の expectedRevision に 3 を使うことを確認する。
  it('retains the highest catalog revision when summary refresh fails and later catalogs lag', async () => {
    refresh.mockRejectedValue(new TypeError('read failed'));
    await render();
    await act(async () => {
      await current.submit('B');
    });
    vi.mocked(provider.modelChange!.queryOptions).mockResolvedValue({
      ...options,
      modelSelection: { modelId: 'A', revision: 3 },
    });
    await act(async () => current.reloadOptions());
    expect(current.selection).toEqual({ modelId: 'A', revision: 3 });
    vi.mocked(provider.modelChange!.queryOptions).mockResolvedValue({
      ...options,
      modelSelection: { modelId: 'B', revision: 2 },
    });
    await act(async () => current.reloadOptions());
    expect(current.selection).toEqual({ modelId: 'A', revision: 3 });
    vi.mocked(provider.modelChange!.submit).mockResolvedValue({
      sessionId: 's1',
      modelSelection: { modelId: 'B', revision: 4 },
      replayed: false,
    });
    await act(async () => {
      await current.submit('B');
    });
    expect(provider.modelChange!.submit).toHaveBeenLastCalledWith(
      's1',
      { modelId: 'B', expectedRevision: 3 },
      expect.anything(),
    );
    expect(current.selection).toEqual({ modelId: 'B', revision: 4 });
  });

  // 【補足】旧実装が sessionStorage に残した「送信中」状態（retired-request）があっても無視し、
  // ブロックしないこと、ストレージの読み書きが例外になる環境でも切替でき、古い冪等キーを
  // 再利用しないことを確認する。
  it('ignores retired pending state and still switches when browser storage is unavailable', async () => {
    sessionStorage.setItem(
      key,
      JSON.stringify({
        sessionId: 's1',
        modelId: 'A',
        expectedRevision: 0,
        idempotencyKey: 'retired-request',
      }),
    );
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('unavailable');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('unavailable');
    });
    await render();
    expect(current.blocked).toBe(false);
    await act(async () => {
      await current.submit('B');
    });
    expect(provider.modelChange!.submit).toHaveBeenCalledOnce();
    expect(
      vi.mocked(provider.modelChange!.submit).mock.calls[0][2].idempotencyKey,
    ).not.toBe('retired-request');
    expect(current.selection).toEqual(result.modelSelection);
  });

  // 【補足】3 種類の失敗（応答喪失、409 model_selection_conflict = revision 競合、
  // 409 session_context_busy = セッション処理中）それぞれについて:
  // 1. ブロックを解除し、エラーコードを表示し、何も保存しないこと。
  // 2. 自動で再送しないこと（submit の呼び出しはユーザー操作の 2 回だけ）。
  // 3. ユーザーが再試行を始めた時点でエラー表示が消え、成功すれば選択が反映されること。
  // `$code` はテスト名に各ケースの code プロパティを埋め込む vitest の書式。
  it.each([
    { failure: new TypeError('lost response'), code: 'failed' },
    {
      failure: new JavaManagedAgentHttpError(
        409,
        'model_selection_conflict',
        'stale revision',
      ),
      code: 'model_selection_conflict',
    },
    {
      failure: new JavaManagedAgentHttpError(
        409,
        'session_context_busy',
        'session busy',
      ),
      code: 'session_context_busy',
    },
  ])(
    'releases a failed write without automatically replaying it ($code)',
    async ({ failure, code }) => {
      vi.mocked(provider.modelChange!.submit).mockRejectedValue(failure);
      await render();
      await act(async () => {
        await current.submit('B');
      });
      expect(current.blocked).toBe(false);
      expect(current.isBlocked()).toBe(false);
      expect(current.errorCode).toBe(code);
      expect(sessionStorage.getItem(key)).toBeNull();
      const retry = deferred<ManagedModelChangeResult>();
      vi.mocked(provider.modelChange!.submit).mockReturnValue(retry.promise);
      let retryWrite!: ReturnType<typeof current.submit>;
      await act(async () => {
        retryWrite = current.submit('B');
      });
      // The banner goes away as the retry starts, not only when it succeeds.
      // （訳: エラーバナーは再試行が成功したときではなく、再試行を開始した時点で消える。）
      expect(current.errorCode).toBeUndefined();
      expect(current.blocked).toBe(true);
      await act(async () => {
        retry.resolve(result);
        await retryWrite;
      });
      expect(current.errorCode).toBeUndefined();
      expect(current.selection).toEqual(result.modelSelection);
      await render(changed);
      expect(provider.modelChange!.submit).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】応答喪失で失敗表示になっても、後の読み取りで失敗した書き込みより新しい revision
  // （1 > 0）が観測されたら、実際には書き込みが反映されていたと判断して失敗表示を取り下げることを確認する。
  it('retires a lost-response failure once a read reports a revision past the failed write', async () => {
    refresh.mockResolvedValue({
      ...summary,
      modelSelection: { modelId: 'B', revision: 1 },
    });
    vi.mocked(provider.modelChange!.submit).mockRejectedValue(
      new TypeError('lost response'),
    );
    await render();
    await act(async () => {
      await current.submit('B');
    });
    expect(current.errorCode).toBe('failed');
    await render({ ...summary, modelSelection: { modelId: 'B', revision: 1 } });
    expect(current.selection).toEqual({ modelId: 'B', revision: 1 });
    expect(current.errorCode).toBeUndefined();
  });

  // 【補足】s1 の一覧取得中に s2 へ切り替えた後、遅れて届いた s1 の一覧を表示に使わないこと、
  // s1 のときに取得した古い submit 関数を呼んでも送信されないことを確認する。
  it('ignores stale options from another Session and never changes its selection', async () => {
    const first = deferred<ManagedSessionModels>();
    vi.mocked(provider.modelChange!.queryOptions).mockImplementation((id) =>
      id === 's1'
        ? first.promise
        : Promise.resolve({
            ...options,
            models: [{ modelId: 'new', label: 'New' }],
          }),
    );
    await render();
    expect(current.optionsLoading).toBe(true);
    const staleSubmit = current.submit;
    await render({ ...summary, sessionId: 's2' });
    await act(async () => {
      first.resolve(options);
    });
    expect(current.options?.models).toEqual([{ modelId: 'new', label: 'New' }]);
    await act(async () => {
      await staleSubmit('new');
    });
    expect(provider.modelChange!.submit).not.toHaveBeenCalled();
  });

  // 【補足】s1 → s2 → s1 と切り替えて戻った直後は、以前の s1 の一覧が残っていても送信を拒否し、
  // 今回取得し直した一覧が届いてから初めて送信できることを確認する。
  it('refuses a write until the current Session catalog arrives after switching away and back', async () => {
    let firstCalls = 0;
    const otherSession = deferred<ManagedSessionModels>();
    const returning = deferred<ManagedSessionModels>();
    vi.mocked(provider.modelChange!.queryOptions).mockImplementation((id) => {
      if (id !== 's1') return otherSession.promise;
      firstCalls += 1;
      return firstCalls === 1 ? Promise.resolve(options) : returning.promise;
    });
    await render();
    await render({ ...summary, sessionId: 's2' });
    await render();
    // The catalog from the earlier mount of s1 must not authorize a write now:
    // its selection revision belongs to that window, not to this one.
    //
    // 日本語
    // 以前 s1 を表示していたときの一覧で、今の書き込みを許可してはならない。
    // その選択の revision は当時の表示期間のものであり、今回のものではない。
    await act(async () => {
      await current.submit('B');
    });
    expect(provider.modelChange!.submit).not.toHaveBeenCalled();
    await act(async () => {
      returning.resolve(options);
    });
    await act(async () => {
      await current.submit('B');
    });
    expect(provider.modelChange!.submit).toHaveBeenCalledOnce();
  });

  // 【補足】成功応答のセッション ID が要求と異なる場合は、要求したモデルが選ばれたと主張せず
  // 失敗（failed）として扱い、選択を B にしないことを確認する。
  it('rejects a mismatched receipt instead of claiming the requested model was selected', async () => {
    refresh.mockResolvedValue(summary);
    vi.mocked(provider.modelChange!.submit).mockResolvedValue({
      ...result,
      sessionId: 'another-session',
    });
    await render();
    await act(async () => {
      await current.submit('B');
    });
    expect(current.errorCode).toBe('failed');
    expect(current.selection?.modelId).not.toBe('B');
    expect(current.blocked).toBe(false);
  });

  // 【補足】送信中にセッションを s2 に切り替えると要求が中断され、その後に s1 の成功応答が
  // 届いても s2 の選択に反映せず、ブロックも残らないことを確認する。
  it('ignores an old Session receipt after the user changes Session', async () => {
    const receipt = deferred<ManagedModelChangeResult>();
    vi.mocked(provider.modelChange!.submit).mockReturnValue(receipt.promise);
    await render();
    let write!: ReturnType<typeof current.submit>;
    await act(async () => {
      write = current.submit('B');
    });
    await render({ ...summary, sessionId: 's2' });
    expect(
      vi.mocked(provider.modelChange!.submit).mock.calls[0][2].signal.aborted,
    ).toBe(true);
    await act(async () => {
      receipt.resolve(result);
      await write;
    });
    expect(current.selection?.modelId).not.toBe('B');
    expect(current.blocked).toBe(false);
  });

  // 【補足】次のいずれの条件でも一覧取得・送信を行わないことを確認する:
  // - summary の権限 modelChange が無い / interactive が false（一覧も取得しない）
  // - 一覧に無いモデル ID（arbitrary-route）を指定した
  // - 一覧が supported: false を返した
  // - セッション切替前に取得した古い submit 関数を呼んだ
  it('does not fetch or submit without capability, visibility or a supported catalog choice', async () => {
    await render({
      ...summary,
      capabilities: { ...summary.capabilities, modelChange: undefined },
    });
    expect(provider.modelChange!.queryOptions).not.toHaveBeenCalled();
    await act(async () => {
      await current.submit('B');
    });
    await render(summary, false);
    expect(provider.modelChange!.queryOptions).not.toHaveBeenCalled();
    await act(async () => {
      await current.submit('B');
    });
    await render();
    const staleSubmit = current.submit;
    await act(async () => {
      await current.submit('arbitrary-route');
    });
    vi.mocked(provider.modelChange!.queryOptions).mockResolvedValue({
      ...options,
      supported: false,
    });
    await act(async () => current.reloadOptions());
    await act(async () => {
      await current.submit('B');
    });
    await render({ ...summary, sessionId: 's2' });
    await act(async () => {
      await staleSubmit('B');
    });
    expect(provider.modelChange!.submit).not.toHaveBeenCalled();
  });
});
