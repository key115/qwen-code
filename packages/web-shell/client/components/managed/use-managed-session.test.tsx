// @vitest-environment jsdom

// 【補足】このファイルの役割: use-managed-session.ts の React フック useManagedSession の単体テスト。
// このフックは Web Shell の「マネージドセッション」画面（ManagedSessionsPage など）から呼ばれ、
// 1) 概要（getSession）と過去ログ（getTranscript）のスナップショット読み込み（ブートストラップ）、
// 2) SSE によるイベント購読（subscribeEvents）と stream_gap 時の再同期（resync）、
// 3) 概要の定期ポーリング、4) 古い履歴のページング（loadOlder）、
// 5) leg（session / transcript / stream）ごとのエラー記録と終端判定（stoppedReason）・一時的エラー（error）
// を担う。テストは ManagedAgentProvider をモック（vi.fn / async generator）で差し替え、
// vi.useFakeTimers で時間を進めてリトライ間隔（バックオフの「段 rung」）や生存確認（proof-of-life）を検証する。
// 用語: verdict = 終端判定（確定 4xx 等）、transient = 一時的失敗、stall = ストリームが進まない警告、
// re-arm = 終端停止したループの自動再起動、ladder = バックオフの段の列。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupReact, flushReact, mountReact } from '../../test/reactHarness';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import {
  corruptFrame as corrupt,
  javaDeltaEvent as javaDelta,
  javaSessionPayload,
  sseFrame,
} from './managed-agent-sse.test-fixtures';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionTranscript,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { failureRetryDelayMs, useManagedSession } from './use-managed-session';

// 【補足】テスト用のイベントを 1 件作るヘルパー。id を時刻 at と本文 text にも流用し、どのイベントか識別しやすくする。
function event(
  id: number,
  type: ManagedAgentSessionEvent['type'] = 'assistant_delta',
): ManagedAgentSessionEvent {
  return {
    id,
    at: id,
    type,
    sessionId: 'session-1',
    turnId: 'turn-1',
    data: { text: String(id) },
  };
}

// 【補足】イベント 1..lastEventId を含む過去ログ（transcript）を作るヘルパー。getTranscript のモック戻り値に使う。
function transcript(lastEventId: number): ManagedAgentSessionTranscript {
  return {
    events: Array.from({ length: lastEventId }, (_, index) => event(index + 1)),
    lastEventId,
  };
}

describe('useManagedSession', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    cleanupReact();
  });

  // 【補足】Probe はフックを呼ぶだけで何も描画しないテスト用コンポーネント。毎レンダーで戻り値を latest に保存し、
  // テスト側は latest を見てフックの状態（events / summary / error など）を検証する。
  let latest: ReturnType<typeof useManagedSession> | undefined;
  function Probe({ provider }: { provider: ManagedAgentProvider }) {
    latest = useManagedSession(provider, 'client-1', 'session-1');
    return null;
  }

  // 【補足】history: 'items'（確定アイテム単位の履歴）モードで、ストリームで届いた断片（itemId 'old' の A, B）が、
  // 後から読んだ古いページの完成本文（'complete AB'）で置き換えられることを検証する。
  // ページで既にカバーされた断片は捨て、カバー範囲外の新しい断片（id 13）は追加される。
  it('replaces streamed fragments when an older Item page supplies their complete body', async () => {
    const assembled = (id: number, itemId: string, text: string) => ({
      ...event(id),
      assembledFromItem: true,
      data: { itemId, text },
    });
    let emitNew!: () => void;
    const gate = new Promise<void>((resolve) => {
      emitNew = resolve;
    });
    const api = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript: vi.fn().mockImplementation(async (_session, options) =>
        options.before
          ? {
              events: [assembled(1, 'old', 'complete AB')],
              lastEventId: 12,
              history: 'items',
            }
          : {
              events: [assembled(10, 'new', 'new message')],
              lastEventId: 10,
              olderCursor: 'older',
              history: 'items',
            },
      ),
      async *subscribeEvents(_id: string, options: { signal: AbortSignal }) {
        yield { ...event(11), data: { itemId: 'old', text: 'A' } };
        yield { ...event(12), data: { itemId: 'old', text: 'B' } };
        await gate;
        if (options.signal.aborted) return;
        yield { ...event(13), data: { itemId: 'old', text: 'C' } };
        await new Promise((resolve) =>
          options.signal.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={api} />);
    await flushReact();
    expect(latest!.events.map((row) => row.id)).toEqual([10, 11, 12]);
    await act(async () => {
      await latest!.loadOlder();
    });
    expect(latest!.events.map((row) => row.id)).toEqual([1, 10]);
    expect(latest!.events[0]!.data).toEqual({
      itemId: 'old',
      text: 'complete AB',
    });
    await act(async () => {
      emitNew();
    });
    expect(latest!.events.map((row) => row.id)).toEqual([1, 10, 13]);
    expect(api.getTranscript).toHaveBeenCalledTimes(2);
  });

  // 【補足】遅れて届いた断片のうち、古いページでカバー済みの itemId 'old' のもの（id 12）だけを捨て、
  // ページに含まれない itemId（id 11）や、カバー範囲（lastEventId 12）より新しい断片（id 13）は残すことを検証する。
  it('ignores only delayed fragments already covered by an older Item page', async () => {
    let deliver!: () => void;
    const gate = new Promise<void>((resolve) => {
      deliver = resolve;
    });
    const assembled = (id: number, itemId: string, text: string) => ({
      ...event(id),
      assembledFromItem: true,
      data: { itemId, text },
    });
    const api = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript: vi.fn().mockImplementation(async (_session, options) =>
        options.before
          ? {
              events: [assembled(1, 'old', 'AB')],
              lastEventId: 12,
              history: 'items',
            }
          : {
              events: [assembled(10, 'new', 'new')],
              lastEventId: 10,
              olderCursor: 'older',
              history: 'items',
            },
      ),
      async *subscribeEvents(_id: string, options: { signal: AbortSignal }) {
        await gate;
        if (options.signal.aborted) return;
        yield {
          ...event(11),
          data: { itemId: 'unreturned', text: 'independent' },
        };
        yield { ...event(12), data: { itemId: 'old', text: 'B' } };
        yield { ...event(13), data: { itemId: 'old', text: 'C' } };
        await new Promise((resolve) =>
          options.signal.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={api} />);
    await flushReact();
    await act(async () => {
      await latest!.loadOlder();
    });
    expect(latest!.events.map((row) => row.id)).toEqual([1, 10]);
    await act(async () => {
      deliver();
    });
    expect(latest!.events.map((row) => row.id)).toEqual([1, 10, 11, 13]);
    expect(latest!.events[0]!.data).toEqual({ itemId: 'old', text: 'AB' });
    expect(latest!.events.at(-1)!.data).toEqual({ itemId: 'old', text: 'C' });
  });

  // 【補足】stream_gap による再同期で、アイテムページングの状態と olderCursor が一緒にリセットされ、
  // 再同期後の新しいカーソル（older-30）から loadOlder が続くことを検証する。
  it('resets Item paging and its cursor together on a stream-gap resync', async () => {
    let emitGap!: () => void;
    let generation = 0;
    const gap = new Promise<void>((resolve) => {
      emitGap = resolve;
    });
    const api = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript: vi.fn().mockImplementation(async (_session, options) => {
        const id = options.before
          ? generation
            ? 20
            : 1
          : generation
            ? 30
            : 10;
        return {
          events: [
            {
              ...event(id),
              assembledFromItem: true,
              data: { itemId: `item-${id}`, text: String(id) },
            },
          ],
          lastEventId: generation ? 30 : 10,
          history: 'items',
          olderCursor: `older-${id}`,
        };
      }),
      async *subscribeEvents(_id: string, options: { signal: AbortSignal }) {
        if (!generation) {
          await gap;
          if (options.signal.aborted) return;
          generation++;
          yield { ...event(30), type: 'stream_gap' as const };
          return;
        }
        await new Promise((resolve) =>
          options.signal.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={api} />);
    await flushReact();
    await act(async () => {
      await latest!.loadOlder();
    });
    expect(latest!.events.map((row) => row.id)).toEqual([1, 10]);
    await act(async () => {
      emitGap();
    });
    await vi.waitFor(() =>
      expect(latest!.events.map((row) => row.id)).toEqual([30]),
    );
    expect(latest!.olderCursor).toBe('older-30');
    await act(async () => {
      await latest!.loadOlder();
    });
    expect(api.getTranscript).toHaveBeenLastCalledWith(
      'session-1',
      expect.objectContaining({ before: 'older-30', limit: 100 }),
    );
    expect(latest!.events.map((row) => row.id)).toEqual([20, 30]);
  });

  // 【補足】改名（applyTitle）で確定したタイトルが、改名前に発行された概要読み取りの遅延結果（'Original'）で
  // 巻き戻らないこと、一方で改名後の読み取りで来た外部からの改名（'External rename'）は受け入れること、
  // 別セッション宛ての applyTitle は無視されることを検証する。resolve を手動で呼んで応答到着順を制御している。
  it('keeps a confirmed title when an earlier summary read returns and accepts a later external rename', async () => {
    let resolve!: (value: { sessionId: string; title: string }) => void;
    const getSession = vi
      .fn()
      .mockResolvedValueOnce({ sessionId: 'session-1', title: 'Original' })
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      )
      .mockResolvedValue({ sessionId: 'session-1', title: 'External rename' });
    const provider = {
      getSession,
      getTranscript: vi.fn().mockResolvedValue(transcript(1)),
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        await new Promise((done) =>
          opts.signal.addEventListener('abort', done),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });
    let read!: Promise<unknown>;
    act(() => {
      read = latest!.refreshSummary();
    });
    act(() => latest!.applyTitle('session-1', 'Confirmed rename'));
    expect(latest!.summary?.title).toBe('Confirmed rename');
    await act(async () => {
      resolve({ sessionId: 'session-1', title: 'Original' });
      await read;
    });
    expect(latest!.summary?.title).toBe('Confirmed rename');
    await act(async () => {
      await latest!.refreshSummary();
    });
    expect(latest!.summary?.title).toBe('External rename');
    act(() => latest!.applyTitle('another-session', 'Wrong owner'));
    expect(latest!.summary?.title).toBe('External rename');
  });

  // 【補足】stream_gap 再同期のスナップショットが transcript leg を待っている間に改名が確定しても、
  // 再同期完了時に改名前の概要で上書きしないことを検証する。
  it('does not restore a pre-rename snapshot while it waits for its transcript leg', async () => {
    let emit!: () => void;
    const gate = new Promise<void>((done) => {
      emit = done;
    });
    let finishTranscript!: (value: ManagedAgentSessionTranscript) => void;
    const getTranscript = vi
      .fn()
      .mockResolvedValueOnce(transcript(1))
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            finishTranscript = done;
          }),
      );
    let emitted = false;
    const provider = {
      getSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'session-1', title: 'Original' }),
      getTranscript,
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        if (!emitted) {
          await gate;
          emitted = true;
          yield { ...event(2), type: 'stream_gap' as const };
        }
        await new Promise((done) =>
          opts.signal.addEventListener('abort', done),
        );
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });
    await act(async () => {
      emit();
    });
    expect(getTranscript).toHaveBeenCalledTimes(2);
    act(() => latest!.applyTitle('session-1', 'Confirmed rename'));
    await act(async () => {
      finishTranscript(transcript(2));
    });
    expect(latest!.summary?.title).toBe('Confirmed rename');
  });

  // 【補足】reload() 直後で概要がまだ無い（summary undefined）間に確定した改名も保持され、
  // リロード完了後の概要に反映されることを検証する。
  it('retains a rename confirmed while a manual refresh has no summary yet', async () => {
    let finishTranscript!: (value: ManagedAgentSessionTranscript) => void;
    const provider = {
      getSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'session-1', title: 'Original' }),
      getTranscript: vi
        .fn()
        .mockResolvedValueOnce(transcript(1))
        .mockImplementationOnce(
          () =>
            new Promise((done) => {
              finishTranscript = done;
            }),
        ),
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        await new Promise((done) =>
          opts.signal.addEventListener('abort', done),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });
    await act(async () => {
      latest!.reload();
    });
    expect(latest!.summary).toBeUndefined();
    act(() => latest!.applyTitle('session-1', 'Confirmed rename'));
    await act(async () => {
      finishTranscript(transcript(2));
    });
    expect(latest!.summary?.title).toBe('Confirmed rename');
  });

  // 【補足】モデル選択（modelSelection.revision）と承認モード（approvalRevision）は revision で比較され、
  // 遅れて届いた古い概要（revision 1）で新しい選択（revision 3 / yolo）が巻き戻らないことを検証する。
  it('does not resurrect older model or approval selections from a delayed summary', async () => {
    const getSession = vi
      .fn()
      .mockResolvedValueOnce({
        sessionId: 'session-1',
        modelSelection: { modelId: 'A', revision: 1 },
        approvalMode: 'default',
        initialApprovalMode: 'default',
        approvalRevision: 1,
        planMode: true,
        modelContext: {
          modelId: 'A',
          inputTokens: 200,
          contextWindowSize: 1000,
          observedAt: 1,
        },
      })
      .mockResolvedValueOnce({
        sessionId: 'session-1',
        modelSelection: { modelId: 'A', revision: 3 },
        approvalMode: 'yolo',
        initialApprovalMode: 'default',
        approvalRevision: 2,
        planMode: false,
      })
      .mockResolvedValue({
        sessionId: 'session-1',
        modelSelection: { modelId: 'A', revision: 1 },
        approvalMode: 'default',
        approvalRevision: 1,
        planMode: true,
        modelContext: {
          modelId: 'A',
          inputTokens: 200,
          contextWindowSize: 1000,
          observedAt: 1,
        },
      });
    const provider = {
      getSession,
      getTranscript: vi.fn().mockResolvedValue(transcript(1)),
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        await new Promise((resolve) =>
          opts.signal.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });
    await act(async () => {
      await latest!.refreshSummary();
    });
    expect(latest!.summary?.modelSelection).toEqual({
      modelId: 'A',
      revision: 3,
    });
    expect(latest!.summary?.modelContext).toBeUndefined();
    expect(latest!.summary).toMatchObject({
      approvalMode: 'yolo',
      initialApprovalMode: 'default',
      approvalRevision: 2,
      planMode: false,
    });
    await act(async () => {
      await latest!.refreshSummary();
    });
    expect(latest!.summary?.modelSelection).toEqual({
      modelId: 'A',
      revision: 3,
    });
    expect(latest!.summary?.modelContext).toBeUndefined();
    expect(latest!.summary).toMatchObject({
      approvalMode: 'yolo',
      initialApprovalMode: 'default',
      approvalRevision: 2,
      planMode: false,
    });
  });

  // 【補足】Math.random を 0.999999 に固定し、バックオフのジッターを常に上限側に寄せる。
  // これで failureRetryDelayMs が決定的になり、タイマーの境界（例: 5999ms）を正確に検証できる。戻り値で復元する。
  function deterministicBackoff(): () => void {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.999999);
    return () => random.mockRestore();
  }

  // 【補足】worktree の revision が手元の方が新しい場合、古い読み取りの worktree 情報や、
  // それに伴う実行系 capabilities（送信など）を復活させないことを検証する。
  it('keeps the newest worktree identity without regranting execution capabilities from an older read', async () => {
    const bound = (
      revision: number,
      state: 'preparing' | 'ready' | 'blocked',
    ): ManagedAgentSessionSummary => ({
      sessionId: 'session-1',
      title: 'Worktree session',
      createdAt: 1,
      updatedAt: 1,
      admittedAt: 1,
      phase: 'created',
      runtimeReady: state === 'ready',
      runtimeState: 'unknown',
      worktree: {
        id: 'worktree-a',
        sessionId: 'session-1',
        workspaceId: 'ws-a',
        state,
        branch: 'worktree-managed-a',
        baseCommit: 'a'.repeat(40),
        cwdRelative: '.qwen-managed-session-worktrees/a',
        operationId: 'op-a',
        revision,
      },
      workspace: {
        workspaceId: 'ws-a',
        cwdRelative: '.qwen-managed-session-worktrees/a',
        contextRevision: 1,
        state:
          state === 'ready'
            ? 'ready'
            : state === 'preparing'
              ? 'changing'
              : 'recovery_blocked',
      },
      planModeSupported: state === 'ready',
      capabilities: {
        canSend: state === 'ready',
        canCancel: false,
        canRename: state === 'ready',
        workspaceTurns: state === 'ready',
        inputAttachments: state === 'ready',
        childAgents: state === 'ready',
        modelChange: state === 'ready',
        contextCompression: state === 'ready',
        approvalModeChange: state === 'ready',
      },
    });
    let stale!: (value: ManagedAgentSessionSummary) => void;
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(bound(1, 'preparing'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            stale = resolve;
          }),
      )
      .mockResolvedValueOnce(bound(2, 'ready'))
      .mockResolvedValueOnce(bound(3, 'blocked'))
      .mockResolvedValue(bound(2, 'ready'));
    const provider = {
      getSession,
      getTranscript: vi.fn().mockResolvedValue(transcript(0)),
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        await new Promise((resolve) =>
          opts.signal.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });
    let earlier!: Promise<unknown>;
    act(() => {
      earlier = latest!.refreshSummary();
    });
    await act(async () => {
      await latest!.refreshSummary();
    });
    await act(async () => {
      stale({ ...bound(1, 'preparing'), lifecycleStatus: 'closed' });
      await earlier;
    });
    expect(latest!.summary).toMatchObject({
      worktree: { revision: 2, state: 'ready' },
      workspace: { state: 'ready' },
      lifecycleStatus: 'closed',
      capabilities: bound(1, 'preparing').capabilities,
      planModeSupported: false,
    });
    await act(async () => {
      await latest!.refreshSummary();
      await latest!.refreshSummary();
    });
    expect(latest!.summary).toMatchObject({
      worktree: { revision: 3, state: 'blocked' },
      workspace: { state: 'recovery_blocked' },
      capabilities: bound(3, 'blocked').capabilities,
      planModeSupported: false,
    });
  });

  // 【補足】context_changed イベントでは概要だけを再取得し（過去ログは再読込しない）、
  // より大きい workspace.contextRevision を古い読み取りで下げないことを検証する。
  it('refreshes only the summary on context events and preserves a higher revision', async () => {
    const bound = (revision: number) => ({
      sessionId: 'session-1',
      workspace: {
        workspaceId: 'ws',
        cwdRelative: `dir-${revision}`,
        contextRevision: revision,
        state: 'ready' as const,
      },
    });
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(bound(1))
      .mockResolvedValueOnce(bound(3))
      .mockResolvedValue(bound(2));
    const getTranscript = vi.fn().mockResolvedValue(transcript(1));
    let emit!: () => void;
    const gate = new Promise<void>((resolve) => {
      emit = resolve;
    });
    const provider = {
      getSession,
      getTranscript,
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        await gate;
        yield {
          ...event(2),
          type: 'context_changed' as const,
          turnId: '',
          data: { contextRevision: 3 },
        };
        await new Promise((resolve) =>
          opts.signal.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    let latest!: ReturnType<typeof useManagedSession>;
    function Probe() {
      latest = useManagedSession(provider, 'c', 'session-1');
      return null;
    }
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe />);
    });
    await act(async () => {
      emit();
    });
    expect(latest.summary?.workspace?.contextRevision).toBe(3);
    expect(getTranscript).toHaveBeenCalledTimes(1);
    await act(async () => {
      await latest.refreshSummary();
    });
    expect(latest.summary?.workspace?.contextRevision).toBe(3);
    expect(latest.events.map((item) => item.id)).toEqual([1, 2]);
  });

  it('refreshSummary composes a caller signal without AbortSignal.any', async () => {
    // Chrome 111-115 and Safari 16.4-17.3 are inside the documented
    // support matrix but lack AbortSignal.any; the fallback wiring must
    // still compose the caller signal with the hook lifetime.
    //
    // 日本語
    // Chrome 111〜115 や Safari 16.4〜17.3 はドキュメント上のサポート範囲内だが AbortSignal.any が無い。
    // その代替実装（フォールバック）でも、呼び出し元のシグナルとフックの寿命（lifetime）を合成できなければならない。
    const original = AbortSignal.any;
    (AbortSignal as unknown as { any?: unknown }).any = undefined;
    try {
      const getSession = vi.fn().mockResolvedValue({ sessionId: 'session-1' });
      const getTranscript = vi.fn().mockResolvedValue(transcript(1));
      const provider = {
        getSession,
        getTranscript,
        async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
          yield event(2);
          await new Promise((resolve) =>
            opts.signal.addEventListener('abort', resolve),
          );
        },
      } as unknown as ManagedAgentProvider;
      let latest!: ReturnType<typeof useManagedSession>;
      function Probe() {
        latest = useManagedSession(provider, 'c', 'session-1');
        return null;
      }
      root = createRoot(document.createElement('div'));
      await act(async () => {
        root!.render(<Probe />);
      });
      const caller = new AbortController();
      await act(async () => {
        await latest.refreshSummary(caller.signal);
      });
      const composed = getSession.mock.calls.at(-1)?.[1]?.signal as AbortSignal;
      expect(composed).toBeDefined();
      expect(composed.aborted).toBe(false);
      caller.abort();
      expect(composed.aborted).toBe(true);
      // The other half of the composition: the hook lifetime aborts it too.
      // 合成のもう半分: フックの寿命（アンマウント）でも合成シグナルが中断されること。
      await act(async () => {
        await latest.refreshSummary(new AbortController().signal);
      });
      const second = getSession.mock.calls.at(-1)?.[1]?.signal as AbortSignal;
      expect(second.aborted).toBe(false);
      act(() => root!.unmount());
      expect(second.aborted).toBe(true);
    } finally {
      (AbortSignal as unknown as { any?: unknown }).any = original;
    }
  });

  // 【補足】ポーリングと context_changed による再取得が同じ React バッチで解決しても、
  // 最も大きい contextRevision（3）が残ることを検証する。
  it('keeps the highest revision when poll and event refresh resolve in one React batch', async () => {
    vi.useFakeTimers();
    try {
      const bound = (revision: number) => ({
        sessionId: 'session-1',
        workspace: {
          workspaceId: 'ws',
          cwdRelative: `dir-${revision}`,
          contextRevision: revision,
        },
      });
      let poll!: (value: ReturnType<typeof bound>) => void;
      let refresh!: (value: ReturnType<typeof bound>) => void;
      let emit!: () => void;
      const gate = new Promise<void>((resolve) => {
        emit = resolve;
      });
      const getSession = vi
        .fn()
        .mockResolvedValueOnce(bound(1))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              poll = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              refresh = resolve;
            }),
        );
      const getTranscript = vi.fn().mockResolvedValue(transcript(0));
      const provider = {
        getSession,
        getTranscript,
        async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
          await gate;
          yield { ...event(1), type: 'context_changed' as const };
          await new Promise((resolve) =>
            opts.signal.addEventListener('abort', resolve),
          );
        },
      } as unknown as ManagedAgentProvider;
      let latest!: ReturnType<typeof useManagedSession>;
      function Probe() {
        latest = useManagedSession(provider, 'c', 'session-1');
        return null;
      }
      root = createRoot(document.createElement('div'));
      await act(async () => {
        root!.render(<Probe />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(getSession).toHaveBeenCalledTimes(2);
      await act(async () => {
        emit();
        for (let i = 0; i < 4; i++) await Promise.resolve();
        expect(getSession).toHaveBeenCalledTimes(3);
        poll(bound(3));
        for (let i = 0; i < 2; i++) await Promise.resolve();
        refresh(bound(2));
        for (let i = 0; i < 2; i++) await Promise.resolve();
      });
      expect(latest.summary?.workspace?.contextRevision).toBe(3);
      expect(latest.summary?.workspace?.cwdRelative).toBe('dir-3');
      expect(getTranscript).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】stream_gap を受けたら過去ログを読み直し、新しい lastEventId（9）から購読を再開することを検証する。
  it('reloads the transcript after a stream gap and resumes after it', async () => {
    const cursors: Array<number | undefined> = [];
    const getTranscript = vi
      .fn<ManagedAgentProvider['getTranscript']>()
      .mockResolvedValueOnce(transcript(2))
      .mockResolvedValue(transcript(9));
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        cursors.push(request.lastEventId);
        if (cursors.length === 1) {
          // What the Java provider yields for a resync frame.
          // Java プロバイダーが再同期フレームに対して返すもの（stream_gap イベント）。
          yield { ...event(request.lastEventId ?? 0), type: 'stream_gap' };
          return;
        }
        yield event(10);
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;

    mountReact(<Probe provider={provider} />);

    await vi.waitFor(() => expect(cursors).toEqual([2, 9]));
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
      ]),
    );
    expect(getTranscript).toHaveBeenCalledTimes(2);
  });

  // 【補足】failureRetryDelayMs が常に 3 秒以上・試行回数に応じた上限以下に収まることを検証する。
  it('bounds the failure backoff between the three-second floor and the attempt cap', () => {
    const caps = [3_000, 6_000, 12_000, 24_000, 30_000, 30_000, 30_000];
    caps.forEach((cap, failures) => {
      for (let sample = 0; sample < 50; sample++) {
        const delay = failureRetryDelayMs(failures);
        expect(delay).toBeGreaterThanOrEqual(3_000);
        expect(delay).toBeLessThanOrEqual(cap);
      }
    });
  });

  // 【補足】Math.random を 0.5 に固定し、失敗回数に応じて遅延が指数的に伸び、30 秒の上限で頭打ちになることを検証する。
  it('grows the failure backoff exponentially toward the jittered cap', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      expect([0, 1, 2, 3, 4, 5, 6].map(failureRetryDelayMs)).toEqual([
        3_000, 4_500, 7_500, 13_500, 16_500, 16_500, 16_500,
      ]);
    } finally {
      random.mockRestore();
    }
  });

  // 【補足】イベントが 1 件でも届いたらストリームのバックオフ段がリセットされ、次の再接続が最短間隔（3 秒）になることを検証する。
  it('resets the stream backoff after every delivered event', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let calls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        calls++;
        if (calls <= 3) {
          yield event(calls);
          throw new TypeError('connection reset by peer');
        }
        yield event(4);
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      for (let step = 0; step < 3; step++)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_000);
        });
      expect(
        subscribeEvents.mock.calls.map(([, options]) => options.lastEventId),
      ).toEqual([1, 1, 2, 3]);
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】ポーリングで記録された session leg の終端判定（404 'session gone'）が、次のポーリング成功で消えることを検証する。
  it('retires a session-leg verdict on the poll loop next success', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      const getSession = vi
        .fn()
        .mockResolvedValueOnce({ sessionId: 'session-1' })
        .mockRejectedValueOnce(
          Object.assign(new Error('session gone'), { status: 404 }),
        )
        .mockResolvedValue({ sessionId: 'session-1' });
      const provider = {
        getSession,
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        async *subscribeEvents(
          _sessionId: string,
          request: { lastEventId?: number; signal?: AbortSignal },
        ) {
          yield event(2);
          await new Promise((resolve) =>
            request.signal?.addEventListener('abort', resolve),
          );
        },
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('session');
      expect(latest?.error).toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.stoppedLeg).toBeUndefined();
      expect(latest?.error).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】ブートストラップが session leg の 404 で終端停止しても、後の読み取り成功で re-arm（effect 再実行）され、
  // ストリーム購読まで再開することを検証する。
  it('restarts the loops after a session-leg bootstrap stop when a later read succeeds', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const provider = {
        getSession: vi
          .fn()
          .mockRejectedValueOnce(
            Object.assign(new Error('session gone'), { status: 404 }),
          )
          .mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        async *subscribeEvents(
          _sessionId: string,
          request: { lastEventId?: number; signal?: AbortSignal },
        ) {
          calls++;
          yield event(2);
          await new Promise((resolve) =>
            request.signal?.addEventListener('abort', resolve),
          );
        },
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      // The terminal stop also ended the bootstrap's in-flight read: the
      // skeleton and the loading line must not outlive the verdict.
      //
      // 日本語
      // 終端停止は実行中だったブートストラップの読み取りも終わらせた。スケルトン表示や「読み込み中」表示が
      // 終端判定より長く残ってはならない。
      expect(latest?.loading).toBe(false);
      expect(calls).toBe(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_300);
      });
      expect(latest?.stoppedReason).toBeUndefined();
      expect(calls).toBe(1);
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】確定 404 と成功を交互に返すバックエンドで、re-arm の回数が MAX_SESSION_REARMS（3）で頭打ちになり、
  // 過去ログの読み直しが無限に繰り返されないことを検証する。
  it('bounds the session-leg re-arm count when the backend alternates definite and success', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let sessionCalls = 0;
      const provider = {
        // The bootstrap read of every run 404s (a stale replica behind
        // the balancer) while the poll read succeeds: the calls strictly
        // alternate bootstrap/poll, so odd calls are the bootstrap's.
        //
        // 日本語
        // 各実行のブートストラップ読み取りは 404 を返し（ロードバランサー配下の古いレプリカ）、ポーリングの読み取りは成功する。
        // 呼び出しはブートストラップとポーリングで厳密に交互になるので、奇数回目がブートストラップの呼び出し。
        getSession: vi.fn(() => {
          sessionCalls += 1;
          return sessionCalls % 2 === 1
            ? Promise.reject(
                Object.assign(new Error('session gone'), { status: 404 }),
              )
            : Promise.resolve({ sessionId: 'session-1' });
        }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents: vi.fn(),
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      // Stepped advances: each re-arm cascade (poll success → revision →
      // bootstrap) needs its own flush boundary, the pattern every
      // cascade-driving spec in this file follows.
      //
      // 日本語
      // 段階的に時間を進める: re-arm の連鎖（ポーリング成功 → revision 更新 → ブートストラップ）は
      // それぞれ独自のフラッシュ境界を必要とする。連鎖を駆動するこのファイルの全テストがこのパターンに従う。
      for (let step = 0; step < 4; step++)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_000);
        });
      // One initial run plus three bounded re-arms spend one transcript
      // read each. Unbounded, the loop would re-arm every rung-zero
      // cadence and spend ~10 here, with both ladders pinned at rung
      // zero forever.
      //
      // 日本語
      // 初回実行 1 回 + 上限付き re-arm 3 回で、過去ログ読み取りをそれぞれ 1 回ずつ使う。
      // 上限が無ければ最下段の間隔ごとに re-arm し、ここで約 10 回読み、両方のバックオフ段が永遠に 0 段目に張り付く。
      expect(provider.getTranscript).toHaveBeenCalledTimes(4);
      expect(provider.subscribeEvents).not.toHaveBeenCalled();
      // The bound is spent (t=12000): the standing terminal verdict must
      // survive the poll's successes inside the slowest rung — deleting
      // it would paint a healthy-looking empty session with no alert.
      //
      // 日本語
      // 上限を使い切った（t=12000）: 最も遅い段の間隔内では、既存の終端判定がポーリングの成功で消えてはならない。
      // 消すと、警告の無い健全そうな空セッションが表示されてしまう。
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('session');
      for (let step = 0; step < 6; step++)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_000);
        });
      expect(provider.getTranscript).toHaveBeenCalledTimes(4);
      expect(provider.subscribeEvents).not.toHaveBeenCalled();
      expect(latest?.stoppedReason).toBe('session gone');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】re-arm の上限を使い切った後でも、最も遅い段（30 秒）の間隔で再度 re-arm し、
  // 回復したバックエンドを手動リロード無しで拾えることを検証する。
  it('picks up a healed backend on the slowest rung once the re-arm bound is spent', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let sessionCalls = 0;
      let healed = false;
      const provider = {
        // The alternating backend of the spec above spends the bound by
        // t=12000 (re-arms at 3000, 6000 and 9000); then it heals for good.
        //
        // 日本語
        // 上のテストと同じ交互バックエンドは t=12000 までに上限を使い切り（re-arm は 3000, 6000, 9000）、その後は完全に回復する。
        getSession: vi.fn(() => {
          sessionCalls += 1;
          return !healed && sessionCalls % 2 === 1
            ? Promise.reject(
                Object.assign(new Error('session gone'), { status: 404 }),
              )
            : Promise.resolve({ sessionId: 'session-1' });
        }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents: vi.fn(async function* () {
          await new Promise((resolve) => setTimeout(resolve, 600_000));
          yield* [];
        }),
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      for (let step = 0; step < 4; step++)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_000);
        });
      expect(provider.getTranscript).toHaveBeenCalledTimes(4);
      expect(latest?.stoppedReason).toBe('session gone');
      healed = true;
      // Still inside the slowest rung after the last re-arm (t=36000):
      // the poll's successes neither re-arm nor delete the verdict.
      //
      // 日本語
      // 最後の re-arm（t=36000）後もまだ最も遅い段の間隔内: ポーリング成功は re-arm も判定の削除もしない。
      for (let step = 0; step < 8; step++)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_000);
        });
      expect(provider.getTranscript).toHaveBeenCalledTimes(4);
      expect(provider.subscribeEvents).not.toHaveBeenCalled();
      expect(latest?.stoppedReason).toBe('session gone');
      // The first poll success past the rung (t=39000) re-arms once more;
      // the healed bootstrap completes and the stream starts.
      //
      // 日本語
      // その段を越えた最初のポーリング成功（t=39000）でもう一度 re-arm する。回復したブートストラップが完了しストリームが始まる。
      for (let step = 0; step < 3; step++)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_000);
        });
      expect(provider.getTranscript).toHaveBeenCalledTimes(5);
      expect(provider.subscribeEvents).toHaveBeenCalledTimes(1);
      expect(latest?.stoppedReason).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】transcript leg の終端判定は、session leg の読み取り成功（概要ポーリング）では消えないことを検証する。
  // 概要の読み取りではイベントログの健全性を証明できないため。
  it('keeps a transcript-leg verdict while only session-leg reads succeed', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi
          .fn()
          .mockResolvedValueOnce(transcript(1))
          .mockRejectedValueOnce(
            Object.assign(new Error('history pruned'), { status: 404 }),
          )
          .mockResolvedValue(transcript(2)),
        subscribeEvents: vi.fn(async function* () {
          calls++;
          if (calls > 1) {
            await new Promise((resolve) => setTimeout(resolve, 120_000));
            return;
          }
          yield event(2);
          yield { ...event(2), type: 'stream_gap' };
        }),
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      expect(latest?.stoppedReason).toBe('history pruned');
      expect(latest?.stoppedLeg).toBe('transcript');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(provider.getSession.mock.calls.length).toBeGreaterThan(4);
      expect(latest?.stoppedReason).toBe('history pruned');
      expect(latest?.stoppedLeg).toBe('transcript');
      expect(latest?.loading).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】transcript の終端判定が、session leg の一時的な確定エラー（blip）とその回復を経ても残り続けることを検証する。
  it('keeps a transcript verdict standing through a session blip and its recovery', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      const getSession = vi
        .fn()
        .mockResolvedValueOnce({ sessionId: 'session-1' })
        .mockRejectedValueOnce(
          Object.assign(new Error('Not found'), { status: 404 }),
        )
        .mockResolvedValue({ sessionId: 'session-1' });
      const provider = {
        getSession,
        getTranscript: vi.fn(() =>
          Promise.reject(
            Object.assign(new Error('history pruned'), { status: 404 }),
          ),
        ),
        subscribeEvents: vi.fn(),
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('history pruned');
      expect(latest?.stoppedLeg).toBe('transcript');
      // The session leg's definite blip lands inside this window: it is
      // recorded on its own slot but never displaces the standing
      // transcript verdict...
      //
      // 日本語
      // session leg の確定的な一時エラーはこの時間帯に起きる。それは自分の枠に記録されるが、
      // 既存の transcript 終端判定を押しのけることはない…
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(latest?.stoppedReason).toBe('history pruned');
      expect(latest?.stoppedLeg).toBe('transcript');
      // No snapshot ever succeeded in this scenario, so the failure record
      // is the only writer that could have ended the bootstrap loading.
      //
      // 日本語
      // このシナリオではスナップショットが一度も成功していないので、ブートストラップの loading を終わらせ得たのは失敗記録の書き込みだけ。
      expect(latest?.loading).toBe(false);
      // ...and the verdict is still standing after the session leg heals
      // and the re-armed bootstrap keeps climbing the transcript ladder.
      //
      // 日本語
      // …そして session leg が回復し、re-arm されたブートストラップが transcript のバックオフ段を上り続けた後も、判定は残っている。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(getSession.mock.calls.length).toBeGreaterThan(3);
      expect(latest?.stoppedReason).toBe('history pruned');
      expect(latest?.stoppedLeg).toBe('transcript');
      expect(provider.subscribeEvents).not.toHaveBeenCalled();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】既存の transcript 終端判定は、後から来た session 終端判定より優先して表示されることを検証する。
  it('prefers the standing transcript verdict over a later session verdict', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      const getSession = vi
        .fn()
        .mockResolvedValueOnce({ sessionId: 'session-1' })
        .mockRejectedValue(
          Object.assign(new Error('Not found'), { status: 404 }),
        );
      const provider = {
        getSession,
        getTranscript: vi.fn(() =>
          Promise.reject(
            Object.assign(new Error('history pruned'), { status: 404 }),
          ),
        ),
        subscribeEvents: vi.fn(),
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('history pruned');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_100);
      });
      // The session leg has answered the same definite 404 for rungs in a
      // row now — recorded on its own slot — but the standing transcript
      // verdict of the more specific authority outranks it.
      //
      // 日本語
      // session leg は何段も続けて同じ確定 404 を返している（自分の枠に記録済み）が、
      // より具体的な権威である transcript の既存判定の方が優先される。
      expect(latest?.stoppedReason).toBe('history pruned');
      expect(latest?.stoppedLeg).toBe('transcript');
      expect(provider.subscribeEvents).not.toHaveBeenCalled();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】ストリームの確定応答（4xx）を終端判定として記録しつつ、バックオフの段に従って再購読を続けることを検証する。
  it('records a definite stream answer and keeps resubscribing behind its ladder', async () => {
    vi.useFakeTimers();
    try {
      const subscribeEvents = vi.fn(async function* () {
        yield event(1);
        throw Object.assign(new Error('session gone'), { status: 404 });
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      expect(subscribeEvents).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(subscribeEvents).toHaveBeenCalledTimes(2);
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(subscribeEvents.mock.calls.length).toBeGreaterThan(10);
      expect(subscribeEvents.mock.calls.length).toBeLessThanOrEqual(45);
      expect(latest?.stoppedReason).toBe('session gone');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ストリームの終端判定が、その後の一時的失敗で格下げ（transient に上書き）されないことを検証する。
  it('keeps a definite stream verdict standing through later transient failures', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* () {
        subscribeCalls += 1;
        yield event(1);
        if (subscribeCalls === 1)
          throw Object.assign(new Error('session gone'), { status: 404 });
        throw new TypeError('connection reset by peer');
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // Every later call is a weaker transient failure on the same leg: it
      // must not downgrade the standing terminal verdict.
      //
      // 日本語
      // 以降の呼び出しは同じ leg での、より弱い一時的失敗。既存の終端判定を格下げしてはならない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_000);
      });
      expect(subscribeCalls).toBeGreaterThan(2);
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      expect(latest?.error).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】同じ終端応答（404）が繰り返されたとき、新しい seq で記録し直す（re-stamp）と、それが「最新の記録」になって
  // より新しいストリームの一時的失敗の表示（error）を消してしまう。re-stamp しないことを検証する。
  it('does not re-stamp an identical terminal answer over a newer live record', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let getSessionCalls = 0;
      let subscribeCalls = 0;
      const provider = {
        getSession: vi.fn(() => {
          getSessionCalls += 1;
          return getSessionCalls === 1
            ? Promise.resolve({ sessionId: 'session-1' })
            : Promise.reject(
                Object.assign(new Error('session gone'), { status: 404 }),
              );
        }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        async *subscribeEvents(
          _sessionId: string,
          request: { signal?: AbortSignal },
        ) {
          subscribeCalls += 1;
          if (subscribeCalls === 1) {
            // A transient stream failure booked between the poll's two
            // identical terminal answers: it is the newest live record.
            //
            // 日本語
            // ポーリングの 2 回の同一終端応答の間に記録される、ストリームの一時的失敗。これが最新の生きた記録になる。
            await new Promise((resolve) => setTimeout(resolve, 3_500));
            throw Object.assign(new Error('Bad gateway'), { status: 502 });
          }
          await new Promise((resolve) =>
            request.signal?.addEventListener('abort', resolve),
          );
          yield* [];
        },
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      // The poll's first definite 404 (t=3000) stands on the session leg;
      // the stream's later transient (t=3500) is the newest live record
      // and owns the transient field.
      //
      // 日本語
      // ポーリングの最初の確定 404（t=3000）は session leg に残る。ストリームの後の一時的失敗（t=3500）が
      // 最新の生きた記録で、一時的エラーの欄（error）を占める。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_500);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('session');
      expect(latest?.error).toBe('Bad gateway');
      // The poll's next rung answers the identical 404 (t=8999):
      // re-stamping it with a fresh seq would make it the newest record
      // and blank the stream's live failure.
      //
      // 日本語
      // ポーリングの次の段で同じ 404 が返る（t=8999）。新しい seq で記録し直すとそれが最新の記録になり、
      // ストリームの生きた失敗の表示を消してしまう。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_600);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('session');
      expect(latest?.error).toBe('Bad gateway');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】ストリームの終端判定は、ストリームが新しいフレームを再び届けたら消える（retire）こと、
  // そして同じ試行やその後の試行が失敗しても判定が復活しないことを検証する。
  // 「proof-of-life（生存確認）point」は再接続から +3 秒の時点で、そこまで失敗しなければ成功の証拠とみなす仕組み。
  it('retires a definite stream verdict once the stream delivers again', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        if (subscribeCalls === 2) {
          // The new frame lands past the attempt's +3s proof-of-life
          // point, so the armed verdict capture is what the frame must
          // disarm…
          //
          // 日本語
          // 新しいフレームは試行の +3 秒の生存確認時点より後に届く。そのため、そのフレームが解除（disarm）すべきなのは
          // 「判定の退避（armed verdict capture）」である…
          await new Promise((resolve) => setTimeout(resolve, 3_500));
          yield event(2);
          // …and the same attempt then fails: the live frame already
          // refuted the verdict, so the failure must not resurrect it.
          //
          // 日本語
          // …そしてその同じ試行が失敗する。ライブのフレームが既に判定を反証しているので、この失敗で判定を復活させてはならない。
          await new Promise((resolve) => setTimeout(resolve, 500));
          throw new TypeError('connection reset by peer');
        }
        if (subscribeCalls === 3) {
          // The retired verdict's mirror is cleared: a later attempt that
          // parks past its own proof-of-life point and then fails must not
          // resurrect it either.
          //
          // 日本語
          // 消えた判定の同期コピー（mirror）もクリアされている。後の試行が自分の生存確認時点を越えて待機してから失敗しても、
          // 判定を復活させてはならない。
          await new Promise((resolve) => setTimeout(resolve, 4_000));
          throw new TypeError('second failure');
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // The reconnect delivers a genuinely new frame: the stream retires
      // its own verdict — no other leg's success was involved.
      //
      // 日本語
      // 再接続で本当に新しいフレームが届く。ストリームは自分自身の判定を消す — 他の leg の成功は関与していない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_600);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2]);
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.stoppedLeg).toBeUndefined();
      expect(latest?.error).toBeUndefined();
      // The delivering attempt then fails: the verdict stays retired.
      // フレームを届けた試行がその後失敗する: 判定は消えたまま。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.error).toBe('connection reset by peer');
      // A later attempt parks past its proof-of-life point and fails: the
      // retired verdict stays gone.
      //
      // 日本語
      // 後の試行が生存確認時点を越えて待機してから失敗する: 消えた判定は戻らない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_100);
      });
      expect(subscribeCalls).toBe(3);
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.error).toBe('second failure');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】履歴の再送（replay）だけでエラーの無い再接続が 3 秒続けば、ストリームの終端判定が期限切れになることを検証する。
  it('expires a terminal stream verdict on an error-free replay-only reconnect', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        // A live but idle session: the reconnect replays history only.
        // 生きているがアイドルなセッション: 再接続は履歴を再送するだけ。
        yield event(1);
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // The reconnect opens at t=3000 and stays error-free: three seconds
      // of proof-of-life expires the terminal verdict it contradicts.
      //
      // 日本語
      // 再接続は t=3000 に開きエラーなく続く。3 秒間の生存確認で、それと矛盾する終端判定が期限切れになる。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_100);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.stoppedLeg).toBeUndefined();
      expect(latest?.error).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】エラー無しで正常にクローズ（clean close）した再接続も、ストリーム leg 自身の成功の証拠として終端判定を消すことを検証する。
  it('expires a terminal stream verdict on an error-free clean close', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        if (subscribeCalls === 2) {
          // Replays history and closes without an error.
          // 履歴を再送して、エラー無しでクローズする。
          yield event(1);
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // The reconnect at t=3000 closes cleanly carrying nothing new: an
      // error-free answer is the leg's own success evidence. The third
      // attempt and its proof-of-life land outside this window — only the
      // clean close could have cleared the verdict.
      //
      // 日本語
      // t=3000 の再接続は新しいものを何も運ばずに正常クローズする。エラーの無い応答はその leg 自身の成功の証拠。
      // 3 回目の試行とその生存確認はこの時間窓の外にあるので、判定を消せたのは正常クローズだけ。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.stoppedLeg).toBeUndefined();
      expect(latest?.error).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】再同期は応答するがカーソルが進まない場合、最初の停滞（stall）で終端判定は期限切れになり、
  // 3 回連続の停滞の後は停滞警告が表示されることを検証する。
  it('expires a terminal stream verdict when resyncs answer but never advance the cursor', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* () {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        yield { ...event(1), type: 'stream_gap' };
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // Every resync answers with the same head: the stream leg keeps
      // answering, so its terminal verdict expires on the first stall, and
      // after three consecutive stalls the stall warning is what stands.
      //
      // 日本語
      // どの再同期も同じ先頭（head）を返す: ストリーム leg は応答し続けているので、終端判定は最初の停滞で期限切れになり、
      // 3 回連続で停滞した後は停滞警告が表示される。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_100);
      });
      expect(subscribeCalls).toBeGreaterThanOrEqual(4);
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.stoppedLeg).toBeUndefined();
      expect(latest?.error).toMatch(/not advancing/);
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】生存確認時点を過ぎてから失敗した再接続では、一時的に期限切れにした終端判定を元に戻す（restore）ことを検証する。
  // 失敗する試行は、タイマーが成功とみなした証拠ではなかったため。
  it('restores a terminal stream verdict when a reconnect fails past the proof-of-life point', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* () {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        // A slow failure: the attempt stays in flight past the
        // proof-of-life point before rejecting.
        //
        // 日本語
        // 遅い失敗: 試行は生存確認時点を越えて実行中のまま、その後 reject する。
        await new Promise((resolve) => setTimeout(resolve, 4_000));
        throw new TypeError('connection reset by peer');
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // Attempt 2 opens at t=3000 and rejects at t=7000 — past the +3s
      // proof-of-life point. A failing attempt is not the success evidence
      // the timer credited: the verdict still stands mid-attempt…
      //
      // 日本語
      // 試行 2 は t=3000 に開き t=7000 に reject する（+3 秒の生存確認時点の後）。失敗する試行はタイマーが成功とみなした
      // 証拠ではない。試行の途中でも判定はまだ残っている…
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_500);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // …and is restored the moment the slow failure lands, without the
      // weaker transient message taking its place.
      //
      // 日本語
      // …そして遅い失敗が届いた瞬間に判定が復元される。より弱い一時的失敗のメッセージが代わりに表示されることはない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      expect(latest?.error).toBeUndefined();
      // The next slow failure re-proves it.
      // 次の遅い失敗でも再び判定が裏付けられる。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_000);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】接続は開いたまま何も応答しない（ブラックホール化した）再接続では、時間経過だけを成功の証拠とせず、
  // 終端判定が残り続けることを検証する。
  it('keeps a terminal stream verdict standing through an unanswered reconnect', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        // An open-but-silent connection: it never yields, throws, or
        // returns — a proxy black-holing the response body.
        //
        // 日本語
        // 開いているが無言の接続: yield も throw も return もしない — プロキシがレスポンス本文を握りつぶしている状態。
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // Attempt 2 opens at t=3000 and stays open past the +3s
      // proof-of-life point without ever answering: wall time alone is
      // not the leg's success evidence, so the verdict stands.
      //
      // 日本語
      // 試行 2 は t=3000 に開き、一度も応答せずに +3 秒の生存確認時点を越えて開いたまま。
      // 経過時間だけでは leg の成功の証拠にならないので、判定は残る。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_100);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      expect(latest?.error).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】エラーの無いアイドルな再接続（履歴の再送のみ）は、一時的失敗の記録も期限切れにすることを検証する。
  it('expires a transient stream failure on an error-free idle reconnect', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1)
          throw Object.assign(new Error('upstream unavailable'), {
            status: 502,
          });
        // A live but idle session: the reconnect replays history only.
        // 生きているがアイドルなセッション: 再接続は履歴を再送するだけ。
        yield event(1);
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBe('upstream unavailable');
      // The reconnect opens at t=3000 and stays error-free: three seconds
      // of proof-of-life expires the transient record it contradicts.
      //
      // 日本語
      // 再接続は t=3000 に開きエラーなく続く。3 秒間の生存確認で、それと矛盾する一時的失敗の記録が期限切れになる。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_100);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.error).toBeUndefined();
      expect(latest?.stoppedReason).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】無応答の再接続では、一時的失敗の記録も消えずに残ることを検証する。
  it('keeps a transient stream failure standing through an unanswered reconnect', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1)
          throw Object.assign(new Error('upstream unavailable'), {
            status: 502,
          });
        yield* [];
        // An open-but-silent connection: no frame ever arrives and the
        // attempt neither throws nor returns — a proxy black-holing the
        // response body.
        //
        // 日本語
        // 開いているが無言の接続: フレームは一切届かず、試行は throw も return もしない — プロキシがレスポンス本文を握りつぶしている状態。
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBe('upstream unavailable');
      // Attempt 2 opens at t=3000 and stays open past the +3s
      // proof-of-life point without ever answering: the transient record
      // it never contradicted stays standing.
      //
      // 日本語
      // 試行 2 は t=3000 に開き、一度も応答せずに +3 秒の生存確認時点を越えて開いたまま。
      // それが一度も反証しなかった一時的失敗の記録は残る。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_100);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.error).toBe('upstream unavailable');
      expect(latest?.stoppedReason).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】アイドルな再接続でも、生存確認時点の後に keep-alive（ハートビート、onAlive コールバック）が届けば、
  // それを応答とみなして終端判定を期限切れにすることを検証する。
  it('expires a terminal stream verdict when a keep-alive answers an idle reconnect past the proof-of-life point', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal; onAlive?: () => void },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        // A live but idle Session: the reconnect delivers no frame at
        // all, only heartbeat comments, which the client reports through
        // onAlive. The keep-alive lands past the +3s proof-of-life point.
        //
        // 日本語
        // 生きているがアイドルなセッション: 再接続はフレームを一切届けず、ハートビートのコメント行だけが届き、
        // クライアントはそれを onAlive で通知する。keep-alive は +3 秒の生存確認時点の後に届く。
        await new Promise((resolve) => setTimeout(resolve, 4_000));
        request.onAlive?.();
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // Attempt 2 opens at t=3000; its proof-of-life point passes at
      // t=6000 with nothing delivered yet, so the verdict still stands…
      //
      // 日本語
      // 試行 2 は t=3000 に開く。生存確認時点 t=6000 の時点では何も届いていないので、判定はまだ残る…
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_100);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // …and the keep-alive landing at t=7000 is the attempt answering:
      // it lands the expiry the proof-of-life point was holding.
      //
      // 日本語
      // …そして t=7000 に届く keep-alive が試行の応答となり、生存確認時点が保留していた期限切れを確定させる。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.stoppedLeg).toBeUndefined();
      expect(latest?.error).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】生存確認時点の後に届いた再送（replay）フレームも、重複として捨てられるにもかかわらず試行の応答とみなされ、
  // 終端判定を期限切れにすることを検証する。
  it('expires a terminal stream verdict when a replayed frame lands past the proof-of-life point', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        // The reconnect answers late: the server replays the tail from
        // lastEventId after a slow accept, so the first frame lands past
        // the +3s proof-of-life point — and it is a replay, which the
        // replay guard then swallows. The idle Session stays open after.
        //
        // 日本語
        // 再接続の応答が遅い: サーバーは遅い受け付けの後に lastEventId から末尾を再送するので、最初のフレームは
        // +3 秒の生存確認時点の後に届く。それは再送なので再送ガード（replay guard）が捨てる。その後アイドルなセッションは開いたまま。
        await new Promise((resolve) => setTimeout(resolve, 4_000));
        yield event(1);
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // Attempt 2 opens at t=3000; its proof-of-life point passes at
      // t=6000 with nothing delivered yet, so the verdict still stands…
      //
      // 日本語
      // 試行 2 は t=3000 に開く。生存確認時点 t=6000 の時点では何も届いていないので、判定はまだ残る…
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_100);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // …and the replayed frame landing at t=7000 is the attempt
      // answering: it lands the expiry the point was holding, even though
      // the replay guard swallows the frame itself.
      //
      // 日本語
      // …そして t=7000 に届く再送フレームが試行の応答となり、生存確認時点が保留していた期限切れを確定させる。
      // フレーム自体は再送ガードが捨てるにもかかわらず。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.stoppedLeg).toBeUndefined();
      expect(latest?.error).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】1707 行目のテストの一時的失敗版。keep-alive が生存確認時点の後に届けば一時的失敗の記録も期限切れになる。
  it('expires a transient stream failure when a keep-alive answers an idle reconnect past the proof-of-life point', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal; onAlive?: () => void },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1)
          throw Object.assign(new Error('upstream unavailable'), {
            status: 502,
          });
        yield* [];
        // A live but idle Session: the reconnect delivers no frame at
        // all, only heartbeat comments, which the client reports through
        // onAlive. The keep-alive lands past the +3s proof-of-life point.
        //
        // 日本語
        // 生きているがアイドルなセッション: 再接続はフレームを一切届けず、ハートビートのコメント行だけが届き、
        // クライアントはそれを onAlive で通知する。keep-alive は +3 秒の生存確認時点の後に届く。
        await new Promise((resolve) => setTimeout(resolve, 4_000));
        request.onAlive?.();
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBe('upstream unavailable');
      // Attempt 2 opens at t=3000; its proof-of-life point passes at
      // t=6000 with nothing delivered yet, so the record still stands…
      //
      // 日本語
      // 試行 2 は t=3000 に開く。生存確認時点 t=6000 の時点では何も届いていないので、記録はまだ残る…
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_100);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.error).toBe('upstream unavailable');
      // …and the keep-alive landing at t=7000 is the attempt answering:
      // it lands the expiry the proof-of-life point was holding.
      //
      // 日本語
      // …そして t=7000 に届く keep-alive が試行の応答となり、生存確認時点が保留していた期限切れを確定させる。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(latest?.error).toBeUndefined();
      expect(latest?.stoppedReason).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】keep-alive で期限切れになった判定は、その keep-alive が「生きている」と証明した接続が後で切れても復元しないことを検証する。
  it('does not restore a keep-alive-expired verdict when the certified connection later drops', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal; onAlive?: () => void },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        if (subscribeCalls === 2) {
          // A live but idle Session: no frame ever arrives, only heartbeat
          // comments. The keep-alive lands past the +3s proof-of-life
          // point…
          //
          // 日本語
          // 生きているがアイドルなセッション: フレームは届かず、ハートビートのコメント行だけ。keep-alive は +3 秒の生存確認時点の後に届く…
          await new Promise((resolve) => setTimeout(resolve, 4_000));
          request.onAlive?.();
          // …and the connection it certified then drops with a network
          // error (a server deploy, a load-balancer drain).
          //
          // 日本語
          // …そしてそれが証明した接続が、その後ネットワークエラーで切れる（サーバーのデプロイ、ロードバランサーのドレインなど）。
          await new Promise((resolve) => setTimeout(resolve, 61_000));
          throw new TypeError('network error');
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // Attempt 2 opens at t=3000; the keep-alive lands at t=7000 and
      // expires the verdict it refutes.
      //
      // 日本語
      // 試行 2 は t=3000 に開き、t=7000 に keep-alive が届いて、それが反証する判定を期限切れにする。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_100);
      });
      expect(latest?.stoppedReason).toBeUndefined();
      // The certified connection drops at t=68000: the failure is the
      // transient network error, never the verdict the keep-alive already
      // refuted.
      //
      // 日本語
      // 証明済みの接続が t=68000 に切れる: 失敗は一時的なネットワークエラーとして記録され、keep-alive が既に反証した判定には戻らない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(61_000);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.stoppedLeg).toBeUndefined();
      expect(latest?.error).toBe('network error');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】退避済み（armed）の判定は、ハートビートで接続が証明された時点で解除され、後の切断で復元されないことを検証する。
  it('does not restore an armed verdict once a heartbeat certifies the connection', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal; onAlive?: () => void },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        if (subscribeCalls === 2) {
          // A replayed tail frame lands inside the proof-of-life window…
          // 再送された末尾フレームが生存確認の時間窓内に届く…
          await new Promise((resolve) => setTimeout(resolve, 500));
          yield event(1);
          // …so the +3s point arms the verdict capture; the keep-alive
          // that then certifies the connection must disarm it.
          //
          // 日本語
          // …なので +3 秒の時点で判定の退避（capture）が有効になる。その後接続を証明する keep-alive がそれを解除しなければならない。
          await new Promise((resolve) => setTimeout(resolve, 3_500));
          request.onAlive?.();
          // The certified connection later drops with a network error.
          // 証明済みの接続が後でネットワークエラーで切れる。
          await new Promise((resolve) => setTimeout(resolve, 61_000));
          throw new TypeError('network error');
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // Attempt 2 opens at t=3000, replays the tail at t=3500, and its
      // proof-of-life point at t=6000 expires the armed verdict; the
      // keep-alive lands at t=7000.
      //
      // 日本語
      // 試行 2 は t=3000 に開き、t=3500 に末尾を再送し、t=6000 の生存確認時点で退避済みの判定を期限切れにする。keep-alive は t=7000 に届く。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_100);
      });
      expect(latest?.stoppedReason).toBeUndefined();
      // The certified connection drops at t=68000: the failure is the
      // transient network error, never the verdict the point expired.
      //
      // 日本語
      // 証明済みの接続が t=68000 に切れる: 失敗は一時的なネットワークエラーとして記録され、生存確認時点で期限切れにした判定には戻らない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(61_000);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.stoppedLeg).toBeUndefined();
      expect(latest?.error).toBe('network error');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】生存確認時点の後に届いた遅い再送が期限切れを確定させた場合も、後の切断で判定を復元しないことを検証する。
  it('does not restore an armed verdict once a late replay lands the expiry', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        if (subscribeCalls === 2) {
          // A replayed tail frame lands inside the proof-of-life window,
          // so the +3s point arms the verdict capture…
          //
          // 日本語
          // 再送された末尾フレームが生存確認の時間窓内に届くので、+3 秒の時点で判定の退避が有効になる…
          await new Promise((resolve) => setTimeout(resolve, 500));
          yield event(1);
          // …and the next replay lands past the point: the expiry it
          // lands is never restored by this connection's later drop.
          //
          // 日本語
          // …そして次の再送が時点の後に届く。それが確定させた期限切れは、この接続の後の切断で復元されることはない。
          await new Promise((resolve) => setTimeout(resolve, 3_500));
          yield event(1);
          await new Promise((resolve) => setTimeout(resolve, 61_000));
          throw new TypeError('network error');
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // Attempt 2 opens at t=3000, replays at t=3500, and its
      // proof-of-life point at t=6000 expires the armed verdict; the
      // second replay lands past the point at t=7000.
      //
      // 日本語
      // 試行 2 は t=3000 に開き、t=3500 に再送し、t=6000 の生存確認時点で退避済みの判定を期限切れにする。
      // 2 回目の再送は時点の後の t=7000 に届く。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_100);
      });
      expect(latest?.stoppedReason).toBeUndefined();
      // The connection drops at t=68000: the failure is the transient
      // network error, never the verdict the late replay expired.
      //
      // 日本語
      // 接続は t=68000 に切れる: 失敗は一時的なネットワークエラーとして記録され、遅い再送が期限切れにした判定には戻らない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(61_000);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.stoppedLeg).toBeUndefined();
      expect(latest?.error).toBe('network error');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】再送のみの再接続が生存確認時点の後に失敗した場合は、判定を復元することを検証する（再送は生存の証拠ではないため）。
  it('restores a terminal stream verdict when a replay-only reconnect fails past the proof-of-life point', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        if (subscribeCalls === 2) {
          // A replay is old data, not proof of life: it arms the expiry
          // the proof-of-life point lands, and the slow failure that
          // follows restores the verdict that expiry removed.
          //
          // 日本語
          // 再送は古いデータであって生存の証拠ではない: 生存確認時点で確定する期限切れを準備（arm）するだけで、
          // その後の遅い失敗は、その期限切れで消えた判定を復元する。
          yield event(1);
          await new Promise((resolve) => setTimeout(resolve, 4_000));
          throw new TypeError('connection reset by peer');
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // Attempt 2 opens at t=3000 and replays history; at its t=6000
      // proof-of-life point the verdict expires on that answer.
      //
      // 日本語
      // 試行 2 は t=3000 に開き履歴を再送する。t=6000 の生存確認時点で、その応答に基づき判定が期限切れになる。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_100);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.stoppedReason).toBeUndefined();
      // The attempt then fails at t=7000: the expiry it landed was not
      // the error-free success it credited, so the verdict is restored
      // and the weaker transient cannot take its place.
      //
      // 日本語
      // その後試行は t=7000 に失敗する: 確定した期限切れは、根拠としたエラー無しの成功ではなかったので、判定が復元され、
      // より弱い一時的失敗が代わりに表示されることはない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      expect(latest?.error).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】無言の再接続が生存確認時点の後に失敗しても、既存の終端判定を新しい seq で記録し直さない（元の seq を保つ）ことを検証する。
  // re-stamp すると、より新しいページング失敗の表示を抑えてしまうため。
  it('does not re-stamp a standing verdict when a silent reconnect fails past the proof-of-life point', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        if (subscribeCalls === 2) {
          // Opens and stays silent — no frame, no heartbeat — past the
          // proof-of-life point, then fails. Nothing was expired, so
          // there is nothing to restore.
          //
          // 日本語
          // 開いた後、生存確認時点を越えて無言のまま（フレームもハートビートも無い）失敗する。何も期限切れにしていないので、復元するものも無い。
          await new Promise((resolve) => setTimeout(resolve, 4_000));
          throw new TypeError('connection reset by peer');
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(
          (_sessionId, request) =>
            request.before === 'cursor-2'
              ? Promise.reject(new Error('page failed'))
              : Promise.resolve({
                  events: [event(1)],
                  lastEventId: 1,
                  olderCursor: 'cursor-2',
                }),
        ),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // The failed older-page click books the transcript leg's record:
      // between live records it is the newest and wins the field.
      //
      // 日本語
      // 失敗した「古いページ読み込み」クリックが transcript leg の記録を作る。生きた記録の中では最新なので、エラー欄を占める。
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBe('page failed');
      // Attempt 2 opens at t=3000, passes its proof-of-life point silent
      // at t=6000 and throws at t=7000. A re-stamped verdict would carry
      // a fresh seq and suppress the paging record; the terminal verdict
      // must instead keep its original seq and leave the field alone.
      //
      // 日本語
      // 試行 2 は t=3000 に開き、t=6000 の生存確認時点を無言で越え、t=7000 に throw する。判定を記録し直すと新しい seq を持ち、
      // ページングの記録を隠してしまう。終端判定は元の seq を保ち、エラー欄には触れてはならない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_100);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      expect(latest?.error).toBe('page failed');
      expect(latest?.olderCursor).toBe('cursor-2');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】ハートビートで証明されたのはその試行だけであり、後の無言の再接続はその証明を引き継がないことを検証する。
  it("keeps a heartbeat-certified attempt's failure standing through a silent reconnect", async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal; onAlive?: () => void },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        if (subscribeCalls === 2) {
          // A heartbeat past the proof-of-life point certifies the
          // connection: the verdict expires on it, and the drop that
          // follows books its own transient record.
          //
          // 日本語
          // 生存確認時点の後のハートビートが接続を証明する。判定はそれで期限切れになり、続く切断は自分の一時的失敗の記録を作る。
          await new Promise((resolve) => setTimeout(resolve, 4_000));
          request.onAlive?.();
          throw new TypeError('network error');
        }
        // A silent reconnect: no frame, no heartbeat. It must not inherit
        // the previous attempt's heartbeat.
        //
        // 日本語
        // 無言の再接続: フレームもハートビートも無い。前の試行のハートビートを引き継いではならない。
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      // Attempt 2 opens at t=3000; its heartbeat lands at t=7000 and
      // expires the verdict, then the drop books the network error.
      //
      // 日本語
      // 試行 2 は t=3000 に開き、t=7000 にハートビートが届いて判定を期限切れにし、その後の切断がネットワークエラーを記録する。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_100);
      });
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.error).toBe('network error');
      // Attempt 3 opens at t=10000 and stays silent: past its t=13000
      // proof-of-life point the record attempt 2 left still stands — the
      // heartbeat certified attempt 2 only, not every later attempt.
      //
      // 日本語
      // 試行 3 は t=10000 に開き無言のまま。t=13000 の生存確認時点を過ぎても、試行 2 が残した記録は残る —
      // ハートビートが証明したのは試行 2 だけで、以降のすべての試行ではない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_200);
      });
      expect(subscribeCalls).toBe(3);
      expect(latest?.error).toBe('network error');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】再接続が確立（ヘッダー受信）してアイドルになれば、一時的失敗の記録は確立時点で消えることを検証する。
  it('expires a transient stream failure once the reconnect establishes and idles', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal; onEstablished?: () => void },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) throw new TypeError('Failed to fetch');
        // Headers land but the body stays silent — a proxy holding the
        // connection open without delivering.
        //
        // 日本語
        // ヘッダーは届くが本文は無言のまま — プロキシが何も届けずに接続を開き続けている状態。
        request.onEstablished?.();
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBe('Failed to fetch');
      // The reconnect opens and establishes at t=3000: establishment
      // certifies the connection, so the dropped attempt's failure ends
      // there — no delivered frame or heartbeat ever comes.
      //
      // 日本語
      // 再接続は t=3000 に開いて確立する。確立が接続を証明するので、切断された試行の失敗はそこで終わる — フレームやハートビートは一度も来ない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.error).toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.error).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】確立してアイドルな再接続でも、終端判定は消えないことを検証する（確立が解除するのは一時的記録だけ）。
  it('keeps a terminal stream verdict standing when the reconnect establishes and idles', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal; onEstablished?: () => void },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        request.onEstablished?.();
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // Establishment releases only transient records: headers landing
      // say nothing against a terminal verdict, so it stands.
      //
      // 日本語
      // 確立が解除するのは一時的記録だけ: ヘッダーが届いたことは終端判定に反する証拠にならないので、判定は残る。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_100);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      expect(latest?.error).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】確立してアイドルな再接続でも停滞警告は消えないことを検証する（停滞を消せるのはストリームの前進だけ）。
  it('keeps the stall alert standing when a reconnect establishes and idles', async () => {
    vi.useFakeTimers();
    let subscribeCalls = 0;
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      // The head never advances, so every resync counts toward a stall.
      // 先頭（head）が進まないので、どの再同期も停滞としてカウントされる。
      getTranscript: vi.fn().mockResolvedValue(transcript(1)),
      async *subscribeEvents(
        _sessionId: string,
        request: { signal?: AbortSignal; onEstablished?: () => void },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls <= 3) {
          yield { ...event(1), type: 'stream_gap' };
          return;
        }
        // The next reconnect establishes and then idles: headers landing
        // do not refute a stall — only an advancing stream does.
        //
        // 日本語
        // 次の再接続は確立してアイドルになる。ヘッダーの到着は停滞を反証しない — 反証できるのは前進するストリームだけ。
        request.onEstablished?.();
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    expect(latest?.error).toMatch(/not advancing/);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    expect(subscribeCalls).toBe(4);
    expect(latest?.error).toMatch(/not advancing/);
    vi.useRealTimers();
  });

  // 【補足】stream_gap 再同期で概要の読み取りが成功すれば、それは session leg 自身の成功の証拠であり、
  // transcript の読み取りが失敗していても session leg の終端判定を消すことを検証する。
  it('retires a standing session-leg verdict when a gap resync reads the session successfully', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let deliverGap!: () => void;
      const gapGate = new Promise<void>((resolve) => {
        deliverGap = resolve;
      });
      let subscribeCalls = 0;
      const provider = {
        getSession: vi
          .fn()
          .mockResolvedValueOnce({ sessionId: 'session-1' })
          .mockRejectedValueOnce(
            Object.assign(new Error('session gone'), { status: 404 }),
          )
          .mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi
          .fn<ManagedAgentProvider['getTranscript']>()
          .mockResolvedValueOnce(transcript(1))
          .mockRejectedValueOnce(new Error('History unavailable')),
        async *subscribeEvents(
          _sessionId: string,
          request: { lastEventId?: number; signal?: AbortSignal },
        ) {
          subscribeCalls += 1;
          if (subscribeCalls === 1) {
            yield event(2);
            await gapGate;
            yield { ...event(2), type: 'stream_gap' };
            return;
          }
          await new Promise((resolve) =>
            request.signal?.addEventListener('abort', resolve),
          );
        },
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2]);
      // The poll books its terminal session-leg verdict at t=3000.
      // ポーリングが t=3000 に session leg の終端判定を記録する。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('session');
      // The gap resync's session read fulfils while its transcript read
      // rejects: the fulfilled read is the session leg's own success
      // evidence, so the verdict leaves with the resync — a full poll
      // rung (5999ms with the jitter pinned up) before the poller could
      // retire it. The transcript leg is classified from its own
      // rejection, not the session leg from it.
      //
      // 日本語
      // gap 再同期の session 読み取りは成功し、transcript 読み取りは reject する。成功した読み取りは session leg 自身の成功の証拠なので、
      // 判定は再同期とともに消える — ポーラーが消せるより丸 1 段（ジッターを上限側に固定して 5999ms）早く。
      // transcript leg は自分の reject から分類され、session leg がそれに引きずられることはない。
      await act(async () => {
        deliverGap();
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.stoppedLeg).toBeUndefined();
      expect(latest?.error).toBe('History unavailable');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】生存確認時点より前に keep-alive が届いた場合は即座に期限切れにせず、時点（+3 秒）のタイマーで期限切れを確定させることを検証する。
  it('expires a terminal stream verdict at the proof-of-life point when a keep-alive lands before it', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal; onAlive?: () => void },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          yield event(1);
          throw Object.assign(new Error('session gone'), { status: 404 });
        }
        if (subscribeCalls === 2) {
          // A low-latency server's first keep-alive can land before the
          // +3s proof-of-life point: it arms the timer's expiry rather
          // than expiring early itself…
          //
          // 日本語
          // 低遅延なサーバーの最初の keep-alive は +3 秒の生存確認時点より前に届くことがある。それ自体で早期に期限切れにせず、タイマーの期限切れを準備する…
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          request.onAlive?.();
          // …and the connection it certified later drops.
          // …そしてそれが証明した接続が後で切れる。
          await new Promise((resolve) => setTimeout(resolve, 6_000));
          throw new TypeError('network error');
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // Attempt 2 opens at t=3000; the keep-alive lands at t=4000, before
      // the proof-of-life point, so the verdict still stands…
      //
      // 日本語
      // 試行 2 は t=3000 に開き、keep-alive は生存確認時点より前の t=4000 に届くので、判定はまだ残る…
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_500);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('stream');
      // …and the timer lands the expiry at t=6000 on the heartbeat's
      // answer.
      //
      // 日本語
      // …そしてタイマーが t=6000 に、ハートビートの応答に基づいて期限切れを確定させる。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.stoppedLeg).toBeUndefined();
      expect(latest?.error).toBeUndefined();
      // The certified connection drops at t=10000: the failure is the
      // transient network error, never the expired verdict.
      //
      // 日本語
      // 証明済みの接続が t=10000 に切れる: 失敗は一時的なネットワークエラーとして記録され、期限切れにした判定には戻らない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.error).toBe('network error');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】ハートビートだけ届いてすぐ失敗する試行が続く場合、再接続のバックオフ段は上がり続けることを検証する
  // （段のリセットはフレームを届けた試行だけが対象）。
  it('keeps climbing the reconnect ladder when heartbeat-only attempts keep failing fast', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      const opens: number[] = [];
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal; onAlive?: () => void },
      ) {
        opens.push(Date.now());
        // A gateway that accepts the connection, forwards one heartbeat,
        // then resets inside the proof-of-life window.
        //
        // 日本語
        // 接続を受け付け、ハートビートを 1 つ転送し、生存確認の時間窓内でリセットするゲートウェイ。
        yield* [];
        await new Promise((resolve) => setTimeout(resolve, 500));
        request.onAlive?.();
        await new Promise((resolve) => setTimeout(resolve, 500));
        throw new TypeError('connection reset by peer');
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      // Every attempt heartbeats but none delivers a frame: the ladder
      // must keep climbing — the floor is for attempts that delivered.
      //
      // 日本語
      // どの試行もハートビートは送るがフレームは届けない: 段は上がり続けなければならない — 最下段に戻すのは届けた試行だけ。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      const first = opens[0] ?? 0;
      expect(opens.map((opened) => opened - first)).toEqual([0, 4_000, 10_999]);
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】進まないままアイドルな接続では停滞警告が残ることを検証する。
  it('keeps the stall warning through an idle connection that never advances', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls <= 3) {
          yield { ...event(1), type: 'stream_gap' };
          return;
        }
        // The reconnect then parks idle and error-free, so the
        // proof-of-life point passes with the connection open.
        //
        // 日本語
        // その後の再接続はエラー無しでアイドルに待機するので、接続が開いたまま生存確認時点が過ぎる。
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      // Three resyncs answer without advancing the cursor: the stall
      // warning surfaces.
      //
      // 日本語
      // 3 回の再同期がカーソルを進めずに応答する: 停滞警告が表示される。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_100);
      });
      expect(subscribeCalls).toBe(4);
      expect(latest?.error).toMatch(/not advancing/);
      // The idle error-free reconnect must not expire it: the stream still
      // has not advanced, so the condition the warning describes holds.
      //
      // 日本語
      // アイドルでエラー無しの再接続は警告を期限切れにしてはならない: ストリームはまだ進んでおらず、警告が表す状態が続いているため。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_100);
      });
      expect(latest?.error).toMatch(/not advancing/);
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】概要ポーリングが健全でも、ストリームの失敗表示は消えないことを検証する（ポーリング成功が消せるのは自分の leg だけ）。
  it('keeps a stream failure visible while the summary poll is healthy', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let subscribeCalls = 0;
      const subscribeEvents = vi.fn(async function* () {
        subscribeCalls += 1;
        // The stream keeps failing: no answer ever credits the leg, so its
        // record can leave only through the poll — which must not happen.
        //
        // 日本語
        // ストリームは失敗し続ける: どの応答も leg を成功とみなさないので、記録が消える道はポーリング経由しか無い — それは起きてはならない。
        yield* [];
        throw Object.assign(new Error('server busy'), { status: 500 });
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBe('server busy');
      expect(latest?.stoppedReason).toBeUndefined();
      // Two healthy poll successes inside this window retire only their
      // own leg: the stream's transient record must still be standing.
      //
      // 日本語
      // この時間窓内の 2 回の健全なポーリング成功は自分の leg だけを消す。ストリームの一時的記録はまだ残っていなければならない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(provider.getSession.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(subscribeCalls).toBe(2);
      expect(latest?.error).toBe('server busy');
      expect(latest?.stoppedReason).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】401（資格情報の期限切れ）は終端扱いにせず、次の試行で資格情報を取り直してリトライすることを検証する。
  it('retries an expired credential instead of going terminal', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        async *subscribeEvents(
          _sessionId: string,
          request: { lastEventId?: number; signal?: AbortSignal },
        ) {
          calls++;
          if (calls === 1) {
            yield event(1);
            throw Object.assign(new Error('Unauthorized'), { status: 401 });
          }
          yield event(2);
          await new Promise((resolve) =>
            request.signal?.addEventListener('abort', resolve),
          );
        },
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      expect(calls).toBe(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(calls).toBe(2);
      expect(latest?.stoppedReason).toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】transcript leg だけが確定 404（履歴の削除）の場合はブートストラップを終わらせずリトライを続け、
  // 後で回復すればストリームも始まることを検証する。
  it('keeps bootstrapping when only the transcript leg is definitively gone', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi
          .fn()
          .mockRejectedValueOnce(
            Object.assign(new Error('history pruned'), { status: 404 }),
          )
          .mockResolvedValue(transcript(1)),
        async *subscribeEvents(
          _sessionId: string,
          request: { lastEventId?: number; signal?: AbortSignal },
        ) {
          calls++;
          yield event(2);
          await new Promise((resolve) =>
            request.signal?.addEventListener('abort', resolve),
          );
        },
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      expect(latest?.stoppedReason).toBe('history pruned');
      expect(calls).toBe(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(calls).toBe(1);
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】両 leg が 404 のとき、結果の到着順に関係なく session leg の応答がブートストラップの終了を決めることを検証する。
  it('gives the session leg the bootstrap decision regardless of settle order', async () => {
    vi.useFakeTimers();
    try {
      const provider = {
        getSession: vi.fn(
          () =>
            new Promise((_resolve, reject) =>
              setTimeout(
                () =>
                  reject(
                    Object.assign(new Error('session gone'), { status: 404 }),
                  ),
                30,
              ),
            ),
        ),
        getTranscript: vi.fn(() =>
          Promise.reject(
            Object.assign(new Error('history pruned'), { status: 404 }),
          ),
        ),
        subscribeEvents: vi.fn(),
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(provider.getTranscript).toHaveBeenCalledTimes(1);
      expect(latest?.stoppedReason).toBe('session gone');
      expect(latest?.stoppedLeg).toBe('session');
      expect(provider.subscribeEvents).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】両方のブートストラップ読み取りが reject し、session は一時的、transcript は確定 404 の場合に、
  // transcript の終端判定（stoppedReason）と session の一時的エラー（error）が並んで表示され、ブートストラップは再試行を続けることを検証する。
  it('records a definite transcript answer when both bootstrap reads reject and the session blip is transient', async () => {
    vi.useFakeTimers();
    try {
      const provider = {
        // A retryable session answer (no status): the bootstrap retries.
        // リトライ可能な session 応答（status 無し）: ブートストラップはリトライする。
        getSession: vi.fn(() => Promise.reject(new Error('server busy'))),
        // A definite transcript answer: the history was pruned.
        // 確定的な transcript 応答: 履歴が削除（prune）された。
        getTranscript: vi.fn(() =>
          Promise.reject(
            Object.assign(new Error('history pruned'), { status: 404 }),
          ),
        ),
        subscribeEvents: vi.fn(),
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      // The transcript leg's own definite answer survives the session
      // error's throw…
      //
      // 日本語
      // transcript leg 自身の確定応答は、session エラーの throw を経ても残る…
      expect(latest?.stoppedReason).toBe('history pruned');
      expect(latest?.stoppedLeg).toBe('transcript');
      // …while the session leg's transient shows beside it…
      // …一方で session leg の一時的エラーはその横に表示される…
      expect(latest?.error).toBe('server busy');
      // …and the bootstrap keeps retrying: neither the transient session
      // blip nor the definite transcript answer ends it. The transcript
      // read is the bootstrap's own: only it proves the loop re-ran (the
      // poll shares getSession).
      //
      // 日本語
      // …そしてブートストラップはリトライを続ける: 一時的な session の失敗も、確定的な transcript 応答もそれを終わらせない。
      // transcript の読み取りはブートストラップ専用なので、ループが再実行されたことを証明できるのはそれだけ（getSession はポーリングと共有）。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(provider.getTranscript.mock.calls.length).toBeGreaterThan(1);
      expect(provider.subscribeEvents).not.toHaveBeenCalled();
      expect(latest?.stoppedReason).toBe('history pruned');
      expect(latest?.stoppedLeg).toBe('transcript');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ストリームの正常クローズ後に行う概要読み取りが確定 400 を返しても、ループが死なずに生き残り、
  // 後の成功で判定が消えることを検証する。
  it('survives a definite session-leg answer from the clean-close summary read', async () => {
    vi.useFakeTimers();
    try {
      const provider = {
        getSession: vi
          .fn()
          .mockResolvedValueOnce({ sessionId: 'session-1' })
          .mockRejectedValueOnce(
            Object.assign(new Error('bad request'), { status: 400 }),
          )
          .mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents: vi.fn(async function* () {
          yield* [];
        }),
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(latest?.stoppedReason).toBe('bad request');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(provider.subscribeEvents).toHaveBeenCalledTimes(2);
      expect(latest?.stoppedReason).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】リトライ可能なストリーム失敗（500）の後は、同じカーソル（lastEventId=1）で再購読することを検証する。
  it('resubscribes an unchanged cursor after a retryable stream failure', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        calls++;
        if (calls === 1)
          throw Object.assign(new Error('server busy'), { status: 500 });
        yield event(2);
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      expect(subscribeEvents).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(subscribeEvents).toHaveBeenCalledTimes(2);
      expect(subscribeEvents.mock.calls[1]?.[1].lastEventId).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】リトライ不可能な失敗（404）ではブートストラップのリトライループを止め、loading を false に戻すことを検証する。
  it('stops the bootstrap retry loop on a non-retryable failure', async () => {
    vi.useFakeTimers();
    try {
      const getSession = vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('session gone'), { status: 404 }),
        );
      const getTranscript = vi
        .fn()
        .mockResolvedValue({ events: [], lastEventId: 0 });
      const provider = {
        getSession,
        getTranscript,
        subscribeEvents: vi.fn(),
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      expect(getSession).toHaveBeenCalledTimes(1);
      expect(latest?.error).toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(getTranscript).toHaveBeenCalledTimes(1);
      // The shared failure writer cleared the bootstrap's loading flag,
      // even though no snapshot ever succeeded.
      //
      // 日本語
      // スナップショットが一度も成功していないにもかかわらず、共通の失敗記録処理がブートストラップの loading フラグを下ろした。
      expect(latest?.loading).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】サーバー障害（500）の後はバックオフしてからスナップショットを再試行し、成功すれば購読を始めることを検証する。
  it('backs off and retries the bootstrap snapshot after a server failure', async () => {
    vi.useFakeTimers();
    try {
      const getSession = vi
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new Error('server busy'), { status: 500 }),
        )
        .mockResolvedValue({ sessionId: 'session-1' });
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        yield event(4);
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const getTranscript = vi.fn().mockResolvedValue(transcript(3));
      const provider = {
        getSession,
        getTranscript,
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      expect(getTranscript).toHaveBeenCalledTimes(1);
      for (let step = 0; step < 6; step++)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_000);
        });
      expect(getTranscript).toHaveBeenCalledTimes(2);
      await act(async () => {});
      expect(subscribeEvents).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】概要ポーリングが確定 404 を受けても停止せず、バックオフしながらポーリングを続けることを検証する。
  it('backs off and keeps polling after a definite summary answer instead of stopping', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      const getSession = vi
        .fn()
        .mockResolvedValueOnce({ sessionId: 'session-1' })
        .mockRejectedValue(
          Object.assign(new Error('session gone'), { status: 404 }),
        );
      const provider = {
        getSession,
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        async *subscribeEvents(
          _sessionId: string,
          request: { lastEventId?: number; signal?: AbortSignal },
        ) {
          yield event(1);
          await new Promise((resolve) =>
            request.signal?.addEventListener('abort', resolve),
          );
        },
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      expect(getSession).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(getSession).toHaveBeenCalledTimes(2);
      expect(latest?.stoppedReason).toBe('session gone');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_899);
      });
      expect(getSession).toHaveBeenCalledTimes(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(11_999);
      });
      expect(getSession).toHaveBeenCalledTimes(4);
      expect(latest?.stoppedReason).toBe('session gone');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】再送された重複イベントしか届かずに接続が切れた場合も、ストリームのバックオフがリセットされることを検証する。
  it('resets the stream backoff when only replayed duplicates arrive then the connection dies', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let calls = 0;
      const subscribeEvents = vi.fn(async function* (
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        calls++;
        if (calls <= 3) {
          yield event(1);
          throw new TypeError('connection reset by peer');
        }
        yield event(2);
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      });
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      for (let step = 0; step < 3; step++)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_000);
        });
      expect(subscribeEvents).toHaveBeenCalledTimes(4);
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】何も届けなかったが長時間生きていた接続でも、ストリームのバックオフがリセットされることを検証する。
  it('resets the stream backoff for a long-lived connection that delivered nothing', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      const subscribeEvents = vi.fn(
        (
          _sessionId: string,
          request: { lastEventId?: number; signal?: AbortSignal },
        ) => ({
          [Symbol.asyncIterator]: () => ({
            next: () =>
              new Promise<IteratorResult<ManagedAgentSessionEvent>>(
                (resolve, reject) => {
                  const timer = setTimeout(
                    () => reject(new TypeError('idle timeout by gateway')),
                    4_000,
                  );
                  request.signal?.addEventListener(
                    'abort',
                    () => {
                      clearTimeout(timer);
                      resolve({ done: true, value: undefined });
                    },
                    { once: true },
                  );
                },
              ),
          }),
        }),
      );
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(subscribeEvents).toHaveBeenCalledTimes(3);
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】gap スナップショットの失敗は、ストリーム自体は届き続けていても、独自のバックオフ段で間隔を空けることを検証する。
  it('backs off the failing gap snapshot on its own ladder while the stream keeps delivering', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi
          .fn()
          .mockResolvedValueOnce(transcript(1))
          .mockRejectedValue(
            Object.assign(new Error('server busy'), { status: 500 }),
          ),
        subscribeEvents: vi.fn(async function* () {
          yield event(2);
          yield { ...event(2), type: 'stream_gap' };
        }),
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(provider.subscribeEvents).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_999);
      });
      expect(provider.subscribeEvents).toHaveBeenCalledTimes(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(11_999);
      });
      expect(provider.subscribeEvents).toHaveBeenCalledTimes(4);
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】ブートストラップの一時的失敗の後、ストリームループは段 0（最短間隔）から開始することを検証する。
  it('re-enters the stream loop at rung zero after a transient bootstrap failure', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      const subscribeEvents = vi.fn(
        (
          _sessionId: string,
          _request: { lastEventId?: number; signal?: AbortSignal },
        ) => ({
          [Symbol.asyncIterator]: () => ({
            next: () =>
              Promise.reject(
                Object.assign(new Error('server busy'), { status: 500 }),
              ),
          }),
        }),
      );
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi
          .fn()
          .mockRejectedValueOnce(
            Object.assign(new Error('server busy'), { status: 500 }),
          )
          .mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      expect(subscribeEvents).toHaveBeenCalledTimes(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(subscribeEvents).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(subscribeEvents).toHaveBeenCalledTimes(2);
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】ストリームが正常クローズした後は、健全時の間隔（3 秒）で再接続することを検証する。
  it('reconnects on the healthy cadence after a clean stream close', async () => {
    vi.useFakeTimers();
    try {
      const subscribeEvents = vi.fn(
        (
          _sessionId: string,
          _request: { lastEventId?: number; signal?: AbortSignal },
        ) => ({
          [Symbol.asyncIterator]: () => ({
            next: () =>
              Promise.resolve({
                done: true,
                value: undefined,
              } as IteratorResult<ManagedAgentSessionEvent>),
          }),
        }),
      );
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      expect(subscribeEvents).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_999);
      });
      expect(subscribeEvents).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(subscribeEvents).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】一時的失敗が 1 回あっても、次の成功後には概要ポーリングが健全時の間隔に戻ることを検証する。
  it('returns the summary poll to its healthy cadence after one transient failure', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      const getSession = vi
        .fn()
        .mockResolvedValueOnce({ sessionId: 'session-1' })
        .mockRejectedValueOnce(
          Object.assign(new Error('server busy'), { status: 500 }),
        )
        .mockResolvedValue({ sessionId: 'session-1' });
      const subscribeEvents = vi.fn(
        (
          _sessionId: string,
          request: { lastEventId?: number; signal?: AbortSignal },
        ) => ({
          [Symbol.asyncIterator]: () => ({
            next: () =>
              new Promise<IteratorResult<ManagedAgentSessionEvent>>((resolve) =>
                request.signal?.addEventListener(
                  'abort',
                  () => resolve({ done: true, value: undefined }),
                  { once: true },
                ),
              ),
          }),
        }),
      );
      const provider = {
        getSession,
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      expect(getSession).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(getSession).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_999);
      });
      expect(getSession).toHaveBeenCalledTimes(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(getSession).toHaveBeenCalledTimes(4);
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】ストリームがイベントを届け続けていても、session leg の終端停止理由（stoppedReason）は表示されたままであることを検証する。
  it('keeps the terminal stop reason visible while the stream keeps delivering', async () => {
    vi.useFakeTimers();
    try {
      const getSession = vi
        .fn()
        .mockResolvedValueOnce({ sessionId: 'session-1' })
        .mockRejectedValue(
          Object.assign(new Error('session gone'), { status: 404 }),
        );
      const provider = {
        getSession,
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        async *subscribeEvents(
          _sessionId: string,
          request: { lastEventId?: number; signal?: AbortSignal },
        ) {
          yield event(2);
          await new Promise((resolve) => setTimeout(resolve, 3_500));
          yield event(3);
          await new Promise((resolve) =>
            request.signal?.addEventListener('abort', resolve),
          );
        },
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(getSession).toHaveBeenCalledTimes(2);
      expect(latest?.error).toBeUndefined();
      expect(latest?.stoppedReason).toBe('session gone');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】後の権威ある読み取り（session leg の成功）で終端停止理由が消えることを検証する。
  it('retires the terminal stop reason after a later authoritative read succeeds', async () => {
    vi.useFakeTimers();
    try {
      const getSession = vi
        .fn()
        .mockResolvedValueOnce({ sessionId: 'session-1' })
        .mockRejectedValueOnce(
          Object.assign(new Error('session gone'), { status: 404 }),
        )
        .mockResolvedValue({ sessionId: 'session-1' });
      const provider = {
        getSession,
        getTranscript: vi
          .fn()
          .mockResolvedValueOnce(transcript(1))
          .mockResolvedValue(transcript(2)),
        async *subscribeEvents(
          _sessionId: string,
          request: { lastEventId?: number; signal?: AbortSignal },
        ) {
          yield event(2);
          await new Promise((resolve) => setTimeout(resolve, 4_000));
          yield { ...event(2), type: 'stream_gap' };
          await new Promise((resolve) =>
            request.signal?.addEventListener('abort', resolve),
          );
        },
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(latest?.stoppedReason).toBe('session gone');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_400);
      });
      expect(latest?.stoppedReason).toBeUndefined();
      expect(getSession).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】何も届けずに失敗するストリームが連続すると、再接続のバックオフ段を上っていくことを検証する。
  it('climbs the reconnect ladder across consecutive undelivered stream failures', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      const subscribeEvents = vi.fn(
        (
          _sessionId: string,
          _request: { lastEventId?: number; signal?: AbortSignal },
        ) => ({
          [Symbol.asyncIterator]: () => ({
            next: () =>
              Promise.reject(
                Object.assign(new Error('server busy'), { status: 500 }),
              ),
          }),
        }),
      );
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi.fn().mockResolvedValue(transcript(1)),
        subscribeEvents,
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      expect(subscribeEvents).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(subscribeEvents).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(subscribeEvents).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_999);
      });
      expect(subscribeEvents).toHaveBeenCalledTimes(3);
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】ブートストラップの reject が連続すると、リトライ間隔が段階的に伸びることを検証する。
  it('backs the bootstrap retry off across consecutive rejections', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi
          .fn()
          .mockRejectedValueOnce(
            Object.assign(new Error('server busy'), { status: 500 }),
          )
          .mockRejectedValueOnce(
            Object.assign(new Error('server busy'), { status: 500 }),
          )
          .mockResolvedValue(transcript(1)),
        async *subscribeEvents(
          _sessionId: string,
          request: { lastEventId?: number; signal?: AbortSignal },
        ) {
          yield event(1);
          await new Promise((resolve) =>
            request.signal?.addEventListener('abort', resolve),
          );
        },
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      expect(provider.getTranscript).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(provider.getTranscript).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(provider.getTranscript).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_001);
      });
      expect(provider.getTranscript).toHaveBeenCalledTimes(3);
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】gap スナップショットの確定応答（404）を終端判定として記録しつつ、バックオフの段に従ってストリームは続けることを検証する。
  it('records a definite gap-snapshot answer but keeps streaming behind its ladder', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi
          .fn()
          .mockResolvedValueOnce(transcript(1))
          .mockRejectedValue(
            Object.assign(new Error('history pruned'), { status: 404 }),
          ),
        subscribeEvents: vi.fn(async function* () {
          yield event(2);
          yield { ...event(2), type: 'stream_gap' };
        }),
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      expect(provider.subscribeEvents).toHaveBeenCalledTimes(1);
      expect(latest?.stoppedReason).toBe('history pruned');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(provider.subscribeEvents).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_999);
      });
      expect(provider.subscribeEvents).toHaveBeenCalledTimes(3);
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2]);
      expect(latest?.stoppedReason).toBe('history pruned');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】障害が回復した後は、gap スナップショットのバックオフ段がリセットされることを検証する。
  it('resets the gap-snapshot ladder after a healed outage', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript: vi
          .fn()
          .mockResolvedValueOnce(transcript(1))
          .mockRejectedValueOnce(
            Object.assign(new Error('server busy'), { status: 500 }),
          )
          .mockRejectedValueOnce(
            Object.assign(new Error('server busy'), { status: 500 }),
          )
          .mockResolvedValueOnce(transcript(2))
          .mockRejectedValue(
            Object.assign(new Error('server busy'), { status: 500 }),
          ),
        subscribeEvents: vi.fn(async function* () {
          yield event(2);
          yield { ...event(2), type: 'stream_gap' };
        }),
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(provider.subscribeEvents).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_999);
      });
      expect(provider.subscribeEvents).toHaveBeenCalledTimes(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(provider.subscribeEvents).toHaveBeenCalledTimes(4);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(provider.subscribeEvents).toHaveBeenCalledTimes(5);
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】gap スナップショットが、ストリームで届いた差分を 1 つのアイテムに組み立て済みの場合、
  // スナップショットの内容が優先され、組み立て前の生の差分が重複として残らないことを検証する。
  it('lets a gap snapshot supersede the streamed events it has assembled', async () => {
    const getTranscript = vi
      .fn<ManagedAgentProvider['getTranscript']>()
      .mockResolvedValueOnce({ events: [event(1)], lastEventId: 1 })
      .mockResolvedValue({
        // The server has assembled the streamed deltas 2-4 into one item,
        // projected as a single event carrying the full text at id 2.
        //
        // 日本語
        // サーバーはストリームで届いた差分 2〜4 を 1 つのアイテムに組み立て済みで、全文を持つ単一イベントとして id 2 に投影している。
        events: [event(1), { ...event(2), data: { text: 'hello' } }],
        lastEventId: 4,
      });
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 1) {
          yield { ...event(2), data: { text: 'he' } };
          yield { ...event(3), data: { text: 'll' } };
          yield { ...event(4), data: { text: 'o' } };
          yield { ...event(4), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    // The snapshot is authoritative for its covered range: the raw streamed
    // deltas it assembled away must not survive the merge as duplicates.
    //
    // 日本語
    // スナップショットはそれがカバーする範囲について権威を持つ。組み立てで消えた生のストリーム差分が、統合後に重複として残ってはならない。
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2]),
    );
    expect(latest?.events[1]?.data).toEqual({ text: 'hello' });
  });

  // 【補足】stream_gap 再同期をまたいでも、ユーザーが読み込んだ古いページとページングカーソルが保持されること、
  // さらにウィンドウがページ領域から離れて「穴」が開いた場合はページを捨ててウィンドウ側のカーソルを採用することを検証する。
  it('preserves loaded older pages and their paging cursor across a stream gap', async () => {
    let deliverGap!: () => void;
    let deliverGap2!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    const gapGate2 = new Promise<void>((resolve) => {
      deliverGap2 = resolve;
    });
    const cursors: Array<number | undefined> = [];
    let snapshotCalls = 0;
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before === 'cursor-5') {
          return Promise.resolve({
            events: [event(3), event(4)],
            olderCursor: 'cursor-3',
            lastEventId: 6,
          });
        }
        if (request.before === 'cursor-3') {
          return Promise.resolve({
            events: [event(1), event(2)],
            lastEventId: 6,
          });
        }
        if (request.before === 'cursor-8') {
          return Promise.resolve({
            events: [event(5), event(6), event(7)],
            olderCursor: 'cursor-5',
            lastEventId: 9,
          });
        }
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return Promise.resolve({
            events: [event(5), event(6)],
            olderCursor: 'cursor-5',
            lastEventId: 6,
          });
        }
        if (snapshotCalls === 2) {
          return Promise.resolve({
            events: [event(5), event(6), event(7)],
            olderCursor: 'cursor-5',
            lastEventId: 7,
          });
        }
        // The second gap's window slid forward.
        // 2 回目の gap のウィンドウは前方にずれた。
        return Promise.resolve({
          events: [event(8), event(9)],
          olderCursor: 'cursor-8',
          lastEventId: 9,
        });
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        cursors.push(request.lastEventId);
        if (cursors.length === 1) {
          await gapGate;
          yield { ...event(request.lastEventId ?? 0), type: 'stream_gap' };
          return;
        }
        if (cursors.length === 2) {
          await gapGate2;
          yield { ...event(request.lastEventId ?? 0), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]),
    );
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([3, 4, 5, 6]),
    );
    expect(latest?.olderCursor).toBe('cursor-3');

    deliverGap();

    // The gap resync merges the durable snapshot over the live array: the
    // page the user had paged into survives...
    //
    // 日本語
    // gap 再同期は永続化されたスナップショットをライブの配列に統合する。ユーザーがページングで読み込んだページは残る...
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([3, 4, 5, 6, 7]),
    );
    await vi.waitFor(() => expect(cursors).toEqual([6, 7]));

    // ...and paging keeps going from where the user left off.
    // ...そしてページングはユーザーが止めた位置から続く。
    expect(latest?.olderCursor).toBe('cursor-3');
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([
        1, 2, 3, 4, 5, 6, 7,
      ]),
    );
    expect(latest?.olderCursor).toBeUndefined();

    // A second gap whose window slid past the paged region: the paged pages
    // are dropped rather than fused across the hole, the window's cursor is
    // adopted, and the hole pages back.
    //
    // 日本語
    // 2 回目の gap ではウィンドウがページ領域を越えてずれた。ページ済みのページは穴をまたいで繋げず捨てられ、
    // ウィンドウのカーソルが採用され、穴の部分はページングで遡れる。
    deliverGap2();
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([8, 9]),
    );
    expect(latest?.olderCursor).toBe('cursor-8');
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6, 7, 8, 9]),
    );
  });

  // 【補足】gap スナップショットが全履歴を持つ（olderCursor 無し）場合はページングカーソルを捨て、
  // loadOlder を何もしない状態にすることを検証する。
  it('drops the paging cursor when a gap snapshot carries the full history', async () => {
    let deliverGap!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    let snapshotCalls = 0;
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before === 'cursor-5') {
          return Promise.resolve({
            events: [event(3), event(4)],
            olderCursor: 'cursor-3',
            lastEventId: 6,
          });
        }
        snapshotCalls += 1;
        return Promise.resolve(
          snapshotCalls === 1
            ? {
                events: [event(5), event(6)],
                olderCursor: 'cursor-5',
                lastEventId: 6,
              }
            : // A snapshotted transcript: the full history, nothing older
              // to page.
              //
              // 日本語
              // スナップショット化された transcript: 全履歴を持ち、遡るべき古いページは無い。
              {
                events: [
                  event(1),
                  event(2),
                  event(3),
                  event(4),
                  event(5),
                  event(6),
                  event(7),
                ],
                lastEventId: 7,
              },
        );
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 6) {
          await gapGate;
          yield { ...event(6), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]),
    );
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() => expect(latest?.olderCursor).toBe('cursor-3'));

    deliverGap();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([
        1, 2, 3, 4, 5, 6, 7,
      ]),
    );
    // The full-history snapshot leaves nothing older to page: the cursor is
    // cleared and loadOlder is inert instead of re-fetching raw events the
    // snapshot has assembled into items.
    //
    // 日本語
    // 全履歴のスナップショットの後は遡るものが無い。カーソルはクリアされ、loadOlder は何もしない。
    // スナップショットがアイテムに組み立て済みの生イベントを再取得しないためである。
    expect(latest?.olderCursor).toBeUndefined();
    const callsBefore = getTranscript.mock.calls.length;
    await act(async () => {
      await latest!.loadOlder();
    });
    expect(getTranscript.mock.calls.length).toBe(callsBefore);
  });

  // 【補足】gap で全履歴が届いた時点で実行中だった古いページ読み込みの結果は、遅れて届いても統合せずに破棄することを検証する。
  it('discards an in-flight older page when a gap lands the full history', async () => {
    let deliverGap!: () => void;
    let releasePage!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    const pageGate = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    let snapshotCalls = 0;
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before === 'cursor-5') {
          // The older page stays in flight until the test releases it.
          // 古いページはテストが解放するまで実行中のまま。
          return pageGate.then(() => ({
            events: [
              { ...event(3), data: { text: 'he' } },
              { ...event(4), data: { text: 'll' } },
            ],
            olderCursor: 'cursor-3',
            lastEventId: 6,
          }));
        }
        snapshotCalls += 1;
        return Promise.resolve(
          snapshotCalls === 1
            ? {
                events: [event(5), event(6)],
                olderCursor: 'cursor-5',
                lastEventId: 6,
              }
            : // Full-history snapshot: deltas 3-4 are assembled into the item
              // projected at id 3, and nothing is left to page.
              //
              // 日本語
              // 全履歴のスナップショット: 差分 3〜4 は id 3 に投影されたアイテムに組み立てられ、遡るものは残っていない。
              {
                events: [
                  { ...event(3), data: { text: 'hello' } },
                  event(5),
                  event(6),
                  event(7),
                ],
                lastEventId: 7,
              },
        );
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 6) {
          await gapGate;
          yield { ...event(6), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]),
    );
    // The older-page fetch starts and stays in flight...
    // 古いページの取得が始まり実行中のまま...
    act(() => {
      void latest!.loadOlder();
    });
    // ...while the gap resync lands the full-history snapshot.
    // ...その間に gap 再同期が全履歴のスナップショットを届ける。
    deliverGap();
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([3, 5, 6, 7]),
    );
    expect(latest?.olderCursor).toBeUndefined();

    // The stale page arrives late: it must be discarded, not merged — the
    // snapshot already carries events 3-4 in assembled form.
    //
    // 日本語
    // 古いページが遅れて届く: 統合せず破棄しなければならない — スナップショットが既にイベント 3〜4 を組み立て済みの形で持っている。
    await act(async () => {
      releasePage();
      await pageGate;
    });
    await vi.waitFor(() => expect(latest?.loadingOlder).toBe(false));
    expect(latest?.events.map((item) => item.id)).toEqual([3, 5, 6, 7]);
    expect(latest?.events[0]?.data).toEqual({ text: 'hello' });
    expect(latest?.olderCursor).toBeUndefined();
  });

  // 【補足】gap スナップショットが空の場合、現在の表示もページングカーソルも維持することを検証する。
  it('keeps the current view and the paging cursor when a gap snapshot is empty', async () => {
    const cursors: Array<number | undefined> = [];
    const getTranscript = vi
      .fn<ManagedAgentProvider['getTranscript']>()
      .mockResolvedValueOnce({
        events: [event(1), event(2)],
        olderCursor: 'cursor-1',
        lastEventId: 2,
      })
      // An empty snapshot asserts nothing about content.
      // 空のスナップショットは内容について何も主張しない。
      .mockResolvedValue({ events: [], lastEventId: 4 });
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        cursors.push(request.lastEventId);
        if ((request.lastEventId ?? 0) === 2) {
          yield event(3);
          yield { ...event(3), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    // The empty snapshot wiped nothing — neither the events nor the paging
    // cursor — and the stream resumed from its head.
    //
    // 日本語
    // 空のスナップショットは何も消さなかった — イベントもページングカーソルも — そしてストリームは先頭から再開した。
    await vi.waitFor(() => expect(cursors).toEqual([2, 4]));
    expect(latest?.events.map((item) => item.id)).toEqual([1, 2, 3]);
    expect(latest?.olderCursor).toBe('cursor-1');
    expect(latest?.loading).toBe(false);
  });

  // 【補足】gap スナップショットが組み立てられていない（生イベントの）ページだった場合、手元に残っていたアイテム投影を捨てることを検証する。
  it('drops kept item projections when a gap snapshot is unassembled', async () => {
    let deliverGap1!: () => void;
    let deliverGap2!: () => void;
    const gate1 = new Promise<void>((resolve) => {
      deliverGap1 = resolve;
    });
    const gate2 = new Promise<void>((resolve) => {
      deliverGap2 = resolve;
    });
    let snapshotCalls = 0;
    let subscribeCalls = 0;
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before === 'cursor-5') {
          return Promise.resolve({
            events: [event(3), event(4)],
            olderCursor: 'cursor-3',
            lastEventId: 6,
          });
        }
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          // Legacy raw window; the server has no snapshot yet.
          // 従来の生イベントのウィンドウ。サーバーにはまだスナップショットが無い。
          return Promise.resolve({
            events: [event(5), event(6)],
            olderCursor: 'cursor-5',
            lastEventId: 6,
          });
        }
        if (snapshotCalls === 2) {
          // The durable snapshot now exists: deltas 3-4 are assembled into
          // the item projected at id 3, and the snapshot carries the full
          // history (no older cursor).
          //
          // 日本語
          // 永続スナップショットが存在するようになった: 差分 3〜4 は id 3 に投影されたアイテムに組み立てられ、
          // スナップショットは全履歴を持つ（古いカーソル無し）。
          return Promise.resolve({
            events: [
              {
                ...event(3),
                data: { text: 'hello' },
                assembledFromItem: true,
              },
              event(5),
              event(6),
              event(7),
            ],
            lastEventId: 7,
          });
        }
        // Reconciliation deleted the snapshot: a raw page again.
        // 整合処理（reconciliation）がスナップショットを削除した: 再び生イベントのページ。
        return Promise.resolve({
          events: [event(5), event(6), event(7)],
          olderCursor: 'cursor-5',
          lastEventId: 7,
        });
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          await gate1;
          yield { ...event(request.lastEventId ?? 0), type: 'stream_gap' };
          return;
        }
        if (subscribeCalls === 2) {
          await gate2;
          yield { ...event(request.lastEventId ?? 0), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]),
    );
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([3, 4, 5, 6]),
    );

    // Gap 1 lands the assembled full history: the raw page is superseded.
    // gap 1 は組み立て済みの全履歴を届ける: 生イベントのページは置き換えられる。
    deliverGap1();
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([3, 5, 6, 7]),
    );

    // Gap 2 lands in the reconciliation window: the snapshot is gone, the
    // page is raw, and the kept item projection must not survive to
    // duplicate or un-retract the raw events.
    //
    // 日本語
    // gap 2 は整合処理の時間窓内に起きる: スナップショットは消え、ページは生イベントであり、
    // 残っていたアイテム投影が生き残って生イベントと重複したり、取り消し（retraction）を打ち消したりしてはならない。
    deliverGap2();
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6, 7]),
    );
    // The cursor was cleared by the full-history gap, so the raw page's
    // cursor is adopted.
    //
    // 日本語
    // カーソルは全履歴の gap でクリアされたので、生イベントのページのカーソルが採用される。
    expect(latest?.olderCursor).toBe('cursor-5');
  });

  // 【補足】ユーザーが一度もページングしていない場合、gap スナップショットのカーソルを採用することを検証する。
  it('adopts the snapshot cursor when the user never paged', async () => {
    let deliverGap!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before === 'cursor-5') {
          return Promise.resolve({
            events: [event(3), event(4)],
            lastEventId: 6,
          });
        }
        return Promise.resolve(
          getTranscript.mock.calls.length === 1
            ? // The session fits in one page at open: no cursor.
              // 開いた時点ではセッションは 1 ページに収まる: カーソル無し。
              { events: [event(1), event(2)], lastEventId: 2 }
            : // The session has since outgrown the page: older events exist.
              // その後セッションは 1 ページを超えた: 古いイベントが存在する。
              {
                events: [event(5), event(6)],
                olderCursor: 'cursor-5',
                lastEventId: 6,
              },
        );
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 2) {
          await gapGate;
          yield { ...event(2), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2]),
    );
    expect(latest?.olderCursor).toBeUndefined();

    deliverGap();

    // The unpaged prefix is dropped, and the snapshot's cursor is adopted so
    // the range below the window stays pageable.
    //
    // 日本語
    // ページングしていない前方部分は捨てられ、スナップショットのカーソルが採用されるので、ウィンドウより下の範囲は遡れるままになる。
    await vi.waitFor(() => expect(latest?.olderCursor).toBe('cursor-5'));
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([3, 4, 5, 6]),
    );
  });

  // 【補足】ユーザーが遡っていなければ、gap 時に古くなった前方部分をスナップショットのウィンドウまで切り詰めることを検証する
  // （パネルを開いている間イベント配列が増え続けないようにするため）。
  it('drops the unpaged prefix on a gap when the user never paged back', async () => {
    let deliverGap!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    const getTranscript = vi
      .fn<ManagedAgentProvider['getTranscript']>()
      .mockResolvedValueOnce({
        events: [event(3), event(4)],
        olderCursor: 'cursor-3',
        lastEventId: 4,
      })
      .mockResolvedValue({
        events: [event(5), event(6), event(7)],
        olderCursor: 'cursor-5',
        lastEventId: 7,
      });
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 4) {
          await gapGate;
          yield { ...event(4), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([3, 4]),
    );
    deliverGap();
    // The user never paged: the aged-out prefix is trimmed back to the
    // snapshot window instead of growing for the life of the panel, and the
    // window's cursor replaces the one whose page was dropped.
    //
    // 日本語
    // ユーザーはページングしていない: 古くなった前方部分は、パネルの寿命の間ずっと増え続けるのではなく
    // スナップショットのウィンドウまで切り詰められ、ページが捨てられた古いカーソルはウィンドウのカーソルに置き換えられる。
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6, 7]),
    );
    expect(latest?.olderCursor).toBe('cursor-5');
  });

  // 【補足】gap スナップショットの先頭（head）より新しいライブイベントは、統合後も残ることを検証する。
  it('keeps a live event newer than a lagging gap snapshot head', async () => {
    let deliverGap!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    const getTranscript = vi
      .fn<ManagedAgentProvider['getTranscript']>()
      .mockResolvedValueOnce({
        events: [event(5), event(6)],
        olderCursor: 'cursor-5',
        lastEventId: 6,
      })
      // The snapshot was planned before event 7 landed: it lags the stream,
      // and re-states event 5 with different content so the resync is
      // observable in the merged state.
      //
      // 日本語
      // スナップショットはイベント 7 が届く前に計画されたので、ストリームより遅れている。
      // またイベント 5 を別の内容で再記述しているので、再同期が実行されたことを統合後の状態で観測できる。
      .mockResolvedValue({
        events: [{ ...event(5), data: { text: 'five' } }, event(6)],
        olderCursor: 'cursor-5',
        lastEventId: 6,
      });
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 6) {
          yield event(7);
          await gapGate;
          yield { ...event(7), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6, 7]),
    );
    deliverGap();
    // Gate on the resync having actually run, then: event 7 is newer than
    // the snapshot head, so it survives the merge.
    //
    // 日本語
    // 再同期が実際に実行されたことを待ってから確認する: イベント 7 はスナップショットの先頭より新しいので統合後も残る。
    await vi.waitFor(() => expect(getTranscript).toHaveBeenCalledTimes(2));
    expect(latest?.events.map((item) => item.id)).toEqual([5, 6, 7]);
    expect(latest?.events[0]?.data).toEqual({ text: 'five' });
  });

  // 【補足】ページ領域とウィンドウの間に穴が開いた場合、ウィンドウのカーソルを採用することを検証する。
  it('adopts the window cursor when a hole opens between the pages and the window', async () => {
    let deliverGap!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    const befores: Array<string | undefined> = [];
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before) befores.push(request.before);
        if (request.before === 'cursor-5') {
          return Promise.resolve({
            events: [event(3), event(4)],
            olderCursor: 'cursor-3',
            lastEventId: 6,
          });
        }
        if (request.before === 'cursor-7') {
          return Promise.resolve({
            events: [event(5), event(6)],
            olderCursor: 'cursor-5',
            lastEventId: 8,
          });
        }
        return Promise.resolve(
          befores.length === 0
            ? {
                events: [event(5), event(6)],
                olderCursor: 'cursor-5',
                lastEventId: 6,
              }
            : // The gap window sits far above the paged pages.
              // gap のウィンドウはページ領域よりはるか上にある。
              {
                events: [event(7), event(8)],
                olderCursor: 'cursor-7',
                lastEventId: 8,
              },
        );
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 6) {
          await gapGate;
          yield { ...event(6), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]),
    );
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() => expect(latest?.olderCursor).toBe('cursor-3'));

    deliverGap();

    // The paged [3,4] are dropped rather than fused across the hole, and the
    // window's cursor is adopted so the hole pages back.
    //
    // 日本語
    // ページ済みの [3,4] は穴をまたいで繋げず捨てられ、ウィンドウのカーソルが採用されて、穴の部分をページングで遡れる。
    await vi.waitFor(() => expect(latest?.olderCursor).toBe('cursor-7'));
    expect(latest?.events.map((item) => item.id)).toEqual([7, 8]);
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6, 7, 8]),
    );
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([3, 4, 5, 6, 7, 8]),
    );
    expect(befores).toEqual(['cursor-5', 'cursor-7', 'cursor-5']);
  });

  // 【補足】同じ id のイベントについては、再取得したページ（サーバーのコピー）の内容で手元の古いイベントを更新することを検証する。
  it('refreshes a stale retained event from the server copy', async () => {
    let deliverGap!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before === 'cursor-5') {
          return Promise.resolve({
            events: [{ ...event(3), data: { text: 'RETRACTED-ME' } }, event(4)],
            olderCursor: 'cursor-3',
            lastEventId: 6,
          });
        }
        if (request.before === 'cursor-9') {
          // The re-paged range carries the server's retraction of event 3.
          // 再取得した範囲には、サーバーによるイベント 3 の取り消し（retraction）が含まれる。
          return Promise.resolve({
            events: [
              { ...event(3), data: { text: '' } },
              event(5),
              event(6),
              event(7),
              event(8),
            ],
            olderCursor: 'cursor-3',
            lastEventId: 10,
          });
        }
        return Promise.resolve(
          getTranscript.mock.calls.length === 1
            ? {
                events: [event(5), event(6)],
                olderCursor: 'cursor-5',
                lastEventId: 6,
              }
            : {
                events: [event(9), event(10)],
                olderCursor: 'cursor-9',
                lastEventId: 10,
              },
        );
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 6) {
          await gapGate;
          yield { ...event(6), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]),
    );
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events[0]?.data).toEqual({ text: 'RETRACTED-ME' }),
    );

    deliverGap();
    await vi.waitFor(() => expect(latest?.olderCursor).toBe('cursor-9'));

    await act(async () => {
      await latest!.loadOlder();
    });
    // The fresh page wins on a shared id: the retraction lands.
    // 同じ id では新しいページが勝つ: 取り消しが反映される。
    await vi.waitFor(() =>
      expect(latest?.events[0]?.data).toEqual({ text: '' }),
    );
  });

  // 【補足】ユーザーが先頭まで遡り切った後は、gap が起きても「さらに読み込む」操作を再表示しないことを検証する。
  it('stays exhausted after a gap once the user paged to the beginning', async () => {
    let deliverGap!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before === 'cursor-5') {
          return Promise.resolve({
            events: [event(3), event(4)],
            olderCursor: 'cursor-3',
            lastEventId: 6,
          });
        }
        if (request.before === 'cursor-3') {
          // The beginning: no older cursor.
          // 先頭: 古いカーソル無し。
          return Promise.resolve({
            events: [event(1), event(2)],
            lastEventId: 6,
          });
        }
        return Promise.resolve(
          getTranscript.mock.calls.length === 1
            ? {
                events: [event(5), event(6)],
                olderCursor: 'cursor-5',
                lastEventId: 6,
              }
            : {
                events: [event(5), event(6), event(7)],
                olderCursor: 'cursor-5',
                lastEventId: 7,
              },
        );
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 6) {
          await gapGate;
          yield { ...event(6), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]),
    );
    await act(async () => {
      await latest!.loadOlder();
    });
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2, 3, 4, 5, 6]),
    );
    expect(latest?.olderCursor).toBeUndefined();

    deliverGap();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([
        1, 2, 3, 4, 5, 6, 7,
      ]),
    );
    // Everything is already loaded: the gap must not re-arm the affordance.
    // すべて読み込み済み: gap でページング操作を再び有効にしてはならない。
    expect(latest?.olderCursor).toBeUndefined();
    const calls = getTranscript.mock.calls.length;
    await act(async () => {
      await latest!.loadOlder();
    });
    expect(getTranscript.mock.calls.length).toBe(calls);
  });

  // 【補足】先頭まで遡り切った後でも、ページ領域とウィンドウの間に穴が開いた場合はページングを再び有効にすることを検証する。
  it('re-arms paging when a hole opens after the user paged to the beginning', async () => {
    let deliverGap!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    const befores: Array<string | undefined> = [];
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before) befores.push(request.before);
        if (request.before === 'cursor-5') {
          return Promise.resolve({
            events: [event(3), event(4)],
            olderCursor: 'cursor-3',
            lastEventId: 6,
          });
        }
        if (request.before === 'cursor-3') {
          return Promise.resolve({
            events: [event(1), event(2)],
            lastEventId: 6,
          });
        }
        if (request.before === 'cursor-8') {
          return Promise.resolve({
            events: [event(5), event(6), event(7)],
            olderCursor: 'cursor-5',
            lastEventId: 9,
          });
        }
        return Promise.resolve(
          befores.length === 0
            ? {
                events: [event(5), event(6)],
                olderCursor: 'cursor-5',
                lastEventId: 6,
              }
            : // The window slid far past the paged region: a hole opened.
              // ウィンドウがページ領域をはるかに越えてずれた: 穴が開いた。
              {
                events: [event(8), event(9)],
                olderCursor: 'cursor-8',
                lastEventId: 9,
              },
        );
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 6) {
          await gapGate;
          yield { ...event(6), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]),
    );
    await act(async () => {
      await latest!.loadOlder();
    });
    await act(async () => {
      await latest!.loadOlder();
    });
    // Paged to the beginning: the affordance is gone.
    // 先頭まで遡った: ページング操作は消えている。
    await vi.waitFor(() => expect(latest?.olderCursor).toBeUndefined());

    deliverGap();

    // A hole opened between the paged region and the window: the paged
    // pages are dropped rather than fused, the window's cursor is adopted,
    // and the hole pages back.
    //
    // 日本語
    // ページ領域とウィンドウの間に穴が開いた: ページ済みのページは繋げずに捨てられ、ウィンドウのカーソルが採用され、穴の部分を遡れる。
    await vi.waitFor(() => expect(latest?.olderCursor).toBe('cursor-8'));
    expect(latest?.events.map((item) => item.id)).toEqual([8, 9]);
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6, 7, 8, 9]),
    );
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([
        3, 4, 5, 6, 7, 8, 9,
      ]),
    );
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9,
      ]),
    );
    expect(befores).toEqual([
      'cursor-5',
      'cursor-3',
      'cursor-8',
      'cursor-5',
      'cursor-3',
    ]);
  });

  // 【補足】穴の幅がちょうど 1 id（境界値）でも穴として扱うことを検証する。
  it('adopts the window cursor when the hole is exactly one id wide', async () => {
    let deliverGap!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before === 'cursor-5') {
          return Promise.resolve({
            events: [event(3), event(4)],
            olderCursor: 'cursor-3',
            lastEventId: 6,
          });
        }
        if (request.before === 'cursor-6') {
          return Promise.resolve({
            events: [event(5)],
            olderCursor: 'cursor-5',
            lastEventId: 7,
          });
        }
        return Promise.resolve(
          getTranscript.mock.calls.length === 1
            ? {
                events: [event(5), event(6)],
                olderCursor: 'cursor-5',
                lastEventId: 6,
              }
            : // Exactly one id (5) between the paged pages and the window.
              // ページ済みのページとウィンドウの間にちょうど 1 つの id（5）がある。
              {
                events: [event(6), event(7)],
                olderCursor: 'cursor-6',
                lastEventId: 7,
              },
        );
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 6) {
          await gapGate;
          yield { ...event(6), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]),
    );
    await act(async () => {
      await latest!.loadOlder();
    });

    deliverGap();

    // The hole is exactly one id wide — still a hole.
    // 穴の幅はちょうど 1 id — それでも穴である。
    await vi.waitFor(() => expect(latest?.olderCursor).toBe('cursor-6'));
    expect(latest?.events.map((item) => item.id)).toEqual([6, 7]);
    await act(async () => {
      await latest!.loadOlder();
    });
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([3, 4, 5, 6, 7]),
    );
  });

  // 【補足】gap でカーソルが動いた後のページ再取得中に、2 回目の gap でカーソルがさらに動いた場合、
  // 再取得は 1 回までという上限を守り、2 度古くなったページを破棄することを検証する。gate の Promise で応答のタイミングを制御している。
  it('discards the retried page when a second gap moves the cursor again', async () => {
    let deliverGap!: () => void;
    let deliverGap2!: () => void;
    let releasePage!: () => void;
    let releasePage2!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    const gapGate2 = new Promise<void>((resolve) => {
      deliverGap2 = resolve;
    });
    const pageGate = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    const pageGate2 = new Promise<void>((resolve) => {
      releasePage2 = resolve;
    });
    const befores: Array<string | undefined> = [];
    let snapshotCalls = 0;
    let subscribeCalls = 0;
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before) befores.push(request.before);
        if (request.before === 'cursor-5') {
          return pageGate.then(() => ({
            events: [event(3), event(4)],
            olderCursor: 'cursor-3',
            lastEventId: 6,
          }));
        }
        if (request.before === 'cursor-8') {
          return pageGate2.then(() => ({
            events: [event(6), event(7)],
            olderCursor: 'cursor-6',
            lastEventId: 9,
          }));
        }
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return Promise.resolve({
            events: [event(5), event(6)],
            olderCursor: 'cursor-5',
            lastEventId: 6,
          });
        }
        if (snapshotCalls === 2) {
          return Promise.resolve({
            events: [event(8), event(9)],
            olderCursor: 'cursor-8',
            lastEventId: 9,
          });
        }
        return Promise.resolve({
          events: [event(11), event(12)],
          olderCursor: 'cursor-11',
          lastEventId: 12,
        });
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          await gapGate;
          yield { ...event(6), type: 'stream_gap' };
          return;
        }
        if (subscribeCalls === 2) {
          await gapGate2;
          yield { ...event(9), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]),
    );
    act(() => {
      void latest!.loadOlder();
    });
    deliverGap();
    await vi.waitFor(() => expect(latest?.olderCursor).toBe('cursor-8'));

    // Release the first page: the retry against the moved cursor starts.
    // 最初のページを解放する: 動いたカーソルに対する再取得が始まる。
    await act(async () => {
      releasePage();
      await pageGate;
    });
    // A second gap moves the cursor again while the retry is in flight.
    // 再取得の実行中に、2 回目の gap がカーソルをさらに動かす。
    deliverGap2();
    await vi.waitFor(() => expect(latest?.olderCursor).toBe('cursor-11'));
    await act(async () => {
      releasePage2();
      await pageGate2;
    });

    // The retry bound holds: no third fetch, and the twice-stale page is
    // discarded.
    //
    // 日本語
    // 再取得の上限は守られる: 3 回目の取得は無く、2 度古くなったページは破棄される。
    await vi.waitFor(() => expect(latest?.loadingOlder).toBe(false));
    expect(befores).toEqual(['cursor-5', 'cursor-8']);
    expect(latest?.events.map((item) => item.id)).toEqual([11, 12]);
  });

  // 【補足】パネルの reload() でページング状態（pagedHead など）がリセットされることを検証する。
  it('resets the paging state when the panel reloads', async () => {
    let deliverGap!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    let snapshotCalls = 0;
    let subscribeCalls = 0;
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before === 'cursor-50') {
          // The first generation's page tops out at event 49.
          // 最初の世代のページはイベント 49 が最上端。
          return Promise.resolve({
            events: [event(48), event(49)],
            olderCursor: 'cursor-48',
            lastEventId: 51,
          });
        }
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return Promise.resolve({
            events: [event(50), event(51)],
            olderCursor: 'cursor-50',
            lastEventId: 51,
          });
        }
        if (snapshotCalls === 2) {
          // The reload re-reads the transcript: its window covers event 49.
          // リロードで transcript を読み直す: そのウィンドウはイベント 49 を含む。
          return Promise.resolve({
            events: [event(49), event(50)],
            olderCursor: 'cursor-49',
            lastEventId: 50,
          });
        }
        return Promise.resolve({
          events: [event(50), event(51)],
          olderCursor: 'cursor-50',
          lastEventId: 51,
        });
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 2) {
          await gapGate;
          yield { ...event(request.lastEventId ?? 0), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([50, 51]),
    );
    await act(async () => {
      await latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([48, 49, 50, 51]),
    );

    // Reload: the effect re-enters and the paging state must reset.
    // リロード: effect が再実行され、ページング状態はリセットされなければならない。
    await act(async () => {
      latest!.reload();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([49, 50]),
    );

    deliverGap();

    // The stale pagedHead (49) is adjacent to the new window (50): without
    // the reset, the reload's window edge event 49 would be retained.
    //
    // 日本語
    // 古い pagedHead（49）は新しいウィンドウ（50）と隣接している。リセットが無いと、リロードのウィンドウ端のイベント 49 が残ってしまう。
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([50, 51]),
    );
    expect(latest?.olderCursor).toBe('cursor-50');
  });

  // 【補足】gap でカーソルが動いた後にページ取得が失敗した場合、クリックを黙って捨てず、新しいカーソルで 1 回だけ再試行することを検証する。
  it('retries a failed page fetch once when a gap moved the cursor', async () => {
    let deliverGap!: () => void;
    let failPage!: (error: Error) => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    const pageGate = new Promise<never>((_resolve, reject) => {
      failPage = (error) => reject(error);
    });
    const befores: Array<string | undefined> = [];
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before) befores.push(request.before);
        if (request.before === 'cursor-5') {
          return pageGate;
        }
        if (request.before === 'cursor-8') {
          return Promise.resolve({
            events: [event(6), event(7)],
            olderCursor: 'cursor-6',
            lastEventId: 9,
          });
        }
        return Promise.resolve(
          befores.length === 0
            ? {
                events: [event(5), event(6)],
                olderCursor: 'cursor-5',
                lastEventId: 6,
              }
            : {
                events: [event(8), event(9)],
                olderCursor: 'cursor-8',
                lastEventId: 9,
              },
        );
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 6) {
          await gapGate;
          yield { ...event(6), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]),
    );
    act(() => {
      void latest!.loadOlder();
    });
    deliverGap();
    await vi.waitFor(() => expect(latest?.olderCursor).toBe('cursor-8'));

    // The first fetch rejects after the cursor moved: the click is retried
    // once against the new cursor instead of vanishing silently.
    //
    // 日本語
    // 最初の取得はカーソルが動いた後に reject する: クリックは黙って消えるのではなく、新しいカーソルで 1 回再試行される。
    await act(async () => {
      failPage(new Error('older page fetch failed (502)'));
      await pageGate.catch(() => undefined);
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([6, 7, 8, 9]),
    );
    expect(befores).toEqual(['cursor-5', 'cursor-8']);
    expect(latest?.error).toBeUndefined();
  });

  // 【補足】停滞（stall）の間にイベントが届いた場合は連続カウントがリセットされ、警告が出ないことを検証する。
  it('does not count stalls separated by delivered events', async () => {
    vi.useFakeTimers();
    let subscribeCalls = 0;
    let streamed = 2;
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(() =>
      Promise.resolve({ events: [event(1)], lastEventId: streamed }),
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls <= 5) {
          if (subscribeCalls >= 3) {
            // A real event between stalls: the counter resets.
            // 停滞の間に本物のイベントが届く: カウンタはリセットされる。
            streamed += 1;
            yield event(streamed);
          }
          yield { ...event(request.lastEventId ?? 0), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    try {
      // stall, stall, then every connection delivers an event before its
      // gap — never three stalls in a row.
      //
      // 日本語
      // 停滞、停滞、その後はどの接続も gap の前にイベントを届ける — 3 回連続の停滞にはならない。
      for (let round = 0; round < 8; round++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3000);
        });
      }
      expect(latest?.error).toBeUndefined();
      expect(subscribeCalls).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】カーソルを前進させる再同期を挟んだ停滞は連続とみなさないことを検証する。
  it('does not count stalls separated by an advancing resync', async () => {
    vi.useFakeTimers();
    let snapshotCalls = 0;
    let subscribeCalls = 0;
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(() => {
      snapshotCalls += 1;
      return Promise.resolve(
        snapshotCalls === 4
          ? // The third gap's resync advances the head: counter resets.
            // 3 回目の gap の再同期は先頭を進める: カウンタはリセットされる。
            { events: [event(1), event(2), event(3)], lastEventId: 3 }
          : { events: [event(1), event(2)], lastEventId: 2 },
      );
    });
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls <= 5) {
          yield { ...event(request.lastEventId ?? 0), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    try {
      // stall, stall, [advance resets], stall, stall — never three in a row.
      // 停滞、停滞、[前進でリセット]、停滞、停滞 — 3 回連続にはならない。
      for (let round = 0; round < 8; round++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3000);
        });
      }
      expect(latest?.error).toBeUndefined();
      expect(subscribeCalls).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】gap をまたいで実行中だったページ取得は破棄され、新しいカーソルで 1 回再発行されることを検証する。
  it('retries a page fetch once when a gap moved the cursor', async () => {
    let deliverGap!: () => void;
    let releasePage!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    const pageGate = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    const befores: Array<string | undefined> = [];
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before) befores.push(request.before);
        if (request.before === 'cursor-5') {
          // The page stays in flight across the gap.
          // ページは gap をまたいで実行中のまま。
          return pageGate.then(() => ({
            events: [event(3), event(4)],
            olderCursor: 'cursor-3',
            lastEventId: 6,
          }));
        }
        if (request.before === 'cursor-8') {
          return Promise.resolve({
            events: [event(6), event(7)],
            olderCursor: 'cursor-6',
            lastEventId: 9,
          });
        }
        return Promise.resolve(
          befores.length === 0
            ? {
                events: [event(5), event(6)],
                olderCursor: 'cursor-5',
                lastEventId: 6,
              }
            : // The gap window moved the paging cursor forward.
              // gap のウィンドウがページングカーソルを前に進めた。
              {
                events: [event(8), event(9)],
                olderCursor: 'cursor-8',
                lastEventId: 9,
              },
        );
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 6) {
          await gapGate;
          yield { ...event(6), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]),
    );
    act(() => {
      void latest!.loadOlder();
    });
    deliverGap();
    await vi.waitFor(() => expect(latest?.olderCursor).toBe('cursor-8'));

    await act(async () => {
      releasePage();
      await pageGate;
    });
    // The stale page is discarded and re-issued once against the new cursor.
    // 古いページは破棄され、新しいカーソルで 1 回再発行される。
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([6, 7, 8, 9]),
    );
    expect(befores).toEqual(['cursor-5', 'cursor-8']);
    expect(latest?.olderCursor).toBe('cursor-6');
  });

  // 【補足】gap で全履歴が届いた後に古い loadOlder が失敗しても、そのエラーは表示しない（抑制する）ことを検証する。
  it('suppresses a stale loadOlder failure after a gap lands the full history', async () => {
    let deliverGap!: () => void;
    let failPage!: (error: Error) => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    const pageGate = new Promise<never>((_resolve, reject) => {
      failPage = (error) => reject(error);
    });
    let snapshotCalls = 0;
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before === 'cursor-5') {
          // The page fetch fails after the gap has landed.
          // ページ取得は gap が届いた後に失敗する。
          return pageGate;
        }
        snapshotCalls += 1;
        return Promise.resolve(
          snapshotCalls === 1
            ? {
                events: [event(5), event(6)],
                olderCursor: 'cursor-5',
                lastEventId: 6,
              }
            : {
                events: [event(3), event(4), event(5), event(6), event(7)],
                lastEventId: 7,
              },
        );
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 6) {
          await gapGate;
          yield { ...event(6), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]),
    );
    act(() => {
      void latest!.loadOlder();
    });
    deliverGap();
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([3, 4, 5, 6, 7]),
    );

    await act(async () => {
      failPage(new Error('older page fetch failed (500)'));
      await pageGate.catch(() => undefined);
    });

    await vi.waitFor(() => expect(latest?.loadingOlder).toBe(false));
    expect(latest?.error).toBeUndefined();
    expect(latest?.events.map((item) => item.id)).toEqual([3, 4, 5, 6, 7]);
    expect(latest?.olderCursor).toBeUndefined();
  });

  // 【補足】古いページ取得の失敗はエラーとして表示されるが、次のページ取得の成功で消えることを検証する。
  it('shows a failed older-page fetch and retires it on the next page', async () => {
    let failPage!: (error: Error) => void;
    const pageGate = new Promise<never>((_resolve, reject) => {
      failPage = (error) => reject(error);
    });
    let pageAttempts = 0;
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) => {
        if (request.before === 'cursor-5') {
          pageAttempts += 1;
          return pageAttempts === 1
            ? pageGate
            : Promise.resolve({ events: [event(3), event(4)], lastEventId: 6 });
        }
        return Promise.resolve({
          events: [event(5), event(6)],
          olderCursor: 'cursor-5',
          lastEventId: 6,
        });
      },
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { signal?: AbortSignal },
      ) {
        // Older than the snapshot head: ignored, keeps require-yield happy.
        // スナップショットの先頭より古いので無視される。require-yield（generator 内に yield が必要という lint ルール）を満たすためのもの。
        yield event(1);
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]),
    );
    act(() => {
      void latest!.loadOlder();
    });
    await act(async () => {
      failPage(new Error('older page fetch failed (500)'));
      await pageGate.catch(() => undefined);
    });

    // The failed click is a transcript-leg record: surfaced, not sticky.
    // 失敗したクリックは transcript leg の記録: 表示はされるが、残り続ける（sticky）わけではない。
    await vi.waitFor(() => expect(latest?.loadingOlder).toBe(false));
    expect(latest?.error).toBe('older page fetch failed (500)');
    expect(latest?.stoppedReason).toBeUndefined();
    expect(latest?.stoppedLeg).toBeUndefined();
    expect(latest?.events.map((item) => item.id)).toEqual([5, 6]);
    expect(latest?.olderCursor).toBe('cursor-5');

    // The next successful page read retires its own leg's record.
    // 次のページ読み取りの成功が、自分の leg の記録を消す。
    await act(async () => {
      void latest!.loadOlder();
    });
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([3, 4, 5, 6]),
    );
    expect(latest?.error).toBeUndefined();
  });

  // 【補足】失敗したページ取得の表示は、その後の概要ポーリング成功では消えないことを検証する。
  it('keeps a failed page fetch visible through later summary polls', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
        (_sessionId, request) =>
          request.before
            ? Promise.reject(
                Object.assign(new Error('page failed'), { status: 500 }),
              )
            : Promise.resolve({
                events: [event(5), event(6)],
                olderCursor: 'cursor-5',
                lastEventId: 6,
              }),
      );
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript,
        async *subscribeEvents(
          _sessionId: string,
          request: { signal?: AbortSignal },
        ) {
          yield event(1);
          await new Promise((resolve) =>
            request.signal?.addEventListener('abort', resolve),
          );
        },
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]);

      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBe('page failed');
      // Two healthy poll successes inside this window must not erase the
      // transcript leg's standing record of the failed click.
      //
      // 日本語
      // この時間窓内の 2 回の健全なポーリング成功で、失敗したクリックによる transcript leg の記録を消してはならない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_100);
      });
      expect(provider.getSession.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(latest?.error).toBe('page failed');
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6]);
      expect(latest?.olderCursor).toBe('cursor-5');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】ページ取得の失敗（404 など）は一回限りの証拠として扱い、終端判定（stoppedReason）にはしないことを検証する。
  it('records a failed page fetch without claiming a terminal verdict', async () => {
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
      (_sessionId, request) =>
        request.before
          ? Promise.reject(
              Object.assign(new Error('The Session was not found.'), {
                status: 404,
              }),
            )
          : Promise.resolve({
              events: [event(5), event(6)],
              olderCursor: 'cursor-5',
              lastEventId: 6,
            }),
    );
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { signal?: AbortSignal },
      ) {
        yield event(7);
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6, 7]),
    );

    await act(async () => {
      await latest!.loadOlder();
    });
    // A failed click is one-off evidence: it surfaces the click's own
    // message but never claims the transcript is terminally gone — a
    // failover 404 on a live session must not stick as a verdict; the
    // poll certifies a genuinely gone session on its own leg.
    //
    // 日本語
    // 失敗したクリックは一回限りの証拠: クリック自身のメッセージは表示するが、transcript が終端的に消えたとは決して主張しない —
    // 生きているセッションでのフェイルオーバー時の 404 が判定として残ってはならない。本当に消えたセッションはポーリングが自分の leg で証明する。
    expect(latest?.stoppedReason).toBeUndefined();
    expect(latest?.stoppedLeg).toBeUndefined();
    expect(latest?.error).toBe('The Session was not found.');
    expect(latest?.olderCursor).toBe('cursor-5');
  });

  // 【補足】gap 再同期の終端判定は、ページ取得の失敗で格下げされず、ストリームが新しいイベントを届けるまで残ることを検証する。
  it('keeps a resync verdict standing through a failed page fetch until the stream delivers again', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let snapshotCalls = 0;
      let subscribeCalls = 0;
      const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(
        (_sessionId, request) => {
          if (request.before)
            return Promise.reject(new Error('older page fetch failed (500)'));
          snapshotCalls += 1;
          return snapshotCalls === 1
            ? Promise.resolve({
                events: [event(5), event(6)],
                olderCursor: 'cursor-5',
                lastEventId: 6,
              })
            : Promise.reject(
                Object.assign(new Error('history pruned'), { status: 404 }),
              );
        },
      );
      const provider = {
        getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        getTranscript,
        async *subscribeEvents(
          _sessionId: string,
          request: { signal?: AbortSignal },
        ) {
          subscribeCalls += 1;
          if (subscribeCalls === 1) {
            yield { ...event(6), type: 'stream_gap' };
            return;
          }
          yield event(7);
          await new Promise((resolve) =>
            request.signal?.addEventListener('abort', resolve),
          );
        },
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      // The gap resync's definite answer stands as the transcript leg's
      // terminal verdict while the stream recovers around it.
      //
      // 日本語
      // gap 再同期の確定応答は、ストリームが周りで回復する間も transcript leg の終端判定として残る。
      expect(latest?.stoppedReason).toBe('history pruned');
      expect(latest?.stoppedLeg).toBe('transcript');

      // The failed click is a weaker later failure on the same leg: the
      // standing resync verdict must not be downgraded by it.
      //
      // 日本語
      // 失敗したクリックは同じ leg での、より弱い後の失敗: 既存の再同期判定がそれで格下げされてはならない。
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.stoppedReason).toBe('history pruned');
      expect(latest?.stoppedLeg).toBe('transcript');

      // The stream then recovers with a genuinely new frame and never gaps
      // again: the live delivery retires the verdict.
      //
      // 日本語
      // その後ストリームは本当に新しいフレームで回復し、二度と gap にならない: ライブの到着が判定を消す。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(latest?.events.map((item) => item.id)).toEqual([5, 6, 7]);
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.stoppedLeg).toBeUndefined();
      expect(latest?.error).toBeUndefined();
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】ここからは実際の Java プロバイダー（createJavaManagedAgentProvider）に fetch モックを渡す結合寄りのテスト。
  // 壊れた（corrupt）SSE フレームが連続した場合、再同期の経路で transcript を読み直してカーソルを前進させ、回復することを検証する。
  it('recovers past a run of corrupt frames through the resync path', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const transcriptPayload = (lastSequence: number) =>
      JSON.stringify({
        items: [],
        events:
          lastSequence === 2
            ? [JSON.parse(javaDelta(1, 'one')), JSON.parse(javaDelta(2, 'two'))]
            : [
                // The corrupt run 3-6 is absent; the transcript head is 7.
                // 壊れた連続区間 3〜6 は含まれず、transcript の先頭は 7。
                JSON.parse(javaDelta(1, 'one')),
                JSON.parse(javaDelta(2, 'two')),
                JSON.parse(javaDelta(7, 'after')),
              ],
        coveredSequence: lastSequence,
        hasMore: false,
        lastSequence,
      });
    let transcriptCalls = 0;
    const streamCursors: Array<unknown> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const path = String(url);
      if (path.endsWith('/sessions/get')) {
        return new Response(javaSessionPayload(2), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (path.endsWith('/transcript/query')) {
        transcriptCalls += 1;
        return new Response(transcriptPayload(transcriptCalls === 1 ? 2 : 7), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (path.endsWith('/events/stream')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        streamCursors.push(body['afterSequence']);
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (body['afterSequence'] === 2) {
              controller.enqueue(
                encoder.encode(
                  corrupt(3) + corrupt(4) + corrupt(5) + corrupt(6),
                ),
              );
            }
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    mountReact(<Probe provider={provider} />);
    await flushReact();

    // The corrupt-run detection, resync fetch and merge each dispatch on
    // their own macrotask; give the act batcher one wall-clock boundary to
    // settle before asserting.
    //
    // 日本語
    // 壊れた連続区間の検出、再同期の取得、統合はそれぞれ別のマクロタスクで実行される。
    // 検証の前に、act のバッチ処理が落ち着くよう実時間の境界を 1 つ与える。
    await new Promise((resolve) => setTimeout(resolve, 50));

    // The budget trip resyncs: the transcript is re-read, the cursor moves
    // past the whole corrupt run, and the event behind it renders.
    //
    // 日本語
    // 予算（budget）超過で再同期する: transcript が読み直され、カーソルは壊れた区間全体を越え、その後ろのイベントが表示される。
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2, 7]),
    );
    expect(latest?.error).toBeUndefined();
    expect(transcriptCalls).toBe(2);
    expect(streamCursors).toEqual([2, 7]);
  });

  // 【補足】再同期を繰り返してもカーソルが進まない（停滞）場合、3 回連続でエラーを表示し、状態が続く間は表示し続けることを検証する。
  it('surfaces an error when repeated resyncs cannot advance the cursor', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      const path = String(url);
      if (path.endsWith('/sessions/get')) {
        return new Response(javaSessionPayload(2), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (path.endsWith('/transcript/query')) {
        // The transcript head never advances past the corrupt run.
        // transcript の先頭は壊れた区間より先に進まない。
        return new Response(
          JSON.stringify({
            items: [],
            events: [
              JSON.parse(javaDelta(1, 'one')),
              JSON.parse(javaDelta(2, 'two')),
            ],
            coveredSequence: 2,
            hasMore: false,
            lastSequence: 2,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (path.endsWith('/events/stream')) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(corrupt(3) + corrupt(4) + corrupt(5) + corrupt(6)),
            );
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    mountReact(<Probe provider={provider} />);
    await flushReact();

    try {
      // The first stall resubscribes after one 3s pause; each further stall
      // takes another. The third consecutive stall surfaces the error.
      //
      // 日本語
      // 最初の停滞は 3 秒の待機 1 回の後に再購読し、以降の停滞ごとにもう 1 回待つ。3 回連続の停滞でエラーが表示される。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      // The error must not fire on the first two stalls...
      // 最初の 2 回の停滞ではエラーを出してはならない...
      expect(latest?.error).toBeUndefined();
      // ...and fires on exactly the third: one more 3s cadence, no slack.
      // ...そしてちょうど 3 回目で出る: 3 秒の間隔をもう 1 回分、余裕無し。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toMatch(/not advancing/);
      // The error is the only user-visible signal of the stall: it must
      // persist while the condition persists, not flash for one cadence.
      //
      // 日本語
      // エラーは停滞を知らせる唯一のユーザー向け表示: 1 間隔だけ点滅するのではなく、状態が続く間は表示され続けなければならない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toMatch(/not advancing/);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】再同期でカーソルが前進したら、停滞エラーが消えることを検証する。
  it('clears the stall error once a resync advances the cursor', async () => {
    vi.useFakeTimers();
    let snapshotCalls = 0;
    let subscribeCalls = 0;
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(() => {
      snapshotCalls += 1;
      // The fifth call is the fourth gap's resync: it finally advances.
      // 5 回目の呼び出しは 4 回目の gap の再同期で、ようやく前進する。
      return Promise.resolve(
        snapshotCalls <= 4
          ? { events: [event(1), event(2)], lastEventId: 2 }
          : { events: [event(1), event(2), event(3)], lastEventId: 3 },
      );
    });
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls <= 4) {
          yield { ...event(request.lastEventId ?? 0), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    try {
      // Three consecutive stalls surface the error.
      // 3 回連続の停滞でエラーが表示される。
      for (let round = 0; round < 8 && latest?.error === undefined; round++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3000);
        });
      }
      expect(latest?.error).toMatch(/not advancing/);
      expect(latest?.stoppedReason).toBeUndefined();

      // An advancing resync retires the stream leg's own record.
      // 前進する再同期は stream leg 自身の記録を消す。
      for (let round = 0; round < 8 && latest?.error !== undefined; round++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3000);
        });
      }
      expect(latest?.error).toBeUndefined();
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2, 3]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】停滞中に概要ポーリングが成功しても停滞警告は消えないことを検証する（ポーリングが消せるのは自分が出したエラーだけ）。
  it('keeps the stall alert when the summary poll succeeds mid-stall', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let streamHangs = false;
    let blipNextSummary = false;
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      const path = String(url);
      if (path.endsWith('/sessions/get')) {
        if (blipNextSummary) {
          blipNextSummary = false;
          return new Response(
            JSON.stringify({ error: { code: 'boom', message: 'boom-blip' } }),
            { status: 500, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(javaSessionPayload(2), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (path.endsWith('/transcript/query')) {
        return new Response(
          JSON.stringify({
            items: [],
            events: [
              JSON.parse(javaDelta(1, 'one')),
              JSON.parse(javaDelta(2, 'two')),
            ],
            coveredSequence: 2,
            hasMore: false,
            lastSequence: 2,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (path.endsWith('/events/stream')) {
        if (streamHangs) {
          // A resubscribe that never yields again: no further gap can
          // re-assert the alert from the stream side.
          //
          // 日本語
          // 二度と yield しない再購読: ストリーム側から警告を再表示する gap はもう起きない。
          return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
            status: 200,
          });
        }
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(corrupt(3) + corrupt(4) + corrupt(5) + corrupt(6)),
            );
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe />));

    try {
      // Three stalls assert the alert.
      // 3 回の停滞で警告が出る。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      expect(latest?.error).toMatch(/not advancing/);
      // Freeze the stream mid-stall while the 3s summary poll keeps
      // succeeding: the poll may only clear errors it raised itself, so
      // the alert must survive several poll cadences untouched.
      //
      // 日本語
      // 停滞中にストリームを止め、3 秒ごとの概要ポーリングは成功し続ける。ポーリングが消せるのは自分が出したエラーだけなので、
      // 警告は何回ポーリングしても無傷で残らなければならない。
      streamHangs = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      expect(latest?.error).toMatch(/not advancing/);
      // The stream is parked for good now, so every summary fetch is the
      // poll's. A blip occupies the field for one cadence; the next success
      // may only clear that — the still-current stall alert comes back.
      //
      // 日本語
      // ストリームは完全に止まったので、以降の概要取得はすべてポーリングによるもの。一時的な失敗（blip）が 1 間隔だけエラー欄を占め、
      // 次の成功が消せるのはそれだけ — まだ有効な停滞警告が再び表示される。
      blipNextSummary = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('boom-blip');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toMatch(/not advancing/);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】再同期の回復取得の一時的失敗は、次の再同期が成功すれば（前進が無くても）消えることを検証する。
  it('clears a transient recovery error once a resync succeeds', async () => {
    vi.useFakeTimers();
    let snapshotCalls = 0;
    const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>(() => {
      snapshotCalls += 1;
      if (snapshotCalls === 2) {
        // The first gap's recovery fetch fails transiently.
        // 最初の gap の回復取得が一時的に失敗する。
        return Promise.reject(
          new TypeError('Recovery temporarily unavailable'),
        );
      }
      return Promise.resolve({
        events: [event(1), event(2)],
        lastEventId: 2,
      });
    });
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript,
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if ((request.lastEventId ?? 0) === 2) {
          yield { ...event(2), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={provider} />);
    await flushReact();

    try {
      // The first gap's recovery fetch rejects during the initial microtask
      // chain — before any timer fires.
      //
      // 日本語
      // 最初の gap の回復取得は、初期のマイクロタスク連鎖の中で reject する — タイマーが発火する前に。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toMatch(/Recovery temporarily unavailable/);
      // The next gap's resync succeeds (same head — no progress): the
      // transient error must clear even though the stall guard did not fire.
      //
      // 日本語
      // 次の gap の再同期は成功する（先頭は同じ — 前進無し）。停滞ガードは発火していないが、一時的エラーは消えなければならない。
      for (let round = 0; round < 6 && latest?.error !== undefined; round++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3000);
        });
      }
      expect(latest?.error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】後の再同期で transcript 読み取りが成功すれば、古い再同期の判定が消えることを検証する（session 読み取りが 500 でも）。
  it('retires a stale resync verdict when a later resync fulfills the transcript read', async () => {
    vi.useFakeTimers();
    const restoreBackoff = deterministicBackoff();
    try {
      let snapshotCalls = 0;
      let subscribeCalls = 0;
      let sessionCalls = 0;
      const provider = {
        getSession: vi.fn(() => {
          sessionCalls += 1;
          return sessionCalls <= 2
            ? Promise.resolve({ sessionId: 'session-1' })
            : Promise.reject(
                Object.assign(new Error('server busy'), { status: 500 }),
              );
        }),
        getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(() => {
          snapshotCalls += 1;
          return snapshotCalls === 2
            ? Promise.reject(
                Object.assign(new Error('history pruned'), { status: 404 }),
              )
            : Promise.resolve(transcript(1));
        }),
        async *subscribeEvents(
          _sessionId: string,
          request: { lastEventId?: number },
        ) {
          subscribeCalls += 1;
          yield { ...event(request.lastEventId ?? 0), type: 'stream_gap' };
        },
      } as unknown as ManagedAgentProvider;
      mountReact(<Probe provider={provider} />);
      await flushReact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.stoppedReason).toBe('history pruned');
      expect(latest?.stoppedLeg).toBe('transcript');
      // The next resync settles [session 500, transcript ok]: the
      // fulfilled transcript read is its own leg's success evidence and
      // must retire the stale verdict before the session-leg throw
      // discards it.
      //
      // 日本語
      // 次の再同期は [session 500, transcript 成功] で確定する。成功した transcript 読み取りは自分の leg の成功の証拠であり、
      // session leg の throw がそれを捨てる前に、古い判定を消さなければならない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(subscribeCalls).toBe(2);
      expect(latest?.stoppedReason).toBeUndefined();
      expect(latest?.stoppedLeg).toBeUndefined();
      expect(latest?.error).toBe('server busy');
    } finally {
      restoreBackoff();
      vi.useRealTimers();
    }
  });

  // 【補足】ストリームで届いた保留中アクション（action.updated）のフレームが壊れていた場合、黙って飛ばさず再同期して
  // アクションイベントを復元することを検証する（承認待ちなどの操作が消えると UI が先に進めなくなるため）。
  it('restores a pending action whose streamed frame was corrupt', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let transcriptCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const path = String(url);
      if (path.endsWith('/sessions/get')) {
        return new Response(javaSessionPayload(2), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (path.endsWith('/transcript/query')) {
        transcriptCalls += 1;
        return new Response(
          JSON.stringify(
            transcriptCalls === 1
              ? {
                  items: [],
                  events: [
                    JSON.parse(javaDelta(1, 'one')),
                    JSON.parse(javaDelta(2, 'two')),
                  ],
                  coveredSequence: 2,
                  hasMore: false,
                  lastSequence: 2,
                }
              : {
                  items: [],
                  events: [
                    JSON.parse(javaDelta(1, 'one')),
                    JSON.parse(javaDelta(2, 'two')),
                    {
                      sequence: 3,
                      eventId: 'evt_3',
                      sessionId: 'session-1',
                      turnId: 'turn-1',
                      type: 'action.updated',
                      createdAt: 3,
                      data: { actionId: 'act-1', state: 'requested' },
                      terminal: false,
                    },
                    JSON.parse(javaDelta(4, 'four')),
                  ],
                  coveredSequence: 4,
                  hasMore: false,
                  lastSequence: 4,
                },
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (path.endsWith('/events/stream')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (body['afterSequence'] === 2) {
              // The persisted action.updated frame at sequence 3 is corrupt.
              // 永続化された sequence 3 の action.updated フレームが壊れている。
              controller.enqueue(
                encoder.encode(
                  'id: 3\r\nevent: action.updated\r\ndata: {"sequence":3,"eventId":"evt_3"\r\n\r\n',
                ),
              );
            }
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    mountReact(<Probe provider={provider} />);
    await flushReact();

    // The corrupt action frame triggers a resync instead of a silent skip:
    // the transcript is re-read and the action event is restored.
    //
    // 日本語
    // 壊れたアクションフレームは黙って飛ばすのではなく再同期を引き起こす: transcript が読み直され、アクションイベントが復元される。
    await vi.waitFor(() => expect(transcriptCalls).toBe(2));
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2, 3, 4]),
    );
    expect(latest?.events[2]?.type).toBe('action_updated');
    expect(latest?.error).toBeUndefined();
  });

  // 【補足】通常の（アクションではない）壊れたフレームは飛ばし、後続の正常なイベントを表示し続けることを検証する。
  it('skips a corrupt streamed frame and keeps rendering later events', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const streamBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const path = String(url);
      if (path.endsWith('/sessions/get')) {
        return new Response(javaSessionPayload(2), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (path.endsWith('/transcript/query')) {
        return new Response(
          JSON.stringify({
            items: [],
            events: [
              JSON.parse(javaDelta(1, 'one')),
              JSON.parse(javaDelta(2, 'two')),
            ],
            coveredSequence: 2,
            hasMore: false,
            lastSequence: 2,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (path.endsWith('/events/stream')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        streamBodies.push(body);
        // The persisted frame at sequence 3 is corrupt; a valid frame sits
        // behind it at sequence 4. Later resubscribes get an empty stream.
        //
        // 日本語
        // 永続化された sequence 3 のフレームは壊れていて、その後ろの sequence 4 に正常なフレームがある。以降の再購読は空のストリームを受け取る。
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (body['afterSequence'] === 2) {
              controller.enqueue(
                encoder.encode(
                  'id: 3\r\nevent: item.output_text.delta\r\ndata: {"sequence":3,"eventId":"evt_3"\r\n\r\n' +
                    sseFrame(4, 'after-corrupt'),
                ),
              );
            }
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    mountReact(<Probe provider={provider} />);
    await flushReact();

    // The corrupt frame is skipped: the valid event behind it renders, and
    // the panel is not wedged on an error.
    //
    // 日本語
    // 壊れたフレームは飛ばされる: その後ろの正常なイベントが表示され、パネルがエラーで固まることはない。
    await vi.waitFor(() =>
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2, 4]),
    );
    expect(latest?.error).toBeUndefined();
    // The single stream request started from the snapshot cursor.
    // ストリームのリクエストはスナップショットのカーソルから 1 回だけ開始された。
    expect(streamBodies).toHaveLength(1);
    expect(streamBodies[0]?.['afterSequence']).toBe(2);
  });

  // 【補足】ポーリングとストリームが同じ文言のエラーを出した場合でも、消してよいかはメッセージの一致ではなく所有者（leg）で決まり、
  // ストリームの正常パス（clean pass）が自分のエラーを消せることを検証する。
  it('clears the stream error on its clean pass even when the poll raised the identical message', async () => {
    vi.useFakeTimers();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let subscribeCalls = 0;
    let getSessionCalls = 0;
    const provider = {
      // #1 the initial snapshot, #2 the poll's failure, #3 parks the poll
      // for good, #4 the stream's clean pass.
      //
      // 日本語
      // #1 は初期スナップショット、#2 はポーリングの失敗、#3 はポーリングを止めたまま待機させ、#4 はストリームの正常パス。
      getSession: vi.fn(async () => {
        getSessionCalls += 1;
        if (getSessionCalls === 2) throw new TypeError('Failed to fetch');
        if (getSessionCalls === 3) await new Promise(() => {});
        return { sessionId: 'session-1' };
      }),
      getTranscript: vi
        .fn<ManagedAgentProvider['getTranscript']>()
        .mockResolvedValue({ events: [event(1)], lastEventId: 1 }),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          await firstGate;
          throw new TypeError('Failed to fetch');
        }
        if (subscribeCalls === 2) {
          await secondGate;
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBeUndefined();
      // The poll fails first; the stream loop fails with the same message.
      // まずポーリングが失敗し、ストリームループも同じメッセージで失敗する。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('Failed to fetch');
      await act(async () => {
        releaseFirst();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBe('Failed to fetch');
      // The next cadence parks the poll inside getSession (#3) and starts
      // the stream's clean pass, held on its gate: ownership, not the
      // identical message text, decides what the pass may clear.
      //
      // 日本語
      // 次の間隔でポーリングは getSession（#3）の中で待機し、ストリームの正常パスが始まりゲートで止まる。
      // パスが消せるものを決めるのは所有権であって、メッセージの文字列が同一かどうかではない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      await act(async () => {
        releaseSecond();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBeUndefined();
      expect(latest?.summary).toEqual({ sessionId: 'session-1' });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ポーリングが健全でも、ストリームの失敗表示はストリーム自身が回復するまで残ることを検証する。
  it('keeps the stream failure beside healthy polls until the stream itself recovers', async () => {
    vi.useFakeTimers();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let subscribeCalls = 0;
    let getSessionCalls = 0;
    const provider = {
      // #2 is the poll's failure; every other summary fetch succeeds.
      // #2 はポーリングの失敗。それ以外の概要取得はすべて成功する。
      getSession: vi.fn(async () => {
        getSessionCalls += 1;
        if (getSessionCalls === 2) throw new TypeError('Failed to fetch');
        return { sessionId: 'session-1' };
      }),
      getTranscript: vi
        .fn<ManagedAgentProvider['getTranscript']>()
        .mockResolvedValue({ events: [event(1)], lastEventId: 1 }),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          await firstGate;
          throw new TypeError('Failed to fetch');
        }
        if (subscribeCalls === 2) {
          await secondGate;
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      // The poll raises the message first; the stream raises it after, and
      // the stream owns the banner from that write on.
      //
      // 日本語
      // 先にポーリングがメッセージを出し、後でストリームが同じものを出す。その書き込み以降、表示の所有者はストリーム。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('Failed to fetch');
      await act(async () => {
        releaseFirst();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBe('Failed to fetch');
      // Repeated poll successes prove only the poll healthy: the stream's
      // banner stays while the stream is down.
      //
      // 日本語
      // ポーリングの成功を繰り返しても証明されるのはポーリングの健全さだけ: ストリームが落ちている間、ストリームの表示は残る。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('Failed to fetch');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('Failed to fetch');
      // The stream's own clean pass ends its condition and clears it.
      // ストリーム自身の正常パスがその状態を終わらせ、表示を消す。
      await act(async () => {
        releaseSecond();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ストリームの正常パスが続いても、ページング失敗の表示は消えないことを検証する（それを消せるのはページングの成功だけ）。
  it('keeps a paging failure when a clean stream pass follows', async () => {
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    let subscribeCalls = 0;
    let cursorGone = true;
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(
        (_sessionId, request) => {
          if (request.before === 'cursor-1')
            return cursorGone
              ? Promise.reject(new Error('Managed Agent request failed (410)'))
              : // The retried page is empty and carries no older cursor.
                // 再試行したページは空で、古いカーソルを持たない。
                Promise.resolve({ events: [], lastEventId: 1 });
          return Promise.resolve({
            events: [event(1)],
            olderCursor: 'cursor-1',
            lastEventId: 1,
          });
        },
      ),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          await streamGate;
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe />));

    await vi.waitFor(() => expect(latest?.olderCursor).toBe('cursor-1'));
    await act(async () => {
      await latest!.loadOlder();
    });
    expect(latest?.error).toBe('Managed Agent request failed (410)');

    // A clean stream pass follows: the paging error is not the stream's to
    // clear, so the dead cursor's banner survives beside healthy data.
    //
    // 日本語
    // ストリームの正常パスが続く: ページングエラーはストリームが消すべきものではないので、死んだカーソルの表示は健全なデータの横に残る。
    const getSessionCalls = provider.getSession.mock.calls.length;
    await act(async () => {
      releaseStream();
    });
    await vi.waitFor(() =>
      expect(provider.getSession.mock.calls.length).toBe(getSessionCalls + 1),
    );
    expect(latest?.error).toBe('Managed Agent request failed (410)');
    expect(latest?.olderCursor).toBe('cursor-1');

    // A successful retry on the same cursor owns the release: the banner it
    // raised clears and the exhausted cursor retires the affordance.
    //
    // 日本語
    // 同じカーソルでの再試行の成功が解除を担う: 自分が出した表示を消し、使い切ったカーソルでページング操作も消える。
    cursorGone = false;
    await act(async () => {
      await latest!.loadOlder();
    });
    expect(latest?.error).toBeUndefined();
    expect(latest?.olderCursor).toBeUndefined();
  });

  // 【補足】ポーリングの一時失敗（blip）で一時的に隠れたページング失敗が、blip が解消されると再び表示されることを検証する。
  it('reveals a still-live paging failure again once a poll blip clears', async () => {
    vi.useFakeTimers();
    let blipNextSummary = false;
    let pagingDown = true;
    let subscribeCalls = 0;
    const provider = {
      getSession: vi.fn(async () => {
        if (blipNextSummary) {
          blipNextSummary = false;
          throw new Error('boom-blip');
        }
        return { sessionId: 'session-1' };
      }),
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(
        (_sessionId, request) =>
          request.before === 'cursor-1' && pagingDown
            ? Promise.reject(new Error('Managed Agent request failed (410)'))
            : Promise.resolve({
                events: [event(1)],
                olderCursor: 'cursor-1',
                lastEventId: 1,
              }),
      ),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) throw new TypeError('Failed to fetch');
        // The reconnect hangs open and silent: the dropped stream's record
        // stays booked, but between live records the newest booking wins
        // the field — the paging failure below is fresher evidence.
        //
        // 日本語
        // 再接続は開いたまま無言で止まる: 切断されたストリームの記録は残るが、生きた記録の中では最新の記録がエラー欄を占める —
        // 下のページング失敗の方が新しい証拠。
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBe('Failed to fetch');
      expect(latest?.olderCursor).toBe('cursor-1');
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBe('Managed Agent request failed (410)');

      // The poll's one-cadence blip occupies the field but must not displace
      // the paging condition: the dead cursor is still dead.
      //
      // 日本語
      // ポーリングの 1 間隔だけの blip はエラー欄を占めるが、ページングの状態を押しのけてはならない: 死んだカーソルはまだ死んでいる。
      blipNextSummary = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('boom-blip');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toBe('Managed Agent request failed (410)');
      expect(latest?.olderCursor).toBe('cursor-1');

      // The dead cursor recovering retires the transcript leg's record:
      // the dropped stream's still-booked failure is the newest standing
      // record again — the record the poll blip masked. The reconnect
      // stays unanswered, so nothing expires it.
      //
      // 日本語
      // 死んだカーソルが回復すると transcript leg の記録が消える。切断されたストリームのまだ残っている失敗が再び最新の生きた記録になる —
      // ポーリングの blip が隠していた記録。再接続は無応答のままなので、何もそれを期限切れにしない。
      pagingDown = false;
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBe('Failed to fetch');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ライブイベントでストリームが前進したら、記録済みのページング状態も消えることを検証する。
  it('drops a booked paging condition when a live event advances the stream', async () => {
    vi.useFakeTimers();
    let releaseEvent!: () => void;
    const eventGate = new Promise<void>((resolve) => {
      releaseEvent = resolve;
    });
    let blipNextSummary = false;
    const provider = {
      getSession: vi.fn(async () => {
        if (blipNextSummary) {
          blipNextSummary = false;
          throw new Error('boom-blip');
        }
        return { sessionId: 'session-1' };
      }),
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(
        (_sessionId, request) =>
          request.before === 'cursor-1'
            ? Promise.reject(new Error('Managed Agent request failed (410)'))
            : Promise.resolve({
                events: [event(1)],
                olderCursor: 'cursor-1',
                lastEventId: 1,
              }),
      ),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        await eventGate;
        yield event(2);
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.olderCursor).toBe('cursor-1');
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBe('Managed Agent request failed (410)');

      // A live event advances the stream: every booked condition ends.
      // ライブイベントがストリームを前進させる: 記録済みのすべての状態が終わる。
      await act(async () => {
        releaseEvent();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2]);
      expect(latest?.error).toBeUndefined();

      // A later poll blip and its recovery must not resurrect the dead
      // cursor's message.
      //
      // 日本語
      // 後のポーリングの blip とその回復で、死んだカーソルのメッセージを復活させてはならない。
      blipNextSummary = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('boom-blip');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】gap 再同期が実行されたら、記録済みのページング状態は消えることを検証する（再同期がウィンドウ状態全体を置き換えるため）。
  it('drops a booked paging condition when a gap resync runs', async () => {
    vi.useFakeTimers();
    let releaseGap!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      releaseGap = resolve;
    });
    let subscribeCalls = 0;
    let blipNextSummary = false;
    const provider = {
      getSession: vi.fn(async () => {
        if (blipNextSummary) {
          blipNextSummary = false;
          throw new Error('boom-blip');
        }
        return { sessionId: 'session-1' };
      }),
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(
        (_sessionId, request) =>
          request.before === 'cursor-1'
            ? Promise.reject(new Error('Managed Agent request failed (410)'))
            : // The resync snapshot never advances the head.
              // 再同期のスナップショットは先頭を進めない。
              Promise.resolve({
                events: [event(1)],
                olderCursor: 'cursor-1',
                lastEventId: 1,
              }),
      ),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          await gapGate;
          yield { ...event(1), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.olderCursor).toBe('cursor-1');
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBe('Managed Agent request failed (410)');

      // A non-advancing gap resync replaces the whole window state: every
      // booked condition ends with it.
      //
      // 日本語
      // 前進しない gap 再同期でもウィンドウ状態全体が置き換えられる: 記録済みのすべての状態がそれとともに終わる。
      await act(async () => {
        releaseGap();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBeUndefined();
      expect(latest?.olderCursor).toBe('cursor-1');

      blipNextSummary = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('boom-blip');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】スナップショットの再試行が成功したら、失敗した試行の記録も破棄されることを検証する。
  it('drops the failed snapshot’s booking when the retry lands', async () => {
    vi.useFakeTimers();
    let firstFailed = false;
    let cursorGone = true;
    const provider = {
      getSession: vi.fn(async () => {
        if (!firstFailed) {
          firstFailed = true;
          throw new TypeError('Failed to fetch');
        }
        return { sessionId: 'session-1' };
      }),
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(
        (_sessionId, request) => {
          if (request.before === 'cursor-1')
            return cursorGone
              ? Promise.reject(new Error('Managed Agent request failed (410)'))
              : Promise.resolve({ events: [], lastEventId: 1 });
          return Promise.resolve({
            events: [event(1)],
            olderCursor: 'cursor-1',
            lastEventId: 1,
          });
        },
      ),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBe('Failed to fetch');

      // The retried snapshot replaces the whole state, including the failed
      // attempt's booking.
      //
      // 日本語
      // 再試行したスナップショットは、失敗した試行の記録も含めて状態全体を置き換える。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBeUndefined();
      expect(latest?.olderCursor).toBe('cursor-1');

      // A paging failure and its successful retry must not reveal the
      // failed attempt's message.
      //
      // 日本語
      // ページング失敗とその再試行の成功で、失敗した試行のメッセージが再表示されてはならない。
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBe('Managed Agent request failed (410)');
      cursorGone = false;
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】run（effect の 1 回の実行）がリロードされたら、記録済みのストリーム失敗も破棄されることを検証する。
  it('drops a booked stream failure when the run reloads', async () => {
    vi.useFakeTimers();
    let failNextSubscribe = true;
    let getSessionCalls = 0;
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    const provider = {
      getSession: vi.fn(async () => {
        getSessionCalls += 1;
        // The reloaded run's initial snapshot parks in flight: a completed
        // snapshot would wipe the carried ledger on its own, so the reset
        // is only observable while it has not landed.
        //
        // 日本語
        // リロードした run の初期スナップショットは実行中のまま待機する。完了したスナップショットはそれだけで持ち越された記録（ledger）を消すので、
        // リセットを観測できるのはスナップショットが届く前だけ。
        if (getSessionCalls === 2) await snapshotGate;
        // The fresh run's first poll blips while its snapshot is parked.
        // 新しい run の最初のポーリングは、スナップショットが待機している間に blip する。
        if (getSessionCalls === 3) throw new Error('boom-blip');
        return { sessionId: 'session-1' };
      }),
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(() =>
        Promise.resolve(transcript(1)),
      ),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if (failNextSubscribe) {
          failNextSubscribe = false;
          throw new TypeError('Failed to fetch');
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBe('Failed to fetch');

      await act(async () => {
        latest!.reload();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // A blip in the fresh run, then its recovery: the old run's stream
      // booking must not be revealed alongside either.
      //
      // 日本語
      // 新しい run での blip とその回復: 古い run のストリームの記録をどちらとも一緒に表示してはならない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('boom-blip');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toBeUndefined();

      await act(async () => {
        releaseSnapshot();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】記録を持たない古いページ読み込みが成功しても、ポーリングのエラー表示は消さないことを検証する。
  it('keeps the poll’s banner when an unbooked older-page load succeeds', async () => {
    vi.useFakeTimers();
    let blipNextSummary = false;
    const provider = {
      getSession: vi.fn(async () => {
        if (blipNextSummary) {
          blipNextSummary = false;
          throw new Error('boom-blip');
        }
        return { sessionId: 'session-1' };
      }),
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(
        (_sessionId, request) =>
          Promise.resolve(
            request.before === 'cursor-1'
              ? { events: [], lastEventId: 1 }
              : {
                  events: [event(1)],
                  olderCursor: 'cursor-1',
                  lastEventId: 1,
                },
          ),
      ),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.olderCursor).toBe('cursor-1');

      // The first poll blips: its banner is booked.
      // 最初のポーリングが blip する: その表示が記録される。
      blipNextSummary = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('boom-blip');

      // A successful older-page load owns no booking: it must not clear the
      // poll's.
      //
      // 日本語
      // 古いページ読み込みの成功は記録を何も所有していない: ポーリングの記録を消してはならない。
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBe('boom-blip');

      // The poll's own recovery clears it.
      // ポーリング自身の回復がそれを消す。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】停滞警告は、古いページ読み込みの成功やポーリングの blip を経ても残ることを検証する。
  it('keeps the stall alert across a successful older-page load and a poll blip', async () => {
    vi.useFakeTimers();
    let subscribeCalls = 0;
    let blipNextSummary = false;
    const provider = {
      getSession: vi.fn(async () => {
        if (blipNextSummary) {
          blipNextSummary = false;
          throw new Error('boom-blip');
        }
        return { sessionId: 'session-1' };
      }),
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(
        (_sessionId, request) =>
          Promise.resolve(
            request.before === 'cursor-0'
              ? { events: [], lastEventId: 1 }
              : {
                  events: [event(1)],
                  olderCursor: 'cursor-0',
                  // The resync head never advances: three stalls assert the
                  // alert.
                  //
                  // 日本語
                  // 再同期の先頭は決して進まない: 3 回の停滞で警告が出る。
                  lastEventId: 1,
                },
          ),
      ),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls <= 3) {
          yield { ...event(1), type: 'stream_gap' };
          return;
        }
        // The stream then hangs: no pass can re-assert the alert.
        // その後ストリームは止まる: もう警告を再表示できるパスは無い。
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      expect(latest?.error).toMatch(/not advancing/);

      // Paging history is not the stall's owner: a successful older-page
      // load must not dismiss the still-current alert.
      //
      // 日本語
      // 履歴のページングは停滞の所有者ではない: 古いページ読み込みの成功で、まだ有効な警告を消してはならない。
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toMatch(/not advancing/);

      // A poll blip occupies the field for one cadence; releasing it
      // reveals the still-armed alert rather than an empty field.
      //
      // 日本語
      // ポーリングの blip は 1 間隔だけエラー欄を占める。それが解消されると空欄ではなく、まだ有効な警告が再び見える。
      blipNextSummary = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('boom-blip');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toMatch(/not advancing/);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ストリームが再び前進したら停滞警告が解除（disarm）され、その後のポーリング blip でも復活しないことを検証する。
  // 前進は「再同期による前進」と「ライブイベント」の 2 通りで確認する。
  it('disarms the stall alert once the stream advances again', async () => {
    vi.useFakeTimers();
    let head = 1;
    let gapsLeft = 0;
    let throwNextSubscribe = false;
    let emitEventId: number | undefined;
    let blipNextSummary = false;
    const provider = {
      getSession: vi.fn(async () => {
        if (blipNextSummary) {
          blipNextSummary = false;
          throw new Error('boom-blip');
        }
        return { sessionId: 'session-1' };
      }),
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(() =>
        Promise.resolve(transcript(head)),
      ),
      async *subscribeEvents(_sessionId: string) {
        if (throwNextSubscribe) {
          throwNextSubscribe = false;
          throw new TypeError('Failed to fetch');
        }
        if (emitEventId !== undefined) {
          const id = emitEventId;
          emitEventId = undefined;
          yield event(id);
          return;
        }
        if (gapsLeft > 0) {
          gapsLeft -= 1;
          yield { ...event(1), type: 'stream_gap' };
          return;
        }
        // A completed pass: the stream loop runs its clean pass next.
        // 完了したパス: ストリームループは次に正常パスを実行する。
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe />));

    try {
      // Three non-advancing resyncs arm the alert.
      // 3 回の前進しない再同期で警告が有効（armed）になる。
      gapsLeft = 3;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      expect(latest?.error).toMatch(/not advancing/);

      // A stream failure while the stall is armed must not displace it:
      // the weaker transient would strip the stall flag and the next clean
      // pass would expire it — without the stream ever advancing. The
      // stall leaves only through a terminal verdict or an advancing
      // stream (both pinned below).
      //
      // 日本語
      // 停滞が有効な間のストリーム失敗で警告を押しのけてはならない: より弱い一時的失敗が停滞フラグを剥がし、次の正常パスが
      // それを期限切れにしてしまう — ストリームが一度も前進していないのに。停滞が消えるのは終端判定か前進するストリームだけ（両方とも下で固定する）。
      throwNextSubscribe = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toMatch(/not advancing/);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toMatch(/not advancing/);

      // An advancing resync ends the stall; a later summary-read blip
      // must not resurrect it once the blip clears.
      //
      // 日本語
      // 前進する再同期で停滞は終わる。後の概要読み取りの blip は、blip が解消された後に停滞を復活させてはならない。
      head = 2;
      gapsLeft = 1;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBeUndefined();
      // Retired, not escalated: a terminal stall verdict would surface
      // here as stoppedReason, while error reads undefined either way.
      //
      // 日本語
      // 格上げではなく解除: 終端的な停滞判定ならここで stoppedReason として出るはずで、error はどちらにせよ undefined になる。
      expect(latest?.stoppedReason).toBeUndefined();
      blipNextSummary = true;
      // The resync's immediate resubscribe runs its clean pass 1ms past
      // the timer boundary: that refresh books the blip, and the next
      // session-leg success retires it.
      //
      // 日本語
      // 再同期の直後の再購読は、タイマー境界の 1ms 後に正常パスを実行する。その再取得が blip を記録し、次の session leg の成功がそれを消す。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(latest?.error).toBe('boom-blip');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toBeUndefined();

      // Re-arm, then advance via a live event: same disarm, same protection.
      // 再び有効にし、今度はライブイベントで前進させる: 同じ解除、同じ保護。
      gapsLeft = 3;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      expect(latest?.error).toMatch(/not advancing/);
      emitEventId = 3;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBeUndefined();
      // Same disarm through a live event: retired, not escalated.
      // ライブイベントによる同じ解除: 格上げではなく解除。
      expect(latest?.stoppedReason).toBeUndefined();
      blipNextSummary = true;
      // The next timer — the poll or the parked stream pass's summary
      // refresh, whichever lands first — books the blip; the following
      // session-leg success retires it.
      //
      // 日本語
      // 次のタイマー — ポーリングか、待機中のストリームパスの概要再取得か、先に来た方 — が blip を記録し、次の session leg の成功がそれを消す。
      await act(async () => {
        await vi.advanceTimersToNextTimerAsync();
      });
      expect(latest?.error).toBe('boom-blip');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】停滞テスト用のハーネス（共通の仕掛け）。armStall() で次の 3 回の購読が stream_gap を返すようにして停滞警告を有効にし、
  // blip() で次の概要取得を 1 回だけ失敗させる。それ以外の購読は中断されるまで待機する。
  function createStallHarness() {
    let blipNextSummary = false;
    let gapsLeft = 0;
    const stallProvider = {
      getSession: vi.fn(async () => {
        if (blipNextSummary) {
          blipNextSummary = false;
          throw new Error('boom-blip');
        }
        return { sessionId: 'session-1' };
      }),
      // The head never advances, so every resync counts toward a stall.
      // 先頭は決して進まないので、どの再同期も停滞としてカウントされる。
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(() =>
        Promise.resolve(transcript(1)),
      ),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if (gapsLeft > 0) {
          gapsLeft -= 1;
          yield { ...event(1), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    return {
      provider: stallProvider,
      armStall: () => {
        gapsLeft = 3;
      },
      blip: () => {
        blipNextSummary = true;
      },
    };
  }

  // 【補足】run がリロードされたら、有効だった停滞警告も破棄されることを検証する。
  it('drops an armed stall when the run reloads', async () => {
    vi.useFakeTimers();
    const harness = createStallHarness();
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe({ sessionId }: { sessionId: string }) {
      latest = useManagedSession(harness.provider, 'client-1', sessionId);
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe sessionId="session-1" />));

    try {
      harness.armStall();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      expect(latest?.error).toMatch(/not advancing/);

      await act(async () => {
        latest!.reload();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBeUndefined();

      // A blip in the fresh run must not resurrect the old run's stall.
      // 新しい run での blip で、古い run の停滞を復活させてはならない。
      harness.blip();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('boom-blip');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】セッションが切り替わったら、有効だった停滞警告も破棄されることを検証する。
  it('drops an armed stall when the session changes', async () => {
    vi.useFakeTimers();
    const harness = createStallHarness();
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe({ sessionId }: { sessionId: string }) {
      latest = useManagedSession(harness.provider, 'client-1', sessionId);
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe sessionId="session-1" />));

    try {
      harness.armStall();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      expect(latest?.error).toMatch(/not advancing/);

      await act(async () => {
        root!.render(<Probe sessionId="session-2" />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBeUndefined();

      harness.blip();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('boom-blip');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ここから「superseded run（セッション切替やリロードで置き換えられた古い実行）」の遅延結果が、
  // 後継の run の状態（エラー記録 ledger など）を壊さないことを検証するテスト群。
  // これは古い run が、もう所有していないエラーを解除しようとしても無視されることを検証する。
  it('ignores a superseded run releasing an error it no longer owns', async () => {
    vi.useFakeTimers();
    let parkNextSummary = false;
    let releaseParkedSummary!: () => void;
    let blipNextSummary = false;
    const provider = {
      getSession: vi.fn(async () => {
        if (parkNextSummary) {
          parkNextSummary = false;
          await new Promise<void>((resolve) => {
            releaseParkedSummary = resolve;
          });
        }
        if (blipNextSummary) {
          blipNextSummary = false;
          throw new Error('boom-blip');
        }
        return { sessionId: 'session-1' };
      }),
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(() =>
        Promise.resolve(transcript(1)),
      ),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe({ sessionId }: { sessionId: string }) {
      latest = useManagedSession(provider, 'client-1', sessionId);
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe sessionId="session-1" />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      // The live run's poll parks inside the provider...
      // 生きている run のポーリングがプロバイダー内で待機する...
      parkNextSummary = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      // ...and the session switch supersedes the whole run.
      // ...そしてセッション切替が run 全体を置き換える。
      await act(async () => {
        root!.render(<Probe sessionId="session-2" />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      // The successor's own poll fails: the field and the ledger entry are
      // its poll's to release.
      //
      // 日本語
      // 後継自身のポーリングが失敗する: エラー欄と ledger のエントリを解除するのはそのポーリング自身。
      blipNextSummary = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('boom-blip');
      // The superseded run's parked poll now resolves late: its release must
      // not delete the successor's entry.
      //
      // 日本語
      // 置き換えられた run の待機中のポーリングが遅れて解決する: その解除で後継のエントリを削除してはならない。
      await act(async () => {
        releaseParkedSummary();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBe('boom-blip');
      // The successor's next poll succeeds and clears its own error.
      // 後継の次のポーリングが成功し、自分のエラーを消す。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】置き換えられた run が、もう所有していないストリームエラーを解除しようとしても無視されることを検証する。
  it('ignores a superseded run releasing a stream error it no longer owns', async () => {
    vi.useFakeTimers();
    let releaseParkedSummary!: () => void;
    let getSessionCalls = 0;
    let subscribeCalls = 0;
    const provider = {
      getSession: vi.fn(async () => {
        getSessionCalls += 1;
        if (getSessionCalls === 2) {
          // The first run's stream clean pass parks mid-refresh (its
          // initial snapshot was call #1)...
          //
          // 日本語
          // 最初の run のストリームの正常パスは再取得の途中で待機する（その初期スナップショットは呼び出し #1 だった）...
          await new Promise<void>((resolve) => {
            releaseParkedSummary = resolve;
          });
        }
        return { sessionId: 'session-1' };
      }),
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(() =>
        Promise.resolve(transcript(1)),
      ),
      async *subscribeEvents(_sessionId: string) {
        subscribeCalls += 1;
        if (subscribeCalls === 2) {
          // ...while the successor's stream fails for real.
          // ...その間に後継のストリームが本当に失敗する。
          throw new Error('live-stream-boom');
        }
        // Every other subscribe completes immediately: a clean pass.
        // それ以外の購読はすべて即座に完了する: 正常パス。
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe({ sessionId }: { sessionId: string }) {
      latest = useManagedSession(provider, 'client-1', sessionId);
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe sessionId="session-1" />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        root!.render(<Probe sessionId="session-2" />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBe('live-stream-boom');

      // The superseded run's clean pass now resolves late: its release must
      // not delete the successor's stream entry.
      //
      // 日本語
      // 置き換えられた run の正常パスが遅れて解決する: その解除で後継のストリームのエントリを削除してはならない。
      await act(async () => {
        releaseParkedSummary();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBe('live-stream-boom');

      // The successor's stream recovers and clears its own error.
      // 後継のストリームが回復し、自分のエラーを消す。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】置き換えられた run の遅れたストリーム失敗が、後継の ledger に記録されないことを検証する。
  it('ignores a superseded run booking a late stream failure', async () => {
    vi.useFakeTimers();
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    let subscribeCalls = 0;
    let cursorGone = true;
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(
        (_sessionId, request) => {
          if (request.before === 'cursor-1')
            return cursorGone
              ? Promise.reject(new Error('Managed Agent request failed (410)'))
              : Promise.resolve({ events: [], lastEventId: 1 });
          return Promise.resolve({
            events: [event(1)],
            olderCursor: 'cursor-1',
            lastEventId: 1,
          });
        },
      ),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          // The first run's stream fails only after the gate releases.
          // 最初の run のストリームは、ゲートが解放された後にだけ失敗する。
          await streamGate;
          throw new Error('stale-stream-boom');
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe({ sessionId }: { sessionId: string }) {
      latest = useManagedSession(provider, 'client-1', sessionId);
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe sessionId="session-1" />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.olderCursor).toBe('cursor-1');
      await act(async () => {
        root!.render(<Probe sessionId="session-2" />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.olderCursor).toBe('cursor-1');

      // The superseded run's stream rejects late: its failure must not be
      // booked into the successor's ledger.
      //
      // 日本語
      // 置き換えられた run のストリームが遅れて reject する: その失敗を後継の ledger に記録してはならない。
      await act(async () => {
        releaseStream();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toBeUndefined();

      // A phantom entry would surface the next time any writer releases:
      // the paging failure then its successful retry is that release.
      //
      // 日本語
      // 幽霊（phantom）エントリがあれば、次にいずれかの書き込み側が解除したときに表示されてしまう。
      // ページング失敗とその再試行の成功がその解除にあたる。
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBe('Managed Agent request failed (410)');
      cursorGone = false;
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】置き換えられた run の遅れたストリームイベントが、後継の transcript や ledger に統合されないことを検証する。
  it('ignores a superseded run merging a late stream event', async () => {
    vi.useFakeTimers();
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    let subscribeCalls = 0;
    let cursorGone = true;
    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(
        (_sessionId, request) => {
          if (request.before === 'cursor-1')
            return cursorGone
              ? Promise.reject(new Error('Managed Agent request failed (410)'))
              : Promise.resolve({ events: [], lastEventId: 1 });
          return Promise.resolve({
            events: [event(1)],
            olderCursor: 'cursor-1',
            lastEventId: 1,
          });
        },
      ),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          // The first run's stream parks, then delivers one late event.
          // 最初の run のストリームは待機した後、遅れてイベントを 1 件届ける。
          await staleGate;
          yield event(2);
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe({ sessionId }: { sessionId: string }) {
      latest = useManagedSession(provider, 'client-1', sessionId);
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe sessionId="session-1" />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.olderCursor).toBe('cursor-1');

      // The session switch supersedes the whole first run mid-stream.
      // セッション切替がストリームの途中で最初の run 全体を置き換える。
      await act(async () => {
        root!.render(<Probe sessionId="session-2" />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.olderCursor).toBe('cursor-1');

      // The successor books its own paging failure.
      // 後継が自分のページング失敗を記録する。
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBe('Managed Agent request failed (410)');

      // The superseded run's late event must not merge into the
      // successor's transcript or touch its ledger.
      //
      // 日本語
      // 置き換えられた run の遅れたイベントは、後継の transcript に統合されたり、その ledger に触れたりしてはならない。
      await act(async () => {
        releaseStale();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.events.map((item) => item.id)).toEqual([1]);
      expect(latest?.error).toBe('Managed Agent request failed (410)');

      // The successor's paging retry still owns its release.
      // 後継のページング再試行は依然として自分の解除を担う。
      cursorGone = false;
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】置き換えられた run の遅れた再同期完了が、生きている run の停滞警告を解除しないことを検証する。
  it('ignores a superseded run disarming the live run’s stall', async () => {
    vi.useFakeTimers();
    let releaseParkedTranscript!: () => void;
    let transcriptCalls = 0;
    let gapsLeft = 1;
    let blipNextSummary = false;
    const provider = {
      getSession: vi.fn(async () => {
        if (blipNextSummary) {
          blipNextSummary = false;
          throw new Error('boom-blip');
        }
        return { sessionId: 'session-1' };
      }),
      getTranscript: vi.fn<ManagedAgentProvider['getTranscript']>(() => {
        transcriptCalls += 1;
        if (transcriptCalls === 2) {
          // The first run's gap resync parks mid-snapshot (its initial
          // snapshot was call #1)...
          //
          // 日本語
          // 最初の run の gap 再同期はスナップショットの途中で待機する（その初期スナップショットは呼び出し #1 だった）...
          return new Promise<ManagedAgentSessionTranscript>((resolve) => {
            releaseParkedTranscript = () =>
              resolve({ events: [event(1), event(2)], lastEventId: 2 });
          });
        }
        // ...while the live run's head never advances, arming the stall.
        // ...その間、生きている run の先頭は進まず、停滞が有効になる。
        return Promise.resolve(transcript(1));
      }),
      async *subscribeEvents(
        _sessionId: string,
        request: { lastEventId?: number; signal?: AbortSignal },
      ) {
        if (gapsLeft > 0) {
          gapsLeft -= 1;
          yield { ...event(1), type: 'stream_gap' };
          return;
        }
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe({ sessionId }: { sessionId: string }) {
      latest = useManagedSession(provider, 'client-1', sessionId);
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe sessionId="session-1" />));

    try {
      // Run 1's first resync parks inside its snapshot.
      // run 1 の最初の再同期はスナップショットの中で待機する。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      // The successor arms its own stall (armed before the rerender: the
      // first subscribe fires inside the rerender's own flush).
      //
      // 日本語
      // 後継が自分の停滞を有効にする（再レンダー前に有効にする: 最初の購読は再レンダー自身のフラッシュの中で発火するため）。
      gapsLeft = 3;
      await act(async () => {
        root!.render(<Probe sessionId="session-2" />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12000);
      });
      expect(latest?.error).toMatch(/not advancing/);

      // ...and its late completion advances: the disarm must not touch the
      // successor's armed stall.
      //
      // 日本語
      // ...そしてその遅れた完了は前進する: その解除で後継の有効な停滞に触れてはならない。
      await act(async () => {
        releaseParkedTranscript();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.error).toMatch(/not advancing/);

      blipNextSummary = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('boom-blip');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toMatch(/not advancing/);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】置き換えられた run の遅れたブートストラップ終端停止が、後継の re-arm を引き起こさないことを検証する。
  it('ignores a superseded run booking a terminal bootstrap stop', async () => {
    vi.useFakeTimers();
    let rejectSessionRead!: (error: unknown) => void;
    let resolveTranscriptRead!: (page: ManagedAgentSessionTranscript) => void;
    const provider = {
      getSession: vi.fn((id: string) => {
        if (id === 'session-1')
          // The first run's bootstrap session read parks until released…
          // 最初の run のブートストラップの session 読み取りは解放されるまで待機する…
          return new Promise((_resolve, reject) => {
            rejectSessionRead = reject;
          });
        return Promise.resolve({ sessionId: id });
      }),
      getTranscript: vi.fn((id: string) => {
        if (id === 'session-1')
          return new Promise((resolve) => {
            resolveTranscriptRead = resolve;
          });
        return Promise.resolve(transcript(2));
      }),
      async *subscribeEvents(
        _sessionId: string,
        request: { signal?: AbortSignal },
      ) {
        yield event(3);
        await new Promise((resolve) =>
          request.signal?.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe({ sessionId }: { sessionId: string }) {
      latest = useManagedSession(provider, 'client-1', sessionId);
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe sessionId="session-1" />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      // …and the session switch supersedes the whole run before either
      // read settles. The successor bootstraps healthy.
      //
      // 日本語
      // …そしてどちらの読み取りも確定する前に、セッション切替が run 全体を置き換える。後継は健全にブートストラップする。
      await act(async () => {
        root!.render(<Probe sessionId="session-2" />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2, 3]);
      expect(provider.getTranscript).toHaveBeenCalledTimes(2);
      // The superseded run's reads settle late, its session read with a
      // definite 404: its terminal stop must not arm the successor's
      // re-arm path…
      //
      // 日本語
      // 置き換えられた run の読み取りが遅れて確定し、その session 読み取りは確定 404。その終端停止で後継の re-arm 経路を有効にしてはならない…
      await act(async () => {
        rejectSessionRead(
          Object.assign(new Error('session gone'), { status: 404 }),
        );
        resolveTranscriptRead(transcript(0));
        await vi.advanceTimersByTimeAsync(0);
      });
      // …which the successor's next poll success would otherwise trigger:
      // a stale re-arm tears the live effect down and re-spends the
      // transcript read.
      //
      // 日本語
      // …さもないと後継の次のポーリング成功が re-arm を引き起こしてしまう: 古い re-arm は生きている effect を壊し、transcript の読み取りを再消費する。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(provider.getTranscript).toHaveBeenCalledTimes(2);
      expect(latest?.events.map((item) => item.id)).toEqual([1, 2, 3]);
      expect(latest?.stoppedReason).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】置き換えられた run のトークン更新（短命トークンの再取得フック）が遅れて解決しても、生きている run のページング表示を消さないことを検証する。
  it('keeps the live run’s paging banner when a superseded run’s token refresh resolves late', async () => {
    vi.useFakeTimers();
    let releaseParked!: () => void;
    const parkedGate = new Promise<void>((resolve) => {
      releaseParked = resolve;
    });
    // The host's short-lived-token hook: the first run's stream request
    // parks mid-refresh (the snapshot's two requests are calls #1 and #2).
    // The park targets the stream on purpose: a phantom 'stream' booking is
    // reveal-eligible, so the abort gate below is observable; a phantom
    // 'poll' booking never is.
    //
    // 日本語
    // ホストの短命トークン用フック: 最初の run のストリームリクエストは更新の途中で待機する（スナップショットの 2 リクエストは呼び出し #1 と #2）。
    // 待機させる対象を意図的にストリームにしている: 幽霊の 'stream' 記録は表示対象になり得るので下の中断ゲートが観測できるが、
    // 幽霊の 'poll' 記録は決して表示されない。
    let getHeadersCalls = 0;
    const getHeaders = vi.fn(async () => {
      getHeadersCalls += 1;
      if (getHeadersCalls === 3) await parkedGate;
      return {};
    });
    let cursorGone = true;
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const path = String(url);
      if (init?.signal?.aborted) {
        throw new DOMException('This operation was aborted', 'AbortError');
      }
      if (path.endsWith('/sessions/get')) {
        return new Response(javaSessionPayload(1), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (path.endsWith('/transcript/query')) {
        const body = JSON.parse(String(init?.body)) as { cursor?: string };
        if (body.cursor === 'cursor-1') {
          if (cursorGone) return new Response('gone', { status: 410 });
          return new Response(
            JSON.stringify({
              items: [],
              events: [],
              coveredSequence: 1,
              hasMore: false,
              lastSequence: 1,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            items: [],
            events: [JSON.parse(javaDelta(1, 'one'))],
            coveredSequence: 1,
            hasMore: true,
            lastSequence: 1,
            olderCursor: 'cursor-1',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (path.endsWith('/events/stream')) {
        return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
          status: 200,
        });
      }
      throw new Error('Unexpected request: ' + String(url));
    });
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
      getHeaders,
    });
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe({ sessionId }: { sessionId: string }) {
      latest = useManagedSession(provider, 'client-1', sessionId);
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe sessionId="session-1" />));

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.olderCursor).toBe('cursor-1');

      // The first run's stream request is still parked inside the token
      // refresh when the session switch supersedes the whole run.
      //
      // 日本語
      // セッション切替が run 全体を置き換えるとき、最初の run のストリームリクエストはまだトークン更新の中で待機している。
      await act(async () => {
        root!.render(<Probe sessionId="session-2" />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latest?.olderCursor).toBe('cursor-1');

      // The successor raises a paging error of its own.
      // 後継が自分のページングエラーを出す。
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBe('Managed Agent request failed (410)');

      // The superseded run's request now rejects on its aborted signal: its
      // failure must not be booked into the successor's ledger.
      //
      // 日本語
      // 置き換えられた run のリクエストが中断済みのシグナルで reject する: その失敗を後継の ledger に記録してはならない。
      await act(async () => {
        releaseParked();
        await vi.advanceTimersByTimeAsync(0);
      });
      // The successor's next poll succeeds — the paging banner survives.
      // 後継の次のポーリングが成功する — ページングの表示は残る。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('Managed Agent request failed (410)');

      // The successor's paging retry owns its release: nothing reveals a
      // phantom stream entry from the superseded run.
      //
      // 日本語
      // 後継のページング再試行が自分の解除を担う: 置き換えられた run の幽霊ストリームエントリが表示されることは無い。
      cursorGone = false;
      await act(async () => {
        await latest!.loadOlder();
      });
      expect(latest?.error).toBeUndefined();
      expect(latest?.olderCursor).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】一時的エラーは次のポーリング成功で消え、新しい概要の横に古い警告が残らないことを検証する。
  it('clears a transient error on the next successful poll', async () => {
    vi.useFakeTimers();
    let summaryCalls = 0;
    const provider = {
      getSession: vi.fn(async () => {
        summaryCalls += 1;
        if (summaryCalls === 2) throw new Error('boom-blip');
        return { sessionId: 'session-1' };
      }),
      getTranscript: vi
        .fn<ManagedAgentProvider['getTranscript']>()
        .mockResolvedValue({ events: [event(1)], lastEventId: 1 }),
      async *subscribeEvents() {
        await new Promise(() => {});
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<Probe />));

    try {
      // Settle the initial snapshot (call 1) so the blip lands on the first
      // poll, then step the hard-coded 3s poll cadence.
      //
      // 日本語
      // 初期スナップショット（呼び出し 1）を確定させて blip が最初のポーリングに当たるようにし、その後ハードコードされた 3 秒のポーリング間隔ずつ進める。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      // Snapshot summary (call 1) is fine, the first poll (call 2) blips.
      // スナップショットの概要（呼び出し 1）は正常、最初のポーリング（呼び出し 2）が blip する。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(latest?.error).toBe('boom-blip');
      // The next poll (call 3) succeeds: the fresh summary must not carry a
      // stale alert beside it.
      //
      // 日本語
      // 次のポーリング（呼び出し 3）は成功する: 新しい概要の横に古い警告が残ってはならない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(latest?.error).toBeUndefined();
      expect(latest?.summary).toEqual({ sessionId: 'session-1' });
    } finally {
      vi.useRealTimers();
    }
  });
});
