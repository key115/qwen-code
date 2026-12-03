// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedAgentPendingAction,
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
} from './managed-agent-provider';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { useManagedActions } from './use-managed-actions';
import { webcrypto } from 'node:crypto';
import { pendingQuestion } from './managed-question.test-fixtures';

// 【補足】このファイルの役割: use-managed-actions.ts の useManagedActions フックのテスト。
// このフックは Managed セッションの「保留中アクション」（ツール実行の承認要求やエージェントからの質問）を
// provider.actions.listPending で読み込み、ユーザーの回答を provider.actions.respond で送信する。
// ManagedSessionsPage.tsx の承認カードや use-managed-chat-controller.ts から使われる。
// 主な検証観点:
// - 読み込みのリトライ（2 秒 → 5 秒 → 10 秒の段階的待ち時間、上限後は手動 retry のみ）と、子セッション集約時のポーリング
// - 複数アクションの並び順・選択の維持、質問の下書き（draft）の分離
// - 回答の二重送信防止・冪等キー（idempotencyKey）・送信中にセッションが切り替わった場合の古い結果の破棄
// - 403（権限なし）の記憶（latch）と、終了済みエラーコード（期限切れ・取り消し・回答済み）の扱い
// provider は必要なメソッドだけを持つオブジェクトを `as unknown as ManagedAgentProvider` で型変換したモック。
// 【補足】テストで共通に使う承認要求（write_file ツールの許可/拒否）。期限は 10 分後。
const pending: ManagedAgentPendingAction = {
  actionId: 'tool_approval_1',
  sessionId: 'session-1',
  turnId: 'turn-1',
  functionCallId: 'call-1',
  toolName: 'write_file',
  inputRevision: 1,
  policyRevision: 'hosted-tool-approval/1',
  expiresAt: Date.now() + 600_000,
  options: [
    { id: 'allow', label: 'Allow' },
    { id: 'deny', label: 'Deny' },
  ],
};

// 【補足】承認の状態変化を知らせる action_updated イベントを作る。フックはこれを見て再読み込みする。
function update(id: number): ManagedAgentSessionEvent {
  return {
    id,
    at: id,
    type: 'action_updated',
    sessionId: 'session-1',
    turnId: '',
    data: { actionId: 'tool_approval_1', state: 'requested' },
  };
}

// 【補足】ストリームの欠落（stream_gap）イベントを作る。欠落中に承認が変化した可能性があるので再読み込みの契機になる。
function gap(id: number): ManagedAgentSessionEvent {
  return { id, at: id, type: 'stream_gap', sessionId: 'session-1', turnId: '' };
}

describe('useManagedActions', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // 【補足】フックをテスト用コンポーネント Probe 内で実行し、最新の戻り値を latest で参照できるようにする
  // ヘルパー（@testing-library の renderHook に相当する手書き版）。rerender で props の一部を差し替えて
  // セッション切り替えや enabled の変化を再現する。get latest() はゲッターなので常に最新値を返す。
  function mount(
    provider: ManagedAgentProvider,
    initial: {
      enabled: boolean | undefined;
      events: ManagedAgentSessionEvent[];
      sessionId?: string;
      includeChildren?: boolean;
      clientId?: string;
      provider?: ManagedAgentProvider;
    },
  ) {
    let latest: ReturnType<typeof useManagedActions> | undefined;
    let props = initial;
    function Probe(current: typeof initial) {
      latest = useManagedActions(
        current.provider ?? provider,
        current.sessionId ?? 'session-1',
        current.clientId ?? 'client-1',
        current.enabled,
        current.events,
        current.includeChildren,
      );
      return null;
    }
    root = createRoot(document.createElement('div'));
    act(() => root!.render(<Probe {...props} />));
    return {
      get latest() {
        return latest;
      },
      rerender(next: Partial<typeof initial>) {
        props = { ...props, ...next };
        act(() => root!.render(<Probe {...props} />));
      },
    };
  }

  // 【補足】includeChildren=true（子セッションの承認も集約）で読み込みが 4 回失敗しても、
  // 2 秒・5 秒・10 秒・10 秒と間隔を空けて再試行を続け、5 回目で子セッションの承認を取得できること、
  // および回答はその子セッションの承認オブジェクトに対して送られることを検証する。
  it('polls aggregate approvals serially, keeps retrying, and answers the child owner', async () => {
    vi.useFakeTimers();
    const child = { ...pending, sessionId: 'child-1' };
    const listPending = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue([child]);
    const respond = vi.fn().mockResolvedValue(undefined);
    const provider = {
      actions: { listPending, respond },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, {
      enabled: true,
      events: [],
      includeChildren: true,
    });
    for (const delay of [0, 2_000, 5_000, 10_000, 10_000]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay);
      });
    }
    expect(hook.latest?.action).toEqual(child);
    expect(listPending).toHaveBeenLastCalledWith(
      'session-1',
      expect.objectContaining({ includeChildren: true }),
    );
    await act(async () => {
      await hook.latest!.respond(child, 'allow');
    });
    expect(respond).toHaveBeenCalledWith(child, 'allow', expect.anything());
    expect(hook.latest?.answerError).toBeUndefined();
  });

  // 【補足】複数の承認は作成時刻（createdAt）の古い順に並び、既定では最古が選択されること、
  // より古いものが新たに届いてもユーザーが選んだもの（second）の選択は維持されること、
  // 選択中のものが消えたら次の最古（earlier）に移ることを検証する。
  it('selects the oldest request, preserves selection across new arrivals, and advances when it ends', async () => {
    const first = { ...pending, sessionId: 'child-a', createdAt: 10 };
    const second = { ...pending, sessionId: 'child-b', createdAt: 20 };
    const earlier = { ...pending, sessionId: 'child-c', createdAt: 5 };
    let listed = [second, first];
    const listPending = vi.fn(async () => listed);
    const hook = mount(
      {
        actions: { listPending, respond: vi.fn() },
      } as unknown as ManagedAgentProvider,
      { enabled: true, events: [], includeChildren: true },
    );
    await act(async () => Promise.resolve());
    expect(hook.latest?.actions).toEqual([first, second]);
    expect(hook.latest?.action).toEqual(first);
    act(() => hook.latest!.select(second));
    listed = [earlier, first, second];
    await act(async () => hook.latest!.retry());
    expect(hook.latest?.actions).toEqual([earlier, first, second]);
    expect(hook.latest?.action).toEqual(second);
    listed = [first, earlier];
    await act(async () => hook.latest!.retry());
    expect(hook.latest?.action).toEqual(earlier);
  });

  // 【補足】createdAt が無い・同じ場合は、有効期限（expiresAt）から推測せず、
  // セッション ID → アクション ID の順で安定した並び順を決めることを検証する。
  it('uses Session and Action identity for ties or missing creation times, without inferring from expiry', async () => {
    const first = {
      ...pending,
      sessionId: 'a',
      actionId: 'a',
      expiresAt: pending.expiresAt + 10_000,
    };
    const second = { ...pending, sessionId: 'a', actionId: 'b' };
    const third = { ...pending, sessionId: 'b', actionId: 'a' };
    const hook = mount(
      {
        actions: {
          listPending: vi.fn().mockResolvedValue([third, second, first]),
          respond: vi.fn(),
        },
      } as unknown as ManagedAgentProvider,
      { enabled: true, events: [] },
    );
    await act(async () => Promise.resolve());
    expect(hook.latest?.actions).toEqual([first, second, third]);
    expect(hook.latest?.action).toEqual(first);
  });

  // 【補足】アクション ID が同じでもセッション・inputRevision・policyRevision のいずれかが一覧と
  // 一致しなければ送信しないこと、同じ回答の二重送信は 1 回にまとめられることを検証する。
  // 古い版の承認に対して回答を送ってしまう事故（別内容への許可）を防ぐため。
  it('requires the exact target Session and revisions when Action IDs overlap', async () => {
    const child = {
      ...pending,
      sessionId: 'child',
      inputRevision: 2,
      policyRevision: 'child-policy',
    };
    const respond = vi.fn().mockResolvedValue(undefined);
    const hook = mount(
      {
        actions: {
          listPending: vi.fn().mockResolvedValue([pending, child]),
          respond,
        },
      } as unknown as ManagedAgentProvider,
      { enabled: true, events: [], includeChildren: true },
    );
    await act(async () => Promise.resolve());
    await act(async () => {
      await hook.latest!.respond({ ...child, inputRevision: 1 }, 'allow');
      await hook.latest!.respond(
        { ...child, policyRevision: pending.policyRevision },
        'allow',
      );
      await hook.latest!.respond({ ...child, sessionId: 'missing' }, 'allow');
    });
    expect(respond).not.toHaveBeenCalled();
    const captured = hook.latest!;
    await act(async () => captured.respond(child, 'deny'));
    await act(async () => captured.respond(child, 'deny'));
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      child,
      'deny',
      expect.anything(),
    );
    expect(hook.latest?.action).toEqual(pending);
  });

  // 【補足】子セッション A への回答が 403（action_forbidden）で拒否されても、その「権限なし」状態と
  // エラー表示は A を選択中のときだけ出て、別の子セッション B は通常どおり回答できることを検証する。
  it('keeps a child refusal scoped to that Session while another child remains answerable', async () => {
    const first = { ...pending, sessionId: 'child-a', createdAt: 1 };
    const second = { ...pending, sessionId: 'child-b', createdAt: 2 };
    const refusal = new JavaManagedAgentHttpError(
      403,
      'action_forbidden',
      'Forbidden',
    );
    const respond = vi
      .fn()
      .mockRejectedValueOnce(refusal)
      .mockResolvedValue(undefined);
    const hook = mount(
      {
        actions: {
          listPending: vi.fn().mockResolvedValue([first, second]),
          respond,
        },
      } as unknown as ManagedAgentProvider,
      { enabled: true, events: [], includeChildren: true },
    );
    await act(async () => Promise.resolve());
    await act(async () => {
      await expect(hook.latest!.respond(first, 'allow')).rejects.toBe(refusal);
    });
    act(() => hook.latest!.select(first));
    expect(hook.latest?.respondForbidden).toBe(true);
    expect(hook.latest?.answerError).toBe(refusal);
    act(() => hook.latest!.select(second));
    expect(hook.latest?.respondForbidden).toBe(false);
    expect(hook.latest?.answerError).toBeUndefined();
    await act(async () => hook.latest!.respond(second, 'allow'));
    expect(respond).toHaveBeenLastCalledWith(
      second,
      'allow',
      expect.anything(),
    );
    expect(hook.latest?.action).toEqual(first);
    expect(hook.latest?.respondForbidden).toBe(true);
  });

  // 【補足】質問への回答の下書きはアクションごとに別々に保持され、選択を切り替えても失われないこと、
  // ただし inputRevision が変わった（質問が改訂された）場合や、一覧から一度消えて戻った場合は
  // 下書きを破棄することを検証する（古い質問への回答を誤送信しないため）。
  it('keeps separate drafts while switching and drops them when revisions or pending membership change', async () => {
    const first = { ...pendingQuestion(), sessionId: 'child-a', createdAt: 1 };
    const second = { ...first, sessionId: 'child-b', createdAt: 2 };
    let listed = [first, second];
    const hook = mount(
      {
        actions: { listPending: vi.fn(async () => listed), respond: vi.fn() },
      } as unknown as ManagedAgentProvider,
      { enabled: true, events: [], includeChildren: true },
    );
    await act(async () => Promise.resolve());
    const firstDraft = { q1: { optionIds: [], text: 'A answer' } };
    const secondDraft = { q1: { optionIds: ['q1o2'], text: '' } };
    act(() => hook.latest!.setQuestionDraft(first, firstDraft));
    act(() => hook.latest!.select(second));
    expect(hook.latest?.questionDraft).toEqual({});
    act(() => hook.latest!.setQuestionDraft(second, secondDraft));
    act(() => hook.latest!.select(first));
    expect(hook.latest?.questionDraft).toEqual(firstDraft);
    listed = [{ ...first, inputRevision: 2 }, second];
    await act(async () => hook.latest!.retry());
    expect(hook.latest?.action?.inputRevision).toBe(2);
    expect(hook.latest?.questionDraft).toEqual({});
    act(() => hook.latest!.setQuestionDraft(first, firstDraft));
    expect(hook.latest?.questionDraft).toEqual({});
    act(() => hook.latest!.select(second));
    expect(hook.latest?.questionDraft).toEqual(secondDraft);
    listed = [listed[0]];
    await act(async () => hook.latest!.retry());
    listed = [...listed, second];
    await act(async () => hook.latest!.retry());
    act(() => hook.latest!.select(second));
    expect(hook.latest?.questionDraft).toEqual({});
  });

  // 【補足】ポーリング（3 秒間隔）で選択中の質問の版だけが更新された場合、選択は同じ子セッションのまま
  // 新しい版に切り替わり、その下書きだけが破棄され、他の子の下書きは残ることを検証する。
  // expect.soft は失敗しても即座にテストを止めず、後続の検証も実行する vitest の書き方。
  it('keeps the selected child when polling replaces only its question revision', async () => {
    vi.useFakeTimers();
    const first = { ...pendingQuestion(), sessionId: 'child-a', createdAt: 1 };
    const second = { ...first, sessionId: 'child-b', createdAt: 2 };
    let listed = [first, second];
    const hook = mount(
      {
        actions: { listPending: vi.fn(async () => listed), respond: vi.fn() },
      } as unknown as ManagedAgentProvider,
      { enabled: true, events: [], includeChildren: true },
    );
    await act(async () => Promise.resolve());
    const firstDraft = { q1: { optionIds: [], text: 'Keep A draft' } };
    act(() => hook.latest!.setQuestionDraft(first, firstDraft));
    act(() => hook.latest!.select(second));
    act(() =>
      hook.latest!.setQuestionDraft(second, {
        q1: { optionIds: ['q1o2'], text: 'Discard old B draft' },
      }),
    );
    const revised = { ...second, inputRevision: 2 };
    listed = [first, revised];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect.soft(hook.latest?.action).toEqual(revised);
    expect.soft(hook.latest?.questionDraft).toEqual({});
    act(() => hook.latest!.select(first));
    expect(hook.latest?.questionDraft).toEqual(firstDraft);
  });

  // 【補足】子 A の回答が送信中（Promise 未解決）でも、B に切り替えると submitting やエラーは B の状態で表示され、
  // B に回答できること、後で A の送信が失敗したらそのエラーは A に紐づき、A の下書きも残ることを検証する。
  // crypto を Node の webcrypto に差し替えているのは、質問回答の冪等キー計算（SHA-256）に必要なため。
  it('isolates drafts, in-flight answers, and errors between child questions', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const first = { ...pendingQuestion(), sessionId: 'child-a', createdAt: 1 };
    const second = { ...first, sessionId: 'child-b', createdAt: 2 };
    let rejectFirst!: (failure: Error) => void;
    const respond = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValue(undefined);
    const hook = mount(
      {
        actions: {
          listPending: vi.fn().mockResolvedValue([first, second]),
          respond,
        },
      } as unknown as ManagedAgentProvider,
      { enabled: true, events: [], includeChildren: true },
    );
    await act(async () => Promise.resolve());
    const response = {
      kind: 'question' as const,
      answers: [
        { questionId: 'q1', text: 'A' },
        { questionId: 'q2', text: 'B' },
      ],
    };
    let answer!: Promise<unknown>;
    act(() =>
      hook.latest!.setQuestionDraft(first, {
        q1: { optionIds: [], text: 'Keep A' },
      }),
    );
    await act(async () => {
      answer = hook
        .latest!.respond(first, response)
        .catch((failure: unknown) => failure);
    });
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(hook.latest?.submitting).toBe(true);
    act(() => hook.latest!.select(second));
    expect(hook.latest?.submitting).toBe(false);
    expect(hook.latest?.answerError).toBeUndefined();
    await act(async () => hook.latest!.respond(second, response));
    expect(respond).toHaveBeenLastCalledWith(
      second,
      response,
      expect.anything(),
    );
    expect(hook.latest?.action).toEqual(first);
    expect(hook.latest?.submitting).toBe(true);
    await act(async () => {
      rejectFirst(new Error('A offline'));
      await answer;
    });
    expect(hook.latest?.submitting).toBe(false);
    expect(hook.latest?.answerError).toEqual(new Error('A offline'));
    expect(hook.latest?.questionDraft.q1.text).toBe('Keep A');
  });

  // 【補足】ページの owner（sessionId / clientId / provider）が変わった後に、古い描画で取得した関数
  // （stale）から下書き設定や回答を呼んでも無視され、古い送信の失敗結果も新しい状態に混入しないこと
  // （fence = 古い処理を柵で隔離する）を検証する。
  it.each(['sessionId', 'clientId', 'provider'] as const)(
    'fences old callbacks and responses when the page %s changes',
    async (changed) => {
      vi.stubGlobal('crypto', webcrypto);
      const question = pendingQuestion();
      let rejectOld!: (failure: Error) => void;
      const respond = vi.fn().mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectOld = reject;
          }),
      );
      const hook = mount(
        {
          actions: {
            listPending: vi.fn().mockResolvedValue([question]),
            respond,
          },
        } as unknown as ManagedAgentProvider,
        { enabled: true, events: [] },
      );
      await act(async () => Promise.resolve());
      const stale = hook.latest!;
      const response = {
        kind: 'question' as const,
        answers: [
          { questionId: 'q1', text: 'A' },
          { questionId: 'q2', text: 'B' },
        ],
      };
      act(() =>
        stale.setQuestionDraft(question, {
          q1: { optionIds: [], text: 'old' },
        }),
      );
      let answer!: Promise<unknown>;
      await act(async () => {
        answer = stale
          .respond(question, response)
          .catch((failure: unknown) => failure);
      });
      await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
      await act(async () =>
        hook.rerender({
          [changed]:
            changed === 'provider'
              ? {
                  actions: {
                    listPending: vi.fn().mockResolvedValue([question]),
                    respond: vi.fn(),
                  },
                }
              : 'new-owner',
        }),
      );
      expect(hook.latest?.questionDraft).toEqual({});
      expect(hook.latest?.submitting).toBe(false);
      await act(async () => {
        stale.setQuestionDraft(question, {
          q1: { optionIds: [], text: 'stale' },
        });
        await stale.respond(question, response);
        rejectOld(new Error('old failure'));
        await answer;
      });
      expect(respond).toHaveBeenCalledTimes(1);
      expect(hook.latest?.questionDraft).toEqual({});
      expect(hook.latest?.answerError).toBeUndefined();
      expect(hook.latest?.submitting).toBe(false);
    },
  );

  // 【補足】質問への回答中もカードは表示されたままであること、同じ回答の同時送信は 1 回になること、
  // 冪等キーは回答内容を正規化（質問・選択肢の順序を揃える）してハッシュした `question:<SHA-256 16 進>` で、
  // 並び順を変えた再送やページ再読み込み後の再送でも同じキーになることを検証する。
  // これによりサーバー側で重複回答を 1 件として扱える。
  it('keeps a question visible while answering and reuses the canonical response key on retry and reload', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const question = pendingQuestion();
    const listPending = vi.fn().mockResolvedValue([question]);
    let reject!: (error: Error) => void;
    const respond = vi
      .fn()
      .mockImplementationOnce(
        () => new Promise<void>((_resolve, fail) => (reject = fail)),
      )
      .mockRejectedValue(new Error('unconfirmed'));
    const provider = {
      actions: { listPending, respond },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(question));
    const response = {
      kind: 'question' as const,
      answers: [
        {
          questionId: 'q2',
          optionIds: ['q2o2', 'q2o1'],
          text: 'custom, value',
        },
        { questionId: 'q1', optionIds: ['q1o2'] },
      ],
    };
    let first!: Promise<void>;
    await act(async () => {
      first = hook.latest!.respond(question, response);
      await hook.latest!.respond(question, response);
    });
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(hook.latest?.action).toEqual(question);
    const key = respond.mock.calls[0][2].idempotencyKey;
    expect(key).toMatch(/^question:[0-9a-f]{64}$/);
    await act(async () => {
      reject(new Error('unconfirmed'));
      await expect(first).rejects.toThrow('unconfirmed');
    });
    await act(async () => {
      await expect(
        hook.latest!.respond(question, {
          ...response,
          answers: [...response.answers].reverse().map((answer) => ({
            ...answer,
            optionIds: [...answer.optionIds].reverse(),
          })),
        }),
      ).rejects.toThrow('unconfirmed');
    });
    expect(respond.mock.calls[1][2].idempotencyKey).toBe(key);
    act(() => root!.unmount());
    root = undefined;
    const reloaded = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(reloaded.latest?.action).toEqual(question));
    respond.mockResolvedValueOnce(undefined);
    await act(async () => reloaded.latest!.respond(question, response));
    expect(respond.mock.calls[2][2].idempotencyKey).toBe(key);
    expect(reloaded.latest?.action).toBeUndefined();
  });

  // 【補足】別のクライアントが先に回答済み（action_already_resolved）の場合はエラーを出さずに
  // 一覧を読み直して質問を消し、stream_gap イベントでも再読み込みすることを検証する。
  it('reconciles a question answered by another client and refreshes after a stream gap', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const question = pendingQuestion();
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([question])
      .mockResolvedValueOnce([])
      .mockResolvedValue([question]);
    const respond = vi
      .fn()
      .mockRejectedValue({ code: 'action_already_resolved' });
    const hook = mount(
      { actions: { listPending, respond } } as unknown as ManagedAgentProvider,
      { enabled: true, events: [] },
    );
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(question));
    await act(async () =>
      hook.latest!.respond(question, {
        kind: 'question',
        answers: [
          { questionId: 'q1', text: 'custom' },
          { questionId: 'q2', optionIds: ['q2o1'] },
        ],
      }),
    );
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(2));
    expect(hook.latest?.action).toBeUndefined();
    hook.rerender({ events: [gap(9)] });
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(3));
    expect(hook.latest?.answerError).toBeUndefined();
  });

  // 【補足】clientId を変えた後に、変更前に発行した読み込みの応答が遅れて届いても採用しないことを検証する。
  // provider が AbortSignal を無視する実装でも、フック側で owner を比較して古い応答を捨てる。
  it('drops an aggregate response after changing credentials even if the provider ignores abort', async () => {
    let resolve!: (actions: ManagedAgentPendingAction[]) => void;
    const listPending = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentPendingAction[]>((done) => {
            resolve = done;
          }),
      )
      .mockResolvedValue([]);
    const provider = {
      actions: { listPending, respond: vi.fn() },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, {
      enabled: true,
      events: [],
      includeChildren: true,
    });
    hook.rerender({ clientId: 'client-2' });
    await act(async () => {
      resolve([pending]);
    });
    expect(hook.latest?.action).toBeUndefined();
  });

  // 【補足】enabled=false（セッションが承認機能を持たない）なら一覧を読みに行かないこと。
  it('reads nothing when the Session cannot serve Actions', () => {
    const listPending = vi.fn();
    const provider = {
      actions: { listPending, respond: vi.fn() },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: false, events: [] });
    expect(listPending).not.toHaveBeenCalled();
    expect(hook.latest?.action).toBeUndefined();
  });

  // 【補足】action_updated イベントを受け取ると一覧を読み直し、新しい承認が表示されることを検証する。
  it('re-reads pending approvals when the stream reports a change', async () => {
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([pending]);
    const provider = {
      actions: { listPending, respond: vi.fn() },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(1));
    expect(hook.latest?.action).toBeUndefined();

    hook.rerender({ events: [update(7)] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));
    expect(listPending).toHaveBeenCalledTimes(2);
  });

  // 【補足】回答に失敗したら承認カードを再表示してエラーを出し（読み込みエラーとは区別）、
  // 成功した回答は「アクション ID:選択肢」の冪等キーで送られ、一覧から消えることを検証する。
  it('hides an answered approval and brings it back if the answer fails', async () => {
    const respond = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(undefined);
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([pending])
      .mockResolvedValueOnce([pending])
      .mockResolvedValue([]);
    const provider = {
      actions: { listPending, respond },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));

    await act(async () => {
      await expect(hook.latest!.respond(pending, 'deny')).rejects.toThrow(
        'offline',
      );
    });
    expect(hook.latest?.action).toEqual(pending);
    expect(hook.latest?.answerError).toEqual(new Error('offline'));
    expect(hook.latest?.loadError).toBeUndefined();

    await act(() => hook.latest!.respond(pending, 'allow'));
    expect(respond).toHaveBeenLastCalledWith(pending, 'allow', {
      clientId: 'client-1',
      idempotencyKey: 'tool_approval_1:allow',
    });
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(2));
    expect(hook.latest?.action).toBeUndefined();
    hook.rerender({ events: [update(8)] });
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(3));
    expect(hook.latest?.action).toBeUndefined();
  });

  // 【補足】最初の読み込みが失敗しても 2 秒後に再試行し、承認が表示され読み込みエラーが消えることを検証する。
  it('retries a failed read so a transient failure does not hide an approval', async () => {
    vi.useFakeTimers();
    const listPending = vi
      .fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce([pending]);
    const provider = {
      actions: { listPending, respond: vi.fn() },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(hook.latest?.loadError).toEqual(new Error('unavailable'));
    expect(hook.latest?.answerError).toBeUndefined();
    expect(hook.latest?.action).toBeUndefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(listPending).toHaveBeenCalledTimes(2);
    expect(hook.latest?.action).toEqual(pending);
    expect(hook.latest?.loadError).toBeUndefined();
  });

  it.each([
    // 【補足】古い回答の送信中にセッション切り替え／アクション差し替えが起き、現在のアクションへの回答が
    // 'current-offline' で失敗した後で、古い回答が失敗・成功・終了のいずれで決着しても、
    // 現在の警告（answerError）と表示中のアクションが上書きされないことを 6 通りの組み合わせで検証する。
    ['Session switch', 'fails'],
    ['Session switch', 'succeeds'],
    ['Session switch', 'ends'],
    ['Action replacement', 'fails'],
    ['Action replacement', 'succeeds'],
    ['Action replacement', 'ends'],
  ])(
    'keeps the current warning after %s when an old answer %s',
    async (change, outcome) => {
      let resolveAnswer!: () => void;
      let rejectAnswer!: (failure: Error) => void;
      const respond = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve, reject) => {
              resolveAnswer = resolve;
              rejectAnswer = reject;
            }),
        )
        .mockRejectedValueOnce(new Error('current-offline'));
      const next = {
        ...pending,
        actionId: 'tool_approval_2',
        sessionId: change === 'Session switch' ? 'session-2' : 'session-1',
      };
      const listPending = vi
        .fn()
        .mockResolvedValueOnce([pending])
        .mockResolvedValue([next]);
      const provider = {
        actions: { listPending, respond },
      } as unknown as ManagedAgentProvider;
      const hook = mount(provider, { enabled: true, events: [] });
      await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));

      let oldAnswer!: Promise<unknown>;
      await act(async () => {
        oldAnswer = hook
          .latest!.respond(pending, 'allow')
          .catch((failure: unknown) => failure);
      });
      hook.rerender(
        change === 'Session switch'
          ? { sessionId: next.sessionId }
          : { events: [update(7)] },
      );
      await vi.waitFor(() => expect(hook.latest?.action).toEqual(next));
      await act(async () => {
        await expect(hook.latest!.respond(next, 'allow')).rejects.toThrow(
          'current-offline',
        );
      });
      expect(hook.latest?.answerError).toEqual(new Error('current-offline'));

      await act(async () => {
        if (outcome === 'fails') rejectAnswer(new Error('old-offline'));
        else if (outcome === 'ends') {
          rejectAnswer(
            new JavaManagedAgentHttpError(409, 'action_expired', 'Expired'),
          );
        } else resolveAnswer();
        await oldAnswer;
      });
      expect(hook.latest?.action).toEqual(next);
      expect(hook.latest?.answerError).toEqual(new Error('current-offline'));
    },
  );

  // 【補足】リトライは 3 回（2 秒・5 秒・10 秒）で打ち切り、その後はユーザーの retry() でのみ再読み込みすることを検証する。
  it('stops retrying after a bound and reads again on demand', async () => {
    vi.useFakeTimers();
    const listPending = vi
      .fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce([pending]);
    const provider = {
      actions: { listPending, respond: vi.fn() },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    for (const delay of [0, 2_000, 5_000, 10_000, 60_000]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    // The first read and three retries; no fifth read without a request.
    // 最初の読み込みと 3 回のリトライ。明示的な要求が無い限り 5 回目の読み込みは行わない。
    expect(listPending).toHaveBeenCalledTimes(4);
    expect(hook.latest?.loadError).toEqual(new Error('unavailable'));

    await act(async () => {
      hook.latest!.retry();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listPending).toHaveBeenCalledTimes(5);
    expect(hook.latest?.action).toEqual(pending);
    expect(hook.latest?.loadError).toBeUndefined();
  });

  // 【補足】回答失敗の警告は、そのアクションが一覧に残っている間は表示し続け、
  // 一覧から消えたら（ハーネス側で終了）警告も消すことを検証する。
  it('drops the unconfirmed-answer warning once that Action leaves the list', async () => {
    const respond = vi.fn().mockRejectedValueOnce(new Error('offline'));
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([pending])
      .mockResolvedValueOnce([pending])
      .mockResolvedValueOnce([]);
    const provider = {
      actions: { listPending, respond },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));

    await act(async () => {
      await expect(hook.latest!.respond(pending, 'allow')).rejects.toThrow(
        'offline',
      );
    });
    expect(hook.latest?.answerError).toEqual(new Error('offline'));

    // The Action is still pending, so the warning is still about something.
    // アクションはまだ保留中なので、警告にはまだ意味がある。
    hook.rerender({ events: [update(7)] });
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(2));
    expect(hook.latest?.answerError).toEqual(new Error('offline'));

    // The Harness ended it: there is no card left to retry.
    // ハーネスがアクションを終了させた: 再試行できるカードはもう無い。
    hook.rerender({ events: [update(8)] });
    await vi.waitFor(() => expect(hook.latest?.action).toBeUndefined());
    expect(listPending).toHaveBeenCalledTimes(3);
    expect(hook.latest?.answerError).toBeUndefined();
  });

  // 【補足】403（ロールに基づく拒否）はアクション単位ではなく「閲覧者とセッション」の性質として記憶され、
  // 後続のアクションにも適用されること、別セッションには波及しないこと、戻ってきても記憶が残ることを検証する。
  it('keeps the role-based refusal for the Session after that Action leaves the list', async () => {
    const next = { ...pending, actionId: 'tool_approval_2' };
    const respond = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(403, 'action_forbidden', 'Forbidden'),
      );
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([pending])
      .mockResolvedValue([next]);
    const provider = {
      actions: { listPending, respond },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));
    expect(hook.latest?.respondForbidden).toBe(false);

    await act(async () => {
      await expect(hook.latest!.respond(pending, 'allow')).rejects.toThrow(
        'Forbidden',
      );
    });
    expect(hook.latest?.respondForbidden).toBe(true);

    // The refused Action is gone and its per-Action warning with it, but the
    // refusal is a fact about the viewer and the Session, so it still covers
    // the Action that replaced it.
    // 拒否されたアクションは消え、そのアクション単位の警告も消えた。しかし拒否は閲覧者とセッションに関する
    // 事実なので、置き換わった新しいアクションにも引き続き適用される。
    hook.rerender({ events: [update(7)] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(next));
    expect(hook.latest?.answerError).toBeUndefined();
    expect(hook.latest?.respondForbidden).toBe(true);

    // A different Session may be the viewer's own: the refusal does not
    // follow the selection.
    // 別のセッションは閲覧者自身のものかもしれない: 拒否は選択の切り替えには付いていかない。
    hook.rerender({ sessionId: 'session-2' });
    expect(hook.latest?.respondForbidden).toBe(false);

    // Coming back does not re-admit the 403 either: the refusal is remembered
    // for the Session, not for one uninterrupted visit to it.
    // 戻ってきても 403 を再び許すことはない: 拒否は「1 回の連続した訪問」ではなくセッションに対して記憶される。
    hook.rerender({ sessionId: 'session-1' });
    expect(hook.latest?.respondForbidden).toBe(true);
  });

  // 【補足】回答の送信中に対象アクションが一覧から消え、その後に 403 が届いた場合でも、
  // 拒否状態（respondForbidden）を記憶すること、ただしアクション単位の警告は出さないことを検証する。
  it('latches a role-based refusal that lands after the Action left the list', async () => {
    let rejectAnswer!: (failure: Error) => void;
    const respond = vi.fn().mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectAnswer = reject;
        }),
    );
    const next = { ...pending, actionId: 'tool_approval_2' };
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([pending])
      .mockResolvedValue([next]);
    const provider = {
      actions: { listPending, respond },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));
    expect(hook.latest?.respondForbidden).toBe(false);

    let oldAnswer!: Promise<unknown>;
    await act(async () => {
      oldAnswer = hook
        .latest!.respond(pending, 'allow')
        .catch((failure: unknown) => failure);
    });

    // The refused Action leaves the pending list while its answer is in flight.
    // The service checks the creator before it checks that the Action still
    // exists, so the refusal arrives anyway and still has to latch: the next
    // approval of this Session is refused identically.
    // 拒否されたアクションは、回答の送信中に保留一覧から消える。サービスはアクションの存在確認より先に
    // 作成者のチェックを行うので、拒否はそれでも届き、記憶（latch）されなければならない:
    // このセッションの次の承認も同じように拒否されるため。
    hook.rerender({ events: [update(7)] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(next));
    await act(async () => {
      rejectAnswer(
        new JavaManagedAgentHttpError(403, 'action_forbidden', 'Forbidden'),
      );
      await oldAnswer;
    });
    expect(hook.latest?.respondForbidden).toBe(true);
    // The warning is still scoped to the Action that failed, and that Action is
    // gone, so the latch is what carries the reason from here on.
    // 警告は失敗したアクションに限定されており、そのアクションは既に無い。
    // したがって以降は記憶されたフラグ（latch）が拒否の理由を伝える役割を担う。
    expect(hook.latest?.answerError).toBeUndefined();
  });

  // 【補足】記憶した 403 はマウント中ずっと固定されるのではなく、ユーザーの retry() で解除され再確認されることを検証する。
  it('re-probes a role-based refusal on retry instead of latching for the mount', async () => {
    const respond = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(403, 'action_forbidden', 'Forbidden'),
      );
    const listPending = vi.fn().mockResolvedValue([pending]);
    const provider = {
      actions: { listPending, respond },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));

    await act(async () => {
      await hook.latest!.respond(pending, 'allow').catch(() => undefined);
    });
    expect(hook.latest?.respondForbidden).toBe(true);

    // The refusal came from the viewer's Workspace role row, which an operator
    // can raise while the page stays open — an explicit retry lets a lifted
    // grant answer where a permanent latch would keep refusing.
    // 拒否は閲覧者のワークスペースのロール設定から来ており、ページを開いたまま運用者が権限を引き上げることがある。
    // 明示的なリトライにより、解除された権限で回答できるようにする（永続的に記憶すると拒否し続けてしまう）。
    await act(async () => {
      hook.latest!.retry();
    });
    expect(hook.latest?.respondForbidden).toBe(false);
  });

  // 【補足】403 が届いた時点で別セッションを表示していても、拒否を記憶するのは回答を送った
  // セッション（session-1）であり、現在選択中のセッション（session-2）ではないことを検証する。
  it('latches the Session the answer was aimed at, not the one now selected', async () => {
    let rejectAnswer!: (failure: Error) => void;
    const respond = vi.fn().mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectAnswer = reject;
        }),
    );
    const listPending = vi.fn().mockResolvedValue([pending]);
    const provider = {
      actions: { listPending, respond },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));

    let refusedAnswer!: Promise<unknown>;
    await act(async () => {
      refusedAnswer = hook
        .latest!.respond(pending, 'allow')
        .catch((failure: unknown) => failure);
    });

    // The Session nav has no in-flight guard, so the viewer can already be
    // looking at their own Session when the 403 lands. Latching that one would
    // disable a card they may well be allowed to answer, while the Session that
    // actually refused keeps offering one guaranteed 403 per click.
    // セッションのナビゲーションには送信中のガードが無いので、403 が届いたときには閲覧者が既に自分の
    // セッションを見ていることがあり得る。それを記憶してしまうと、回答できるはずのカードが無効化され、
    // 実際に拒否したセッションの方はクリックのたびに確実に 403 となるカードを出し続けてしまう。
    hook.rerender({ sessionId: 'session-2' });
    await act(async () => {
      rejectAnswer(
        new JavaManagedAgentHttpError(403, 'action_forbidden', 'Forbidden'),
      );
      await refusedAnswer;
    });
    expect(hook.latest?.respondForbidden).toBe(false);

    hook.rerender({ sessionId: 'session-1' });
    expect(hook.latest?.respondForbidden).toBe(true);

    // An explicit retry re-probes the latched Session too — it is not
    // selected right now, yet its role row can have been raised meanwhile.
    // 明示的なリトライは、記憶済みのセッションも再確認する。そのセッションは今は選択されていないが、
    // その間にロール設定が引き上げられている可能性があるため。
    await act(async () => {
      hook.latest!.retry();
    });
    hook.rerender({ sessionId: 'session-2' });
    hook.rerender({ sessionId: 'session-1' });
    expect(hook.latest?.respondForbidden).toBe(false);
  });

  // 【補足】リトライ回数を使い切った後、enabled が false → true に戻ったら回数がリセットされ、
  // 再読み込みが失敗しても再びリトライされる（取り残されない）ことを検証する。
  it('restores the retry budget when the reader is withdrawn and back', async () => {
    vi.useFakeTimers();
    const listPending = vi
      .fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce([pending]);
    const provider = {
      actions: { listPending, respond: vi.fn() },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    for (const delay of [0, 2_000, 5_000, 10_000, 60_000]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    // The first read and three retries; the ladder is exhausted.
    // 最初の読み込みと 3 回のリトライ。段階的リトライ（ladder）は使い切った。
    expect(listPending).toHaveBeenCalledTimes(4);

    hook.rerender({ enabled: false });
    hook.rerender({ enabled: true });
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(listPending).toHaveBeenCalledTimes(5);
    // The restored read failed, and it is retried instead of being stranded.
    // 再開後の読み込みは失敗したが、取り残されずにリトライされる。
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(listPending).toHaveBeenCalledTimes(6);
    expect(hook.latest?.action).toEqual(pending);
    expect(hook.latest?.loadError).toBeUndefined();
  });

  // 【補足】セッション概要の再読み込み（enabled が undefined → true）でもリトライ回数がリセットされることを検証する。
  it('restores the retry budget after a reload of the Session summary', async () => {
    vi.useFakeTimers();
    const listPending = vi
      .fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce([pending]);
    const provider = {
      actions: { listPending, respond: vi.fn() },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    for (const delay of [0, 2_000, 5_000, 10_000, 60_000]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    expect(listPending).toHaveBeenCalledTimes(4);

    // Refresh reloads the summary: the capability is unknown, then known again.
    // リフレッシュで概要を読み直す: 機能の可否が一旦不明になり、その後再び判明する。
    hook.rerender({ enabled: undefined });
    hook.rerender({ enabled: true });
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(listPending).toHaveBeenCalledTimes(5);
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(listPending).toHaveBeenCalledTimes(6);
    expect(hook.latest?.action).toEqual(pending);
    expect(hook.latest?.loadError).toBeUndefined();
  });

  // 【補足】enabled が undefined（不明）の間は表示中の承認を残して回答も可能、false なら消すこと、
  // 不明な間に送った回答もサービスに届き、機能が判明したら再読み込みすることを検証する。
  it('keeps the shown approval while the capability is unknown', async () => {
    const listPending = vi.fn().mockResolvedValue([pending]);
    const respond = vi.fn().mockResolvedValue(undefined);
    const provider = {
      actions: { listPending, respond },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));

    hook.rerender({ enabled: undefined });
    expect(hook.latest?.action).toEqual(pending);
    expect(listPending).toHaveBeenCalledTimes(1);

    hook.rerender({ enabled: false });
    expect(hook.latest?.action).toBeUndefined();
    expect(listPending).toHaveBeenCalledTimes(1);

    // An answer given while the capability is unknown still reaches the
    // service, and the list is read once the capability is known again.
    // 機能の可否が不明な間に行った回答もサービスに届き、可否が再び判明した時点で一覧が読み込まれる。
    hook.rerender({ enabled: true });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));
    hook.rerender({ enabled: undefined });
    await act(() => hook.latest!.respond(pending, 'allow'));
    expect(respond).toHaveBeenCalledTimes(1);
    expect(listPending).toHaveBeenCalledTimes(2);
  });

  it.each([5_000, -5_000])(
    // 【補足】承認の有効期限（5 秒後、または既に 5 秒前）を基準に、期限 + 猶予 1 秒後に 1 回だけ再読み込みし、
    // 同じ期限のまま一覧が返っても繰り返し読み込まない（無限ループしない）ことを検証する。
    're-reads once for an expiry %i ms from the browser clock',
    async (delay) => {
      vi.useFakeTimers();
      const action = { ...pending, expiresAt: Date.now() + delay };
      const listPending = vi
        .fn()
        .mockImplementation(async () => [{ ...action }]);
      const provider = {
        actions: { listPending, respond: vi.fn() },
      } as unknown as ManagedAgentProvider;
      const hook = mount(provider, { enabled: true, events: [] });
      await act(async () => Promise.resolve());
      await act(async () =>
        vi.advanceTimersByTimeAsync(Math.max(0, delay) + 1_000),
      );
      expect(listPending).toHaveBeenCalledTimes(2);
      expect(hook.latest?.action).toEqual(action);
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(listPending).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】トランスクリプト経由で stream_gap を受け取ったときにも一覧を読み直すことを検証する。
  it('re-reads pending approvals when the transcript reports a stream gap', async () => {
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([pending]);
    const provider = {
      actions: { listPending, respond: vi.fn() },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(1));
    expect(hook.latest?.action).toBeUndefined();

    // A gap arrives through the durable transcript: the live stream is broken
    // on before merging, so the snapshot's `stream.reconciled` row is the only
    // thing that reports one here.
    // 欠落（gap）は永続トランスクリプト経由で届く: ライブストリームはマージ前に切断されるので、
    // ここで欠落を知らせるのはスナップショットの `stream.reconciled` 行だけである。
    hook.rerender({ events: [gap(7)] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));
    expect(listPending).toHaveBeenCalledTimes(2);
  });

  // 【補足】セッションを切り替えると、新しいセッションの読み込みが終わる前でも、前のセッションの
  // カード・警告・読み込み状態を即座に消し、前のセッションのアクションには回答できないことを検証する。
  it('drops the previous Session card and its warnings when the selection changes', async () => {
    const respond = vi.fn().mockRejectedValue(new Error('offline'));
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([pending])
      // The new Session's read never returns, so nothing but the switch itself
      // can clear what the previous Session left behind.
      // 新しいセッションの読み込みは決して返らないので、前のセッションが残したものを消せるのは
      // 切り替えそのものだけである。
      .mockImplementation(() => new Promise(() => {}));
    const provider = {
      actions: { listPending, respond },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));

    await act(async () => {
      await expect(hook.latest!.respond(pending, 'allow')).rejects.toThrow(
        'offline',
      );
    });
    expect(hook.latest?.answerError).toEqual(new Error('offline'));

    hook.rerender({ sessionId: 'session-2' });
    expect(hook.latest?.action).toBeUndefined();
    expect(hook.latest?.answerError).toBeUndefined();
    expect(hook.latest?.loadError).toBeUndefined();
    expect(hook.latest?.loaded).toBe(false);
    expect(listPending).toHaveBeenCalledTimes(2);
    // The previous Session's Action is not answerable from the new one.
    // 前のセッションのアクションには、新しいセッションから回答できない。
    await act(() => hook.latest!.respond(pending, 'allow'));
    expect(respond).toHaveBeenCalledTimes(1);
  });

  // 【補足】loaded フラグで「一度は読み込みに成功したか」を報告し、その後の再読み込みが失敗しても
  // 前回のカードは表示したまま loaded=true を保つことを検証する（UI がエラーの影響範囲を説明できるように）。
  it('reports whether the read landed so a failure can name what it broke', async () => {
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([pending])
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
      );
    const provider = {
      actions: { listPending, respond: vi.fn() },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(hook.latest?.loaded).toBe(true));
    expect(hook.latest?.loadError).toBeUndefined();

    hook.rerender({ events: [update(7)] });
    await vi.waitFor(() => expect(hook.latest?.loadError).toBeDefined());
    // The card that was loaded is still the one on screen.
    // 読み込まれたカードがまだ画面に表示されている。
    expect(hook.latest?.loaded).toBe(true);
    expect(hook.latest?.action).toEqual(pending);
  });

  // 【補足】回答が「期限切れ（action_expired）」で拒否されたら、エラーにせずカードを消して一覧を読み直すことを検証する。
  it('drops an approval the service reports as ended and reads again', async () => {
    const ended = Object.assign(new Error('Action expired'), {
      status: 409,
      code: 'action_expired',
    });
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([pending])
      .mockResolvedValueOnce([]);
    const respond = vi.fn().mockRejectedValue(ended);
    const provider = {
      actions: { listPending, respond },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));

    await act(() => hook.latest!.respond(pending, 'allow'));
    expect(hook.latest?.action).toBeUndefined();
    expect(hook.latest?.answerError).toBeUndefined();
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(2));
    expect(hook.latest?.action).toBeUndefined();
  });

  // 【補足】action_response_decision_expired は「終了済み」扱いにせず、エラー理由を表示し続け、
  // 再読み込みで同じアクションが返ってきても理由が残ることを検証する（use-managed-actions.ts の
  // ENDED_ACTION_CODES の説明コメントと対応）。
  it('keeps the reason on screen when the answered delivery outlived the Action', async () => {
    // The terminal a click returns once an answered delivery outlived its
    // Action before the decision projected. The service records it only for
    // an Action that is past its deadline and still requested, and its list
    // keeps returning such an Action, so the fixture is what the service
    // really sends. Hiding the card would bring it back on the next read
    // without the reason; the answer rejects and the reason stays instead
    // (review round 1, R1-2 and R1-9).
    // 回答の配信が、決定の反映前にアクションの寿命を超えてしまった場合にクリックが返す終端コード。
    // サービスはこれを期限を過ぎてもなお要求中のアクションについてのみ記録し、一覧はそのようなアクションを
    // 返し続けるので、このフィクスチャはサービスが実際に送るものと同じである。カードを隠すと次の読み込みで
    // 理由なしに戻ってきてしまうため、回答は拒否（reject）され、理由が表示されたままになる
    // （レビュー第 1 ラウンド R1-2 と R1-9）。
    const expired = { ...pending, expiresAt: Date.now() - 1_000 };
    const ended = Object.assign(new Error('Action decision expired'), {
      code: 'action_response_decision_expired',
    });
    const listPending = vi.fn().mockResolvedValue([expired]);
    const respond = vi.fn().mockRejectedValue(ended);
    const provider = {
      actions: { listPending, respond },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(expired));

    await act(async () => {
      await expect(hook.latest!.respond(pending, 'allow')).rejects.toBe(ended);
    });
    expect(hook.latest?.action).toEqual(expired);
    expect(hook.latest?.answerError).toBe(ended);

    // A later read still lists the Action, and the reason survives it.
    // 後の読み込みでもアクションは一覧に残り、理由も消えない。
    const reads = listPending.mock.calls.length;
    hook.rerender({ events: [update(7)] });
    await vi.waitFor(() =>
      expect(listPending.mock.calls.length).toBeGreaterThan(reads),
    );
    expect(hook.latest?.action).toEqual(expired);
    expect(hook.latest?.answerError).toBe(ended);
  });

  // 【補足】他のタブや REST API で既に回答済み（action_already_resolved）の場合、
  // エラーを出さずにカードを消して一覧を読み直すことを検証する。
  it('drops an approval another client already answered', async () => {
    // The code Java returns when a stale tab answers an Action that another
    // tab or the REST API already decided.
    // 古いタブが、他のタブや REST API で既に決定済みのアクションに回答したときに Java サーバーが返すコード。
    const ended = Object.assign(new Error('Action already resolved'), {
      status: 409,
      code: 'action_already_resolved',
    });
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([pending])
      .mockResolvedValueOnce([]);
    const respond = vi.fn().mockRejectedValue(ended);
    const provider = {
      actions: { listPending, respond },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));

    await act(() => hook.latest!.respond(pending, 'deny'));
    expect(hook.latest?.action).toBeUndefined();
    expect(hook.latest?.answerError).toBeUndefined();
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(2));
  });

  // 【補足】取り消し（action_cancelled）で一旦隠したカードでも、次の読み込みでまだ一覧にあれば再表示することを検証する。
  it('shows an ended approval again when the next read still lists it', async () => {
    const ended = Object.assign(new Error('Action cancelled'), {
      status: 409,
      code: 'action_cancelled',
    });
    const listPending = vi.fn().mockResolvedValue([pending]);
    const respond = vi.fn().mockRejectedValue(ended);
    const provider = {
      actions: { listPending, respond },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));

    await act(() => hook.latest!.respond(pending, 'allow'));
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(hook.latest?.action).toEqual(pending));
    expect(hook.latest?.answerError).toBeUndefined();
  });

  // 【補足】404（セッションが存在しない）のような確定的な失敗では自動リトライせず、
  // ユーザーの retry() でだけ再読み込みすることを検証する。
  it('does not retry a read the service answered definitively', async () => {
    vi.useFakeTimers();
    const listPending = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
      );
    const provider = {
      actions: { listPending, respond: vi.fn() },
    } as unknown as ManagedAgentProvider;
    const hook = mount(provider, { enabled: true, events: [] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listPending).toHaveBeenCalledTimes(1);
    expect(hook.latest?.loadError).toBeInstanceOf(JavaManagedAgentHttpError);

    for (const delay of [2_000, 5_000, 10_000, 60_000]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    // A deleted Session answers the same way forever, so the ladder would only
    // spend four guaranteed-failing requests; the user's own retry is the only
    // thing that starts another.
    // 削除されたセッションは永遠に同じ応答を返すので、段階的リトライは確実に失敗するリクエストを
    // 4 回消費するだけになる。次のリクエストを始めるのはユーザー自身のリトライだけである。
    expect(listPending).toHaveBeenCalledTimes(1);

    await act(async () => {
      hook.latest!.retry();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listPending).toHaveBeenCalledTimes(2);
  });

  it.each([408, 429, 503])(
    // 【補足】408（タイムアウト）・429（レート制限）・503（一時的に利用不可）は一時的な失敗になり得るので、
    // 4xx/5xx であっても自動リトライ対象になることを検証する。
    'still retries a %i read, which can be transient',
    async (status) => {
      vi.useFakeTimers();
      const listPending = vi
        .fn()
        .mockRejectedValue(
          new JavaManagedAgentHttpError(status, 'unavailable', 'Busy'),
        );
      const provider = {
        actions: { listPending, respond: vi.fn() },
      } as unknown as ManagedAgentProvider;
      const hook = mount(provider, { enabled: true, events: [] });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(listPending).toHaveBeenCalledTimes(1);

      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(listPending).toHaveBeenCalledTimes(2);
      expect(hook.latest?.loadError).toBeDefined();
    },
  );
});
