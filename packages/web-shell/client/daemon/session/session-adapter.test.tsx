/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonSessionClient,
  type DaemonEvent,
} from '@qwen-code/sdk/daemon';
import { DaemonWorkspaceProvider } from '../workspace/DaemonWorkspaceProvider.js';
import {
  DaemonSessionProvider,
  useDaemonSession,
  useDaemonPromptSettled,
} from './DaemonSessionProvider.js';
import type { WebShellSessionAdapter } from './session-adapter.js';
import type { DaemonSessionContextValue } from './types.js';

// 【補足】このファイルの役割: WebShellSessionAdapter（Web Shell を別アプリに埋め込むホストが、
// セッションの作成・ロード・プロンプト送信を自前実装に差し替えるためのアダプター。session-adapter.ts）を
// 使ったときの、DaemonSessionProvider / DaemonWorkspaceProvider の React ライフサイクル統合テスト。
// 検証する主な性質:
//   - 再レンダーしてもクライアントを作り直さない／セッションを再ロードしない
//   - アダプター経由のターンは daemon の終了イベント（turn_complete）が無くても、ホストが返す
//     completion Promise の完了で「ターン終了」として扱われる
//   - アンマウント時やアダプター除去時に、ホストのクライアント（detachSession）経由で切り離す。
//     Web Shell 既定の REST 経由の detach（fetch で /detach）は呼ばない
// `@vitest-environment jsdom` で DOM を用意し、react-dom の createRoot で実際に描画する。

// 【補足】SDK の DaemonClient を継承したテスト用の偽クライアント。ネットワークに出ず、
// テストから任意のタイミングでイベントを流せるようにしている。
// - detachMock / disposeMock: 切り離し・破棄が呼ばれたかを記録する vi.fn()
// - promptEvents / streamReady: Promise.withResolvers() で「外から resolve できる Promise」を作り、
//   イベント配信開始やイベント内容をテスト側で制御する（Java の CompletableFuture に近い）
class FakeAdapterClient extends DaemonClient {
  readonly detachMock = vi.fn(async () => undefined);
  readonly disposeMock = vi.fn();
  readonly promptEvents = Promise.withResolvers<DaemonEvent[]>();
  readonly streamReady = Promise.withResolvers<void>();

  override async capabilities() {
    return {
      v: 1 as const,
      mode: 'native' as const,
      features: [],
      modelServices: [],
      workspaces: [],
    };
  }

  override async brand() {
    return undefined;
  }

  override async detachSession(sessionId: string) {
    await this.detachMock(sessionId);
  }

  // 【補足】イベント購読（async generator。`async *` で定義し、yield でイベントを 1 件ずつ返す）。
  // 手順:
  //   1. AbortSignal の中断を待つ Promise（aborted）を用意する
  //   2. テストが streamReady を resolve するまで待つ（中断されたら即終了）
  //   3. onEventStreamReady を呼び、「最初のプロンプトを送ってよい」ことを Provider に知らせる
  //   4. promptEvents が resolve されたらそのイベント列を yield* で流す
  //   5. その後は中断されるまで待ち続ける（本物のストリームのように開きっぱなしにする）
  override async *subscribeEvents(
    _sessionId: string,
    opts: Parameters<DaemonClient['subscribeEvents']>[1],
  ): AsyncGenerator<DaemonEvent> {
    const { promise: aborted, resolve: onAbort } =
      Promise.withResolvers<void>();
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });
    await Promise.race([this.streamReady.promise, aborted]);
    if (opts.signal?.aborted) return;
    opts.onEventStreamReady?.();
    const events = await Promise.race([this.promptEvents.promise, aborted]);
    if (events) yield* events;
    await aborted;
  }

  override dispose() {
    this.disposeMock();
  }
}

describe('WebShellSessionAdapter provider lifecycle', () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  // 【補足】各テスト後に React ツリーをアンマウントして DOM を片付け、spyOn したモック（fetch 等）を戻す。
  afterEach(async () => {
    if (root) {
      await act(async () => root!.unmount());
      root = undefined;
    }
    container?.remove();
    container = undefined;
    vi.restoreAllMocks();
  });

  // 【補足】アダプター利用時の一連の流れを 1 本で検証するシナリオテスト:
  //   1. 初回描画でクライアント作成とセッションロードが 1 回ずつ行われる
  //   2. 同じツリーを再描画しても、作成・ロードは増えず、クライアントも破棄されない
  //   3. sendPrompt はイベントストリームの準備（streamReady）前には受理されない（onAdmitted 未呼び出し）
  //   4. 準備後、ホストが流したイベントでユーザー発言とストリーミング中の応答がトランスクリプトに出る
  //   5. ホストの completion が resolve すると、turn_complete イベントが無くてもターンは完了し、
  //      promptStatus は idle、最後の応答は streaming: false、onSettled は end_turn で 1 回だけ通知される
  //   6. アンマウント時はホストのクライアントの detachSession が使われ、REST の /detach は送られない
  it('renders and finishes adapter turns without a terminal event, reuses the client, and detaches on unmount', async () => {
    // 【補足】既定の REST 呼び出し（fetch）は 404 を返すスタブにし、後で /detach が呼ばれていないことを確かめる。
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({}), { status: 404 }));
    const clients: FakeAdapterClient[] = [];
    const createClient = vi.fn((opts: { baseUrl: string; token?: string }) => {
      const client = new FakeAdapterClient(opts);
      clients.push(client);
      return client;
    });
    const load = vi.fn(
      async (client: DaemonClient, sessionId: string) =>
        new DaemonSessionClient({
          client,
          session: {
            sessionId,
            attached: false,
            sourceType: 'standalone',
            context: { kind: 'standalone' },
          },
        }),
    );
    // 【補足】ホスト側の「ターン完了」を表す Promise。submitPrompt の戻り値として渡し、テストから resolve する。
    const completion = Promise.withResolvers<void>();
    // 【補足】submitPrompt はユーザー発言とエージェント応答の 2 イベントを偽クライアントに流し、
    // promptId 'p-1' と completion を返す（実ホストがやることの最小模倣）。
    // 呼ぶたびに新しいアダプターオブジェクトを作るのは、再描画で props の参照が変わっても
    // Provider がセッションを作り直さないことを確認するため。
    const buildAdapter = (): WebShellSessionAdapter => ({
      createClient,
      create: async (client) => load(client, 'sa-created'),
      load,
      submitPrompt: async (_session, request) => {
        clients[0]!.promptEvents.resolve([
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: request.prompt[0],
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Host reply' },
              },
            },
          },
        ]);
        return { promptId: 'p-1', completion: completion.promise };
      },
    });
    // 【補足】Harness は描画結果を持たないテスト用コンポーネント。フックの戻り値を外側の変数に
    // 取り出して、テストから actions や状態を直接操作・観察できるようにする。
    let session: DaemonSessionContextValue | undefined;
    const onSettled = vi.fn();
    function Harness() {
      session = useDaemonSession();
      useDaemonPromptSettled(onSettled);
      return null;
    }
    const renderTree = () => (
      <DaemonWorkspaceProvider
        baseUrl="http://host.example"
        sessionAdapter={buildAdapter()}
      >
        <DaemonSessionProvider
          sessionContext={{ kind: 'standalone' }}
          sessionId="sa-42"
          sessionAdapter={buildAdapter()}
        >
          <Harness />
        </DaemonSessionProvider>
      </DaemonWorkspaceProvider>
    );

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    // 【補足】act() は React の状態更新・副作用（useEffect 等）をすべて反映し終えるまで待つためのラッパー。
    // 20ms 待つのは、非同期のロード処理が落ち着くのを待つため。
    await act(async () => root!.render(renderTree()));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);

    // 【補足】再描画（アダプターは新しいオブジェクト）しても作り直しが起きないこと。
    await act(async () => root!.render(renderTree()));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
    expect(clients[0]!.disposeMock).not.toHaveBeenCalled();

    // 【補足】sendPrompt の完了を turn で受け取る。void は「Promise を待たない」ことを明示する演算子。
    const onAdmitted = vi.fn();
    const turn = Promise.withResolvers<void>();
    await act(async () => {
      void session!.actions
        .sendPrompt('Host-owned prompt', { onAdmitted })
        .then(() => turn.resolve(), turn.reject);
    });
    expect(onAdmitted).not.toHaveBeenCalled();
    await act(async () => clients[0]!.streamReady.resolve());
    await vi.waitFor(() => {
      expect(session!.store.getSnapshot().blocks).toMatchObject([
        { kind: 'user', text: 'Host-owned prompt' },
        { kind: 'assistant', text: 'Host reply', streaming: true },
      ]);
    });
    await act(async () => completion.resolve());
    await expect(turn.promise).resolves.toBeUndefined();
    expect(session!.promptStatus).toBe('idle');
    expect(session!.store.getSnapshot().blocks.at(-1)).toMatchObject({
      kind: 'assistant',
      streaming: false,
    });
    expect(onSettled).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'sa-42',
      promptId: 'p-1',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    // 【補足】アンマウント → ホストのクライアント経由で 1 回だけ detach。REST の /detach は送られない。
    await act(async () => root!.unmount());
    root = undefined;
    await act(async () => new Promise((r) => setTimeout(r, 10)));

    expect(clients[0]!.detachMock).toHaveBeenCalledTimes(1);
    expect(
      fetchSpy.mock.calls.filter(([input]) =>
        String(input).includes('/detach'),
      ),
    ).toHaveLength(0);
  });

  // 【補足】ロード中（load がまだ終わらない）にユーザー操作で新しいセッションを作成したケース。
  // ホストのセッション情報に clientId が無くても、アンマウント時には
  //   - action（createSession）で作られたセッション 'sa-created-no-client-id'
  //   - 遅れてロードが完了した元のセッション 'sa-pending-no-client-id'
  // の両方がホストのクライアント経由で detach される（合計 2 回）ことを確認する。
  // clientId が無いと既定の REST detach（clientLifecycle.ts の detachDaemonClient）は何もしないため、
  // アダプター経路で取りこぼさないことが重要。
  it('detaches an action-created adapter session whose host omits clientId', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({}), { status: 404 }));
    const client = new FakeAdapterClient({
      baseUrl: 'http://host.example',
    });
    // 【補足】load の完了をテストが制御できるよう、未解決の Promise を返す。
    const loadPromise = Promise.withResolvers<DaemonSessionClient>();
    const load = vi.fn(async () => loadPromise.promise);
    const adapter: WebShellSessionAdapter = {
      createClient: () => client,
      create: async (daemonClient) =>
        new DaemonSessionClient({
          client: daemonClient,
          session: {
            sessionId: 'sa-created-no-client-id',
            attached: false,
            sourceType: 'standalone',
            context: { kind: 'standalone' },
          },
        }),
      load,
      submitPrompt: async () => {
        throw new Error('unused');
      },
    };
    let session: DaemonSessionContextValue | undefined;
    function Harness() {
      session = useDaemonSession();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <DaemonWorkspaceProvider
          baseUrl="http://host.example"
          sessionAdapter={adapter}
        >
          <DaemonSessionProvider
            sessionContext={{ kind: 'standalone' }}
            sessionId="sa-pending-no-client-id"
            sessionAdapter={adapter}
          >
            <Harness />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      ),
    );
    expect(session).toBeDefined();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    await act(async () => {
      await session!.actions.createSession({
        sessionContext: { kind: 'standalone' },
      });
    });
    await vi.waitFor(() =>
      expect(session!.connection.sessionId).toBe('sa-created-no-client-id'),
    );
    loadPromise.resolve(
      new DaemonSessionClient({
        client,
        session: {
          sessionId: 'sa-pending-no-client-id',
          attached: false,
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
      }),
    );
    await act(async () => root!.unmount());
    root = undefined;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));

    expect(client.detachMock).toHaveBeenCalledTimes(2);
    expect(client.detachMock).toHaveBeenCalledWith('sa-created-no-client-id');
    expect(
      fetchSpy.mock.calls.filter(([input]) =>
        String(input).includes('/detach'),
      ),
    ).toHaveLength(0);
  });

  // 【補足】ロード中にアダプター prop が外された（ホストが埋め込み設定をやめた）ケース。
  // その後ロードが完了したセッションは、もう表示に使われないので、ホストのクライアント経由で
  // 切り離されること（REST の /detach ではなく）を確認する。放置すると daemon 側に
  // 誰も使わない接続が残り続ける。
  it('detaches a pending adapter session after the adapter prop disappears', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({}), { status: 404 }));
    const client = new FakeAdapterClient({
      baseUrl: 'http://host.example',
    });
    const loaded = Promise.withResolvers<DaemonSessionClient>();
    const load = vi.fn(async () => loaded.promise);
    const adapter: WebShellSessionAdapter = {
      createClient: () => client,
      create: async () => {
        throw new Error('unused');
      },
      load,
      submitPrompt: async () => {
        throw new Error('unused');
      },
    };
    // 【補足】引数のアダプターが無ければ sessionAdapter prop 自体を渡さない描画関数。
    const renderTree = (currentAdapter?: WebShellSessionAdapter) => (
      <DaemonWorkspaceProvider
        baseUrl="http://host.example"
        {...(currentAdapter ? { sessionAdapter: currentAdapter } : {})}
      >
        <DaemonSessionProvider
          sessionContext={{ kind: 'standalone' }}
          sessionId="sa-pending"
          {...(currentAdapter ? { sessionAdapter: currentAdapter } : {})}
        />
      </DaemonWorkspaceProvider>
    );

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(renderTree(adapter)));
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));

    await act(async () => root!.render(renderTree()));
    loaded.resolve(
      new DaemonSessionClient({
        client,
        session: {
          sessionId: 'sa-pending',
          attached: false,
          clientId: 'client-adapter-1',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
      }),
    );
    await vi.waitFor(() => expect(client.detachMock).toHaveBeenCalledTimes(1));

    expect(
      fetchSpy.mock.calls.filter(([input]) =>
        String(input).includes('/detach'),
      ),
    ).toHaveLength(0);
  });
});
