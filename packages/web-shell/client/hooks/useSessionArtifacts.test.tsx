// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useSessionArtifacts.ts（現在のセッションの成果物（artifact）一覧を daemon から取得し、
// セッションごとに LRU キャッシュして返すフック）のテスト。主な観点:
// - セッション切替・再接続・追いつき（catch-up）中の表示（前回の正常データ last-good を保つか、別セッションの
//   データを漏らさないか）
// - 追い越された（superseded）古いリクエストや所有者交代後の応答を捨てる競合対策
// - 自動再取得の失敗を静かに扱い、次の再取得で回復すること（#7427）
// - 接続時に埋め込まれた復元スナップショット（restoredArtifacts）や件数ヒント（artifactCountHint）の扱い
// - App と同じ構成で ReportedArtifactRegistration（スラッシュコマンドの出力ファイル登録）と組み合わせた挙動
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestToast } from '../components/ToastHost';
import { ReportedArtifactRegistration } from '../components/ReportedArtifactRegistration';
import { WebShellPortalRootContext } from '../portalRoot';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import {
  useSessionArtifacts,
  type SessionArtifactsState,
} from './useSessionArtifacts';

vi.mock('../components/ToastHost', () => ({ requestToast: vi.fn() }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】Deferred は「外から resolve/reject できる Promise」。daemon の応答タイミングをテスト側で
// 自由に制御し、応答の到着順が前後する競合状態を再現するために使う。

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

// 【補足】daemon SDK のモック状態（vi.hoisted() で vi.mock より先に初期化）。
// - ownerVersion: セッション所有者の世代。増やすと capture 済みのガードの isCurrent() が false になる。
// - blocks: トランスクリプトのブロック列（スラッシュコマンドの出力報告を流し込むのに使う）。
// - actions.loadArtifacts: 成果物一覧の取得 API。addArtifact: 登録 API。
// - artifactsVersion: daemon の「成果物が変わった」通知の版数。変えると自動再取得が走る。
const sdkMock = vi.hoisted(() => ({
  ownerVersion: 0,
  blocks: [] as unknown[],
  ownerGuard: { capture: vi.fn() },
  actions: {
    loadArtifacts: vi.fn(),
    addArtifact: vi.fn(),
  },
  connection: {
    status: 'connected',
    sessionId: 'session-a',
    capabilities: { features: ['session_artifacts'] },
    catchingUp: false,
  },
  artifactsVersion: 0,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => sdkMock.actions,
  useConnection: () => sdkMock.connection,
  useDaemonSessionOwnerGuard: () => sdkMock.ownerGuard,
  useWorkspaceEventSignals: () => ({
    artifactsVersion: sdkMock.artifactsVersion,
  }),
}));

// 【補足】フレーム単位で間引くトランスクリプト購読を差し替え、sdkMock.blocks を即座に返す。
vi.mock('./useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: () => ({ blocks: sdkMock.blocks }),
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let latestState: SessionArtifactsState | undefined;

// 【補足】Deferred を作るヘルパー。Promise のコンストラクタ引数（executor）は同期的に実行されるので、
// return の時点で resolve/reject は必ず代入済み。if は TypeScript に undefined でないことを示すための確認。
function deferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;
  let reject: ((reason?: unknown) => void) | undefined;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  if (!resolve || !reject) {
    throw new Error('deferred promise did not initialize');
  }
  return { promise, resolve, reject };
}

function artifact(id: string): DaemonSessionArtifact {
  return {
    id,
    kind: 'html',
    storage: 'workspace',
    source: 'tool',
    status: 'available',
    title: id,
    workspacePath: `${id}.html`,
    clientRetained: false,
    createdAt: '2026-07-09T00:00:00.000Z',
    updatedAt: '2026-07-09T00:00:00.000Z',
  };
}

// 【補足】フックの最新の戻り値を latestState に保存しつつ、App と同じく子コンポーネントで
// ReportedArtifactRegistration（報告されたファイルの登録）を描画する検証用ホスト。
function TestHost() {
  latestState = useSessionArtifacts();
  // Mirrors App's composition: the registration runs in a child rendered
  // inside the portal-root provider, not in the hook above it.
  // （日本語）App の構成をなぞっている: 登録処理はその上のフックの中ではなく、
  // portal root のプロバイダの内側に描画される子コンポーネントで実行される。
  return React.createElement(ReportedArtifactRegistration, {
    registered: latestState.artifacts,
    hydrated: latestState.hydrated,
    refresh: latestState.refresh,
  });
}

// 【補足】renderHookHost は新しいルートを作って初回描画、rerenderHookHost は同じルートへ再描画する
// （モックの状態変化をフックに反映させるため）。
async function renderHookHost() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(React.createElement(TestHost));
  });
}

async function rerenderHookHost() {
  await act(async () => {
    root?.render(React.createElement(TestHost));
  });
}

// 【補足】各テスト前に接続状態を「session-a に接続済み・成果物機能あり・追いつき中でない」へ戻し、
// 所有者ガードを「捕捉時の ownerVersion と現在値が同じなら current」と判定する実装にする。
beforeEach(() => {
  latestState = undefined;
  vi.mocked(requestToast).mockClear();
  sdkMock.blocks = [];
  sdkMock.actions.addArtifact.mockReset();
  sdkMock.connection = {
    status: 'connected',
    sessionId: 'session-a',
    capabilities: { features: ['session_artifacts'] },
    catchingUp: false,
  };
  sdkMock.artifactsVersion = 0;
  sdkMock.ownerVersion = 0;
  sdkMock.ownerGuard.capture.mockImplementation(() => {
    const version = sdkMock.ownerVersion;
    return { isCurrent: () => sdkMock.ownerVersion === version };
  });
  sdkMock.actions.loadArtifacts.mockReset();
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe('useSessionArtifacts', () => {
  // 【補足】/export 等で報告された 2 ファイルの登録が、どちらも 403 session_artifact_forbidden（他クライアントが
  // 登録済み）で失敗した場合: 失敗トーストを出さず、競合ごとにカタログを再取得し（初回 + 2 回 = 3 回）、
  // 最終的に他クライアントが登録した 2 件が一覧に表示されること。
  it('refreshes concurrent registration conflicts without discarding successful checks', async () => {
    const exported = ['first', 'second'].map((id) => ({
      ...artifact(id),
      source: 'client' as const,
      clientId: 'another-client',
    }));
    sdkMock.actions.loadArtifacts
      .mockResolvedValueOnce({ artifacts: [] })
      .mockResolvedValue({ artifacts: exported });
    sdkMock.actions.addArtifact.mockRejectedValue(
      new DaemonHttpError(
        403,
        { code: 'session_artifact_forbidden' },
        'already owned',
      ),
    );
    await renderHookHost();
    expect(latestState?.artifacts).toEqual([]);
    sdkMock.blocks = [
      {
        id: 'export-result',
        kind: 'assistant',
        text: 'Exported',
        meta: {
          source: 'slash_command',
          sessionArtifacts: exported.map(({ title, workspacePath }) => ({
            kind: 'html',
            storage: 'workspace',
            title,
            workspacePath,
          })),
        },
      },
    ];
    await rerenderHookHost();
    expect(sdkMock.actions.addArtifact).toHaveBeenCalledTimes(2);
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(3);
    expect(latestState?.artifacts).toEqual(exported);
    expect(requestToast).not.toHaveBeenCalled();
  });

  // 【補足】競合後の再取得（resync）自体がネットワークエラーで失敗しても、競合は「既に登録済み」なので
  // 失敗トーストを出さないこと。
  it('treats a cross-client registration conflict as benign even when the resync fails', async () => {
    const exported = artifact('first');
    sdkMock.actions.loadArtifacts
      .mockResolvedValueOnce({ artifacts: [] })
      .mockRejectedValueOnce(new Error('Failed to fetch'));
    sdkMock.actions.addArtifact.mockRejectedValue(
      new DaemonHttpError(
        403,
        { code: 'session_artifact_forbidden' },
        'already owned',
      ),
    );
    await renderHookHost();
    expect(latestState?.artifacts).toEqual([]);
    sdkMock.blocks = [
      {
        id: 'export-result',
        kind: 'assistant',
        text: 'Exported',
        meta: {
          source: 'slash_command',
          sessionArtifacts: [
            {
              kind: 'html',
              storage: 'workspace',
              title: exported.title,
              workspacePath: exported.workspacePath,
            },
          ],
        },
      },
    ];
    await rerenderHookHost();
    expect(sdkMock.actions.addArtifact).toHaveBeenCalledTimes(1);
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(2);
    expect(requestToast).not.toHaveBeenCalled();
  });

  // 【補足】App と同じ形（フックは portal root プロバイダの外、登録コンポーネントはその内側）で描画し、
  // 登録失敗トーストがちょうど 1 回、shellRoot を表示先として出ること。
  // 文言が 'artifact.registrationFailed' とキーのままなのは、I18nProvider で包んでいないため
  // （既定の翻訳関数はキーをそのまま返す）。
  it('scopes the registration failure toast to the shell root in the App composition (F1)', async () => {
    // App calls useSessionArtifacts in its body, ABOVE the portal-root
    // provider it returns; the registration must run in a child inside the
    // provider or its failure toast reads an unpopulated context. Moving the
    // registration back into the hook nulls the third argument here.
    // （日本語）App は useSessionArtifacts を自身の本体、つまり自分が返す portal root プロバイダより「上」で呼ぶ。
    // 登録処理はプロバイダの内側の子コンポーネントで実行しなければならず、そうでないと失敗トーストが
    // 値の入っていないコンテキストを読んでしまう。登録処理をフック内へ戻すと、ここで第 3 引数が null になる。
    const shellRoot = document.createElement('div');
    shellRoot.setAttribute('data-web-shell-root', '');
    document.body.appendChild(shellRoot);
    try {
      sdkMock.actions.loadArtifacts.mockResolvedValue({ artifacts: [] });
      sdkMock.actions.addArtifact.mockRejectedValue(new Error('offline'));
      sdkMock.blocks = [
        {
          id: 'export-result',
          kind: 'assistant',
          text: 'Exported',
          meta: {
            source: 'slash_command',
            sessionArtifacts: [
              {
                kind: 'html',
                storage: 'workspace',
                title: 'first',
                workspacePath: 'first.html',
              },
            ],
          },
        },
      ];
      function AppShapeHost() {
        const state = useSessionArtifacts();
        return React.createElement(
          WebShellPortalRootContext.Provider,
          { value: shellRoot },
          React.createElement(ReportedArtifactRegistration, {
            registered: state.artifacts,
            hydrated: state.hydrated,
            refresh: state.refresh,
          }),
        );
      }
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root?.render(React.createElement(AppShapeHost));
      });
      // Exactly one registration instance: re-adding the registration inside
      // useSessionArtifacts (above the provider) would fire a second, unscoped
      // toast alongside this one.
      // （日本語）登録処理のインスタンスはちょうど 1 つ。useSessionArtifacts（プロバイダより上）の中に
      // 登録処理を再び追加すると、このトーストと並んで表示先未指定の 2 つ目のトーストが出てしまう。
      expect(requestToast).toHaveBeenCalledTimes(1);
      expect(requestToast).toHaveBeenCalledWith(
        'error',
        'artifact.registrationFailed',
        shellRoot,
      );
    } finally {
      shellRoot.remove();
    }
  });

  // 【補足】session-a → session-b への切替では、b の取得完了まで loading=true かつ空一覧（a の一覧を見せない）。
  // session-a に戻ったときはキャッシュ済みの一覧を即座に表示（loading=false）し、裏で再取得した結果で更新すること。
  it('loads new sessions and reuses a previous session result', async () => {
    const sessionA = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const sessionB = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const sessionARefresh = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts
      .mockReturnValueOnce(sessionA.promise)
      .mockReturnValueOnce(sessionB.promise)
      .mockReturnValueOnce(sessionARefresh.promise);

    await renderHookHost();
    await act(async () => {
      sessionA.resolve({ artifacts: [artifact('from-session-a')] });
      await sessionA.promise;
    });
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'from-session-a',
    ]);

    sdkMock.connection = {
      status: 'connected',
      sessionId: 'session-b',
      capabilities: { features: ['session_artifacts'] },
      catchingUp: false,
    };
    sdkMock.ownerVersion += 1;
    await rerenderHookHost();

    expect(latestState?.loading).toBe(true);
    expect(latestState?.artifacts).toEqual([]);

    await act(async () => {
      sessionB.resolve({ artifacts: [artifact('from-session-b')] });
      await sessionB.promise;
    });
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'from-session-b',
    ]);

    sdkMock.connection = {
      status: 'connected',
      sessionId: 'session-a',
      capabilities: { features: ['session_artifacts'] },
    };
    sdkMock.ownerVersion += 1;
    await rerenderHookHost();

    expect(latestState?.loading).toBe(false);
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'from-session-a',
    ]);

    await act(async () => {
      sessionARefresh.resolve({ artifacts: [artifact('updated-session-a')] });
      await sessionARefresh.promise;
    });
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'updated-session-a',
    ]);
  });

  // 【補足】キャッシュは最大 20 セッション（MAX_CACHED_SESSIONS）。session-a の後に 21 セッション
  // （session-0〜20）を開くと、最も古い session-a は追い出され、戻ったときに loading=true（再取得待ち）になる。
  // 一方、直近に開いた session-20 はキャッシュに残っているので loading=false になる。
  it('retains at most twenty session results', async () => {
    sdkMock.actions.loadArtifacts.mockResolvedValue({ artifacts: [] });
    await renderHookHost();

    for (let index = 0; index < 21; index += 1) {
      sdkMock.connection = {
        status: 'connected',
        sessionId: `session-${index}`,
        capabilities: { features: ['session_artifacts'] },
      };
      sdkMock.ownerVersion += 1;
      await rerenderHookHost();
    }

    const reloaded = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts.mockReturnValueOnce(reloaded.promise);
    sdkMock.connection = {
      status: 'connected',
      sessionId: 'session-a',
      capabilities: { features: ['session_artifacts'] },
    };
    sdkMock.ownerVersion += 1;
    await rerenderHookHost();

    expect(latestState?.loading).toBe(true);
    await act(async () => {
      reloaded.resolve({ artifacts: [] });
      await reloaded.promise;
    });

    const retainedRefresh = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts.mockReturnValueOnce(retainedRefresh.promise);
    sdkMock.connection = {
      status: 'connected',
      sessionId: 'session-20',
      capabilities: { features: ['session_artifacts'] },
    };
    sdkMock.ownerVersion += 1;
    await rerenderHookHost();

    expect(latestState?.loading).toBe(false);
    await act(async () => {
      retainedRefresh.resolve({ artifacts: [] });
      await retainedRefresh.promise;
    });
  });

  // 【補足】同じセッションでの再取得中（artifactsVersion の変化による自動再取得）は、スケルトン表示にせず
  // 現在の一覧を見せ続け、取得完了で差し替えること。
  it('keeps current artifacts visible while refreshing the same session', async () => {
    const initialLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const refreshLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts
      .mockReturnValueOnce(initialLoad.promise)
      .mockReturnValueOnce(refreshLoad.promise);

    await renderHookHost();
    await act(async () => {
      initialLoad.resolve({ artifacts: [artifact('current-artifact')] });
      await initialLoad.promise;
    });

    sdkMock.artifactsVersion = 1;
    await rerenderHookHost();

    expect(latestState?.loading).toBe(false);
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'current-artifact',
    ]);

    await act(async () => {
      refreshLoad.resolve({ artifacts: [artifact('refreshed-artifact')] });
      await refreshLoad.promise;
    });
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'refreshed-artifact',
    ]);
  });

  // 【補足】同じ所有者のまま切断（disconnected/connecting）しても、キャッシュ済み一覧を同じ参照のまま表示し続け、
  // 取得も追加で行わない。再接続（connected）したら再取得して照合（reconcile）し、結果で更新すること。
  // `toBe`（参照の同一性）で比べているのは、配列が作り直されると利用側の effect が無駄に再実行されるため。
  it('keeps cached artifacts visible and reconciles after reconnect with the same owner', async () => {
    const reconcileLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts
      .mockResolvedValueOnce({ artifacts: [artifact('cached-artifact')] })
      .mockReturnValueOnce(reconcileLoad.promise);
    await renderHookHost();
    const cachedArtifacts = latestState?.artifacts;

    for (const status of ['disconnected', 'connecting']) {
      sdkMock.connection.status = status;
      await rerenderHookHost();
      expect(latestState?.artifacts).toBe(cachedArtifacts);
      expect(latestState?.artifactById.has('cached-artifact')).toBe(true);
      expect(latestState?.loading).toBe(false);
      expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledOnce();
    }

    sdkMock.connection.status = 'connected';
    await rerenderHookHost();
    expect(latestState?.artifacts).toBe(cachedArtifacts);
    expect(latestState?.hydrated).toBe(true);
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(2);

    await act(async () => {
      reconcileLoad.resolve({ artifacts: [artifact('reconciled-artifact')] });
      await reconcileLoad.promise;
    });
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'reconciled-artifact',
    ]);
    expect(latestState?.hydrated).toBe(true);
  });

  // 【補足】切断中にセッション ID またはワークスペース cwd が変わった場合、前のキャッシュを表示しないこと
  // （キャッシュのキーは「cwd + セッション ID」）。hydrated も false に戻る。
  it.each(['session', 'workspace'])(
    'does not show another %s artifact cache while disconnected',
    async (scope) => {
      Object.assign(sdkMock.connection, { workspaceCwd: '/workspace/a' });
      sdkMock.actions.loadArtifacts.mockResolvedValueOnce({
        artifacts: [artifact('cached-artifact')],
      });
      await renderHookHost();
      expect(latestState?.artifactById.has('cached-artifact')).toBe(true);

      sdkMock.connection.status = 'disconnected';
      Object.assign(
        sdkMock.connection,
        scope === 'session'
          ? { sessionId: 'session-b' }
          : { workspaceCwd: '/workspace/b' },
      );
      sdkMock.ownerVersion += 1;
      await rerenderHookHost();

      expect(latestState?.artifacts).toEqual([]);
      expect(latestState?.artifactById.size).toBe(0);
      expect(latestState?.hydrated).toBe(false);
      expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledOnce();
    },
  );

  // 【補足】一覧が空でも、再取得中に loading=true へ戻らない（空の一覧も「正常に取得したデータ」として扱う）。
  it('keeps an empty result visible while refreshing the same session', async () => {
    const initialLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const refreshLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts
      .mockReturnValueOnce(initialLoad.promise)
      .mockReturnValueOnce(refreshLoad.promise);

    await renderHookHost();
    await act(async () => {
      initialLoad.resolve({ artifacts: [] });
      await initialLoad.promise;
    });

    sdkMock.artifactsVersion = 1;
    await rerenderHookHost();

    expect(latestState?.loading).toBe(false);
    expect(latestState?.artifacts).toEqual([]);

    await act(async () => {
      refreshLoad.resolve({ artifacts: [] });
      await refreshLoad.promise;
    });
  });

  // 【補足】接続先 daemon が 'session_artifacts' 機能を持たなくなったら、キャッシュがあっても空一覧を返し、
  // 取得も行わないこと。
  it('hides cached artifacts when the daemon no longer supports them', async () => {
    sdkMock.actions.loadArtifacts.mockResolvedValue({
      artifacts: [artifact('cached-artifact')],
    });
    await renderHookHost();
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'cached-artifact',
    ]);

    sdkMock.connection = {
      ...sdkMock.connection,
      capabilities: { features: [] },
    };
    await rerenderHookHost();

    expect(latestState?.artifacts).toEqual([]);
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledOnce();
  });

  // 【補足】同じセッション ID のまま所有者だけが交代した（セッションが置き換えられた）場合、古い取得の完了を
  // 待たずに新しく取得して表示し、後から届いた古い応答（stale）は捨てること。
  it('loads a same-id replacement without waiting for the old owner', async () => {
    const oldLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts
      .mockReturnValueOnce(oldLoad.promise)
      .mockResolvedValueOnce({ artifacts: [artifact('replacement')] });

    await renderHookHost();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledOnce();

    sdkMock.ownerVersion += 1;
    await rerenderHookHost();

    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(2);
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'replacement',
    ]);

    await act(async () => {
      oldLoad.resolve({ artifacts: [artifact('stale')] });
      await oldLoad.promise;
    });
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'replacement',
    ]);
  });

  // 【補足】自動再取得の失敗シナリオを 4 段階で確認する:
  // 1. 初回取得の失敗 → loading=false、error=null（エラー表示しない）、空一覧
  // 2. artifactsVersion 変化で再取得成功 → 一覧が表示される（last-good の確立）
  // 3. 次の再取得が失敗 → last-good を表示したまま、error=null
  // 4. 同じ版数での再描画は再取得しない。版数が変われば再取得して回復する（パネルが固まらない）
  it('keeps automatic refresh failures silent and recovers on the next refresh (#7427)', async () => {
    // A transient `Failed to fetch` on an automatic refresh is noise the user
    // cannot act on. The panel keeps last-good artifacts when it has them,
    // clears `loading`, and exposes no error state.
    //
    // Every mocked load is a deferred settled explicitly inside `act` (and
    // awaited there), the same shape the pre-existing tests in this file
    // use: flushing with a bare microtask left the hook's refresh
    // continuation off the commit under full-suite parallel load, making
    // the last-good assertions intermittently see `artifacts === []`
    // (#7427 review).
    //
    // 日本語
    // 自動再取得での一時的な `Failed to fetch` は、ユーザーが対処しようのないノイズである。パネルは last-good
    // （前回正常に取得した一覧）があればそれを保ち、`loading` を解除し、エラー状態は公開しない。
    //
    // モックの各取得は、`act` の中で明示的に確定させ（そこで await する）Deferred にしている。このファイルの
    // 既存テストと同じ形である。素のマイクロタスクで処理を流すやり方では、スイート全体を並列実行した負荷下で
    // フックの再取得の続き（continuation）がコミットに間に合わず、last-good の検証が断続的に
    // `artifacts === []` を見てしまっていた（#7427 のレビュー）。
    const load1 = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const load2 = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const load3 = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const load4 = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts
      .mockReturnValueOnce(load1.promise)
      .mockReturnValueOnce(load2.promise)
      .mockReturnValueOnce(load3.promise)
      .mockReturnValueOnce(load4.promise);

    await renderHookHost();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(1);

    // Automatic refresh #1: initial mount fails before any last-good data exists.
    // （日本語）自動再取得 #1: last-good がまだ無い状態で、初回マウント時の取得が失敗する。
    await act(async () => {
      load1.reject(new Error('Failed to fetch'));
      await load1.promise.catch(() => undefined);
    });
    expect(latestState?.loading).toBe(false);
    expect(latestState?.error).toBeNull();
    expect(latestState?.artifacts).toEqual([]);

    // Automatic refresh #2: artifactsVersion recovers and establishes last-good.
    // （日本語）自動再取得 #2: artifactsVersion の変化で取得が回復し、last-good が確立する。
    sdkMock.artifactsVersion = 1;
    await rerenderHookHost();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(2);
    await act(async () => {
      load2.resolve({ artifacts: [artifact('current-artifact')] });
      await load2.promise;
    });
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'current-artifact',
    ]);
    expect(latestState?.loading).toBe(false);

    // Automatic refresh #3: artifactsVersion fails and keeps last-good.
    // （日本語）自動再取得 #3: artifactsVersion による取得が失敗し、last-good を保つ。
    sdkMock.artifactsVersion = 2;
    await rerenderHookHost();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(3);
    await act(async () => {
      load3.reject(new Error('Failed to fetch'));
      await load3.promise.catch(() => undefined);
    });
    expect(latestState?.loading).toBe(false);
    expect(latestState?.error).toBeNull();
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'current-artifact',
    ]);

    // Re-rendering the same version is not a new automatic refresh.
    // （日本語）同じ版数のまま再描画しても、新たな自動再取得にはならない。
    await rerenderHookHost();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(3);

    // The panel is not wedged: the next automatic refresh recovers.
    // （日本語）パネルは固まっていない: 次の自動再取得で回復する。
    sdkMock.artifactsVersion = 3;
    await rerenderHookHost();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(4);
    await act(async () => {
      load4.resolve({ artifacts: [artifact('recovered-artifact')] });
      await load4.promise;
    });
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'recovered-artifact',
    ]);
  });

  // 【補足】取得失敗で所有者が確定していない間も、空配列は毎回同じ参照（EMPTY_ARTIFACTS 等）を返すこと。
  it('keeps the empty artifacts reference stable while a load has not established an owner', async () => {
    // A session whose artifact load fails (e.g. a subagent session without an
    // artifacts endpoint) caches one empty array, so the hook must hand back
    // that stable reference. A fresh literal per render changes
    // `artifacts` identity on every render, which re-runs consumer effects
    // that depend on it and cascades into an infinite update loop.
    //
    // 日本語
    // 成果物の取得に失敗するセッション（例: artifacts エンドポイントを持たないサブエージェントのセッション）は
    // 空配列を 1 つキャッシュするので、フックはその安定した参照を返さなければならない。描画ごとに新しいリテラルを
    // 返すと `artifacts` の同一性が毎回変わり、それに依存する利用側の effect が再実行され、無限の更新ループへ連鎖する。
    const load = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts.mockReturnValueOnce(load.promise);

    await renderHookHost();
    await act(async () => {
      load.reject(new Error('Failed to fetch'));
      await load.promise.catch(() => undefined);
    });
    expect(latestState?.artifacts).toEqual([]);

    const firstReference = latestState?.artifacts;
    await rerenderHookHost();
    await rerenderHookHost();
    expect(latestState?.artifacts).toBe(firstReference);
  });

  // 【補足】再取得が 2 本重なり（版数 1 と 2）、古い方（追い越された方）が失敗しても、loading を表示せず
  // last-good を保ち、新しい方の成功結果で差し替えること。
  it('keeps background refreshes hidden through superseded failures', async () => {
    const initialLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const staleLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const finalLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts
      .mockReturnValueOnce(initialLoad.promise)
      .mockReturnValueOnce(staleLoad.promise)
      .mockReturnValueOnce(finalLoad.promise);

    await renderHookHost();
    await act(async () => {
      initialLoad.resolve({ artifacts: [artifact('current-artifact')] });
      await initialLoad.promise;
    });

    sdkMock.artifactsVersion = 1;
    await rerenderHookHost();
    expect(latestState?.loading).toBe(false);

    sdkMock.artifactsVersion = 2;
    await rerenderHookHost();
    // The stale failure lands while the superseding load is still in flight.
    // It must neither replace the last-good data nor expose a loading state.
    // （日本語）追い越した側の取得がまだ処理中の間に、古い取得の失敗が届く。
    // それは last-good を置き換えてもいけないし、読み込み中状態を見せてもいけない。
    await act(async () => {
      staleLoad.reject(new Error('Failed to fetch'));
      await staleLoad.promise.catch(() => undefined);
    });
    expect(latestState?.loading).toBe(false);
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'current-artifact',
    ]);

    await act(async () => {
      finalLoad.resolve({ artifacts: [artifact('replacement')] });
      await finalLoad.promise;
    });
    expect(latestState?.loading).toBe(false);
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'replacement',
    ]);
  });

  // 【補足】追い越された古い再取得が「成功」で後から届いても、その結果（stale-artifact）は採用しないこと。
  // リクエスト番号（requestId）が最新でない応答はキャッシュへ書き込まない。
  it('ignores stale success from superseded artifact refreshes', async () => {
    const initialLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const staleLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const finalLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts
      .mockReturnValueOnce(initialLoad.promise)
      .mockReturnValueOnce(staleLoad.promise)
      .mockReturnValueOnce(finalLoad.promise);

    await renderHookHost();
    await act(async () => {
      initialLoad.resolve({ artifacts: [artifact('current-artifact')] });
      await initialLoad.promise;
    });

    sdkMock.artifactsVersion = 1;
    await rerenderHookHost();
    sdkMock.artifactsVersion = 2;
    await rerenderHookHost();

    await act(async () => {
      staleLoad.resolve({ artifacts: [artifact('stale-artifact')] });
      await staleLoad.promise;
    });
    expect(latestState?.loading).toBe(false);
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'current-artifact',
    ]);

    await act(async () => {
      finalLoad.resolve({ artifacts: [artifact('replacement')] });
      await finalLoad.promise;
    });
    expect(latestState?.loading).toBe(false);
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'replacement',
    ]);
  });

  // 【補足】版数が 1 → 2 → 1 と「以前見た値に戻る」場合も変化として再取得すること。
  it('refreshes when the version returns to a previously-seen value (#7427)', async () => {
    // The version effect's previous-value bookkeeping must survive a
    // NON-MONOTONIC sequence: starting at a non-zero version, a return to a
    // previously-seen value is still a transition. A mutant that forgets to
    // record the seen version keeps comparing against the mount value and
    // silently skips the returning refresh (stale panel, suite green).
    //
    // 日本語
    // 版数用 effect が持つ「前回値」の記録は、単調増加でない（NON-MONOTONIC）列でも正しく機能しなければならない。
    // 0 以外の版数から始まり、以前見た値へ戻るのも変化である。見た版数を記録し忘れる変異（mutant）実装だと、
    // マウント時の値と比べ続けて、戻ってきたときの再取得を黙って飛ばしてしまう（パネルは古いまま、テストは緑）。
    const load1 = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const load2 = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const load3 = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts
      .mockReturnValueOnce(load1.promise)
      .mockReturnValueOnce(load2.promise)
      .mockReturnValueOnce(load3.promise);
    sdkMock.artifactsVersion = 1;

    await renderHookHost();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(1);
    await act(async () => {
      load1.resolve({ artifacts: [artifact('v1')] });
      await load1.promise;
    });

    sdkMock.artifactsVersion = 2;
    await rerenderHookHost();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(2);
    await act(async () => {
      load2.resolve({ artifacts: [artifact('v2')] });
      await load2.promise;
    });

    // Back to a previously-seen version — must fire again.
    // （日本語）以前見た版数に戻る — 再取得が再び走らなければならない。
    sdkMock.artifactsVersion = 1;
    await rerenderHookHost();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(3);
    await act(async () => {
      load3.resolve({ artifacts: [artifact('v1-again')] });
      await load3.promise;
    });
    expect(latestState?.artifacts.map((item) => item.id)).toEqual(['v1-again']);
  });

  // 【補足】取得中に所有者が交代した（再描画はまだ起きていない）場合、その応答を表示しないこと。
  // リクエスト番号のチェックは通ってしまうため、所有者チェックだけがこれを防ぐことを個別に確認する。
  it('drops an in-flight load whose session owner flipped mid-flight (#7427)', async () => {
    // The success guard is `requestId stale OR owner stale`. The requestId
    // half is exercised by the supersede tests; the OWNER half needs its own
    // pin: the provider flips `isCurrent` the instant the session switches —
    // BEFORE any re-render — so an in-flight load resolving in that window
    // passes the requestId check and only the owner check stops it from
    // painting the previous session's artifacts.
    //
    // 日本語
    // 成功時のガードは「requestId が古い、または owner が古い」。requestId 側は追い越しのテストで検証済みだが、
    // OWNER 側には専用の確認が要る: プロバイダはセッションが切り替わった瞬間（再描画より「前」）に `isCurrent` を
    // 反転させる。そのため、その隙間に完了した処理中の取得は requestId チェックを通過し、前のセッションの成果物を
    // 描画するのを止めるのは owner チェックだけになる。
    const initialLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const inFlightLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts
      .mockReturnValueOnce(initialLoad.promise)
      .mockReturnValueOnce(inFlightLoad.promise);

    await renderHookHost();
    await act(async () => {
      initialLoad.resolve({ artifacts: [artifact('current-artifact')] });
      await initialLoad.promise;
    });

    // Start refresh #2 via a version bump (owner captured at version 0)...
    // （日本語）版数を上げて再取得 #2 を開始する（owner は版 0 の時点で捕捉されている）…
    sdkMock.artifactsVersion = 1;
    await rerenderHookHost();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(2);

    // ...then the session flips mid-flight, without a re-render landing yet.
    // （日本語）…その後、再描画がまだ起きないうちに、取得途中でセッションが切り替わる。
    sdkMock.ownerVersion += 1;
    await act(async () => {
      inFlightLoad.resolve({ artifacts: [artifact('stale')] });
      await inFlightLoad.promise;
      // Restore before the act finishes so later assertions see a clean
      // owner; the guard already evaluated against the flipped value.
      // （日本語）act が終わる前に元に戻し、後続の検証がきれいな owner を見るようにする。
      // ガードは既に反転した値に対して評価済みである。
      sdkMock.ownerVersion = 0;
    });
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'current-artifact',
    ]);
  });

  // 【補足】同じセッションで追いつき（catchingUp=true）中は、版数が変わっても取得せず last-good を表示し続ける。
  // 追いつきが終わったら取得して照合すること。
  it('reconciles after same-session catch-up without clearing last-good artifacts', async () => {
    const initialLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    const reconcileLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts
      .mockReturnValueOnce(initialLoad.promise)
      .mockReturnValueOnce(reconcileLoad.promise);

    await renderHookHost();
    await act(async () => {
      initialLoad.resolve({ artifacts: [artifact('current-artifact')] });
      await initialLoad.promise;
    });
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(1);

    sdkMock.connection.catchingUp = true;
    sdkMock.artifactsVersion += 1;
    await rerenderHookHost();
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'current-artifact',
    ]);
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(1);

    sdkMock.connection.catchingUp = false;
    await rerenderHookHost();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(2);
    await act(async () => {
      reconcileLoad.resolve({ artifacts: [artifact('reconciled-artifact')] });
      await reconcileLoad.promise;
    });
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'reconciled-artifact',
    ]);
  });

  // 【補足】接続時に daemon が埋め込んだ復元スナップショット（restoredArtifacts）は、追いつき中でも即座に表示する。
  // 追いつき後の本取得中もスナップショットを表示し続け（loading=false でちらつかない）、取得結果で置き換えること。
  it('shows the load-embedded snapshot while catching up, then the live fetch wins', async () => {
    sdkMock.connection = {
      status: 'connected',
      sessionId: 'session-a',
      capabilities: { features: ['session_artifacts'] },
      catchingUp: true,
      restoredArtifacts: [artifact('early-artifact')],
      restoredArtifactsSessionId: 'session-a',
    };
    const liveLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts.mockReturnValueOnce(liveLoad.promise);

    await renderHookHost();
    // The gated fetch is blocked by catchingUp, but the embedded snapshot is
    // already visible so a session-level entry can render before the replay.
    // （日本語）条件付きの取得は catchingUp で止められているが、埋め込みスナップショットは既に見えているので、
    // セッション単位の項目を履歴の再生より前に描画できる。
    expect(sdkMock.actions.loadArtifacts).not.toHaveBeenCalled();
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'early-artifact',
    ]);

    sdkMock.connection.catchingUp = false;
    await rerenderHookHost();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(1);
    // The snapshot still supplies the list while the gated fetch is in flight,
    // so the panel must not flip to a skeleton (early-list -> spinner flicker).
    // （日本語）条件付き取得が処理中の間もスナップショットが一覧を供給しているので、パネルをスケルトン表示へ
    // 切り替えてはならない（早期一覧 → スピナーのちらつき）。
    expect(latestState?.loading).toBe(false);
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'early-artifact',
    ]);
    await act(async () => {
      liveLoad.resolve({ artifacts: [artifact('live-artifact')] });
      await liveLoad.promise;
    });
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'live-artifact',
    ]);
  });

  // 【補足】楽観的な切替（sessionId だけ先に B へ変わり、スナップショットは A のまま残る）で、
  // A のスナップショットを B の一覧として表示しないこと（restoredArtifactsSessionId の照合による）。
  it('does not leak the previous session snapshot after an optimistic switch to a session without artifacts', async () => {
    sdkMock.connection = {
      status: 'connected',
      sessionId: 'session-a',
      capabilities: { features: ['session_artifacts'] },
      catchingUp: true,
      restoredArtifacts: [artifact('a-only')],
      restoredArtifactsSessionId: 'session-a',
    };
    await renderHookHost();
    expect(latestState?.artifacts.map((item) => item.id)).toEqual(['a-only']);

    // Optimistic switch: sessionId moves to B while the snapshot still carries
    // A's id (the provider spreads ...current). B has no artifacts, so no new
    // snapshot lands and the gated fetch stays blocked by catchingUp.
    // （日本語）楽観的な切替: スナップショットが A の ID を持ったまま（プロバイダが ...current を展開するため）
    // sessionId が B へ移る。B には成果物が無いので新しいスナップショットは届かず、条件付き取得も catchingUp で
    // 止められたままになる。
    sdkMock.connection = {
      ...sdkMock.connection,
      sessionId: 'session-b',
    };
    await rerenderHookHost();
    expect(latestState?.artifacts).toEqual([]);
  });

  // 【補足】追いつき後の最初の取得が失敗しても、空配列をキャッシュしてスナップショットを隠さないこと。
  // その後の取得が成功すれば、空一覧であってもスナップショットより優先され、hydrated=true になること。
  it('keeps the load-embedded snapshot when the first gated fetch fails', async () => {
    sdkMock.connection = {
      status: 'connected',
      sessionId: 'session-a',
      capabilities: { features: ['session_artifacts'] },
      catchingUp: true,
      restoredArtifacts: [artifact('early-artifact')],
      restoredArtifactsSessionId: 'session-a',
    };
    const failedLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts.mockReturnValueOnce(failedLoad.promise);

    await renderHookHost();
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'early-artifact',
    ]);

    // Catch-up clears and the gated fetch rejects once (a daemon restart or a
    // transient 5xx at exactly the moment this feature exploits). The snapshot
    // must keep showing: a cached [] would shadow it for the hook's whole life,
    // since ?? does not fall through on a defined empty array.
    // （日本語）追いつきが終わり、条件付き取得が 1 回失敗する（daemon の再起動や一時的な 5xx が、ちょうどこの機能が
    // 効く瞬間に起きた場合）。スナップショットは表示し続けなければならない。[] をキャッシュすると、`??` は定義済みの
    // 空配列では右辺へ進まないため、フックが生きている間ずっとスナップショットを覆い隠してしまう。
    sdkMock.connection.catchingUp = false;
    await rerenderHookHost();
    await act(async () => {
      failedLoad.reject(new Error('Failed to fetch'));
      await failedLoad.promise.catch(() => undefined);
    });
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'early-artifact',
    ]);

    // A *successful* fetch still wins over the snapshot — even an empty one,
    // because success records a hydrated owner (the fix keys on that, not on
    // the snapshot's presence alone).
    // （日本語）「成功した」取得は、たとえ空でもスナップショットより優先される。成功時には hydrated の所有者が
    // 記録されるからである（修正はスナップショットの有無だけでなく、そちらを基準にしている）。
    const recoveryLoad = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    sdkMock.actions.loadArtifacts.mockReturnValueOnce(recoveryLoad.promise);
    sdkMock.artifactsVersion = 1;
    await rerenderHookHost();
    await act(async () => {
      recoveryLoad.resolve({ artifacts: [] });
      await recoveryLoad.promise;
    });
    expect(latestState?.artifacts).toEqual([]);
    expect(latestState?.hydrated).toBe(true);
  });

  // 【補足】件数ヒント（artifactCountHint）: セッション一覧でクリックしてから成果物が読み込まれるまでの間、
  // 「成果物が N 件ある」ことを先に表示するための値。権威あるデータ（キャッシュや復元スナップショット）が
  // 届いたら役目を終えて undefined になる。別セッションのヒントや 0 件のヒントは使わない。
  describe('click-time artifact count hint', () => {
    it('exposes the hint while no authoritative data exists', async () => {
      sdkMock.connection = {
        status: 'connecting',
        sessionId: 'session-b',
        capabilities: { features: ['session_artifacts'] },
        artifactCountHint: 4,
        artifactCountHintSessionId: 'session-b',
      };
      await renderHookHost();
      expect(latestState?.artifactCountHint).toBe(4);
      expect(latestState?.artifacts).toEqual([]);
      expect(sdkMock.actions.loadArtifacts).not.toHaveBeenCalled();
    });

    it('withholds the hint when it belongs to another session (optimistic switch)', async () => {
      sdkMock.connection = {
        status: 'connecting',
        sessionId: 'session-b',
        capabilities: { features: ['session_artifacts'] },
        artifactCountHint: 4,
        artifactCountHintSessionId: 'session-a',
      };
      await renderHookHost();
      expect(latestState?.artifactCountHint).toBeUndefined();
    });

    it('ignores a zero hint (no entry to show)', async () => {
      sdkMock.connection = {
        status: 'connecting',
        sessionId: 'session-b',
        capabilities: { features: ['session_artifacts'] },
        artifactCountHint: 0,
        artifactCountHintSessionId: 'session-b',
      };
      await renderHookHost();
      expect(latestState?.artifactCountHint).toBeUndefined();
    });

    it('retires the hint once the keyed restored snapshot lands', async () => {
      sdkMock.connection = {
        status: 'connected',
        sessionId: 'session-b',
        capabilities: { features: ['session_artifacts'] },
        catchingUp: true,
        artifactCountHint: 4,
        artifactCountHintSessionId: 'session-b',
      };
      await renderHookHost();
      expect(latestState?.artifactCountHint).toBe(4);

      sdkMock.connection.restoredArtifacts = [artifact('restored')];
      sdkMock.connection.restoredArtifactsSessionId = 'session-b';
      await rerenderHookHost();
      expect(latestState?.artifactCountHint).toBeUndefined();
      expect(latestState?.artifacts.map((item) => item.id)).toEqual([
        'restored',
      ]);
    });

    it('retires the hint once the gated fetch caches a list, even an empty one', async () => {
      sdkMock.connection = {
        status: 'connected',
        sessionId: 'session-b',
        capabilities: { features: ['session_artifacts'] },
        catchingUp: false,
        artifactCountHint: 4,
        artifactCountHintSessionId: 'session-b',
      };
      const load = deferred<{ artifacts: DaemonSessionArtifact[] }>();
      sdkMock.actions.loadArtifacts.mockReturnValueOnce(load.promise);
      await renderHookHost();
      expect(latestState?.artifactCountHint).toBe(4);

      await act(async () => {
        load.resolve({ artifacts: [] });
        await load.promise;
      });
      expect(latestState?.artifactCountHint).toBeUndefined();
      expect(latestState?.artifacts).toEqual([]);
    });
  });
});
