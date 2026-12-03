/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import {
  BRAND_RETRY_DELAY_MS,
  DaemonWorkspaceProvider,
  useDaemonWorkspace,
  useOptionalDaemonWorkspace,
  type DaemonWorkspaceActions,
  type DaemonWorkspaceContextValue,
} from './DaemonWorkspaceProvider.js';
import { useDaemonSessions } from './hooks/useDaemonSessions.js';
import { useOptionalComposerWorkspace } from '../../hooks/useComposerWorkspace.js';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context.js';

// 【補足】このファイルの役割: ./DaemonWorkspaceProvider.tsx（daemon 1 つへの接続単位「ワークスペース」の
// 状態を React コンテキストで配下に配るプロバイダー）の単体テスト。jsdom 上で実際に描画して検証する。
// 主な検証対象:
// - コンテキストの公開（useDaemonWorkspace / useOptionalDaemonWorkspace / composer 用ブリッジ）
// - ホワイトラベル用ブランド（GET /brand）の取得・確定（settle）・再試行・接続先切替時の扱い
// - capabilities（daemon の機能一覧）の取得・再取得と、古い応答が新しい結果を上書きしない世代管理
// - プロバイダー外で使われたときのエラーメッセージ（重複モジュール検出などの診断）
// - ワークスペース操作（actions）が SDK の正しいメソッドに委譲されること
//
// 【補足】SDK の DaemonClient を丸ごと MockDaemonClient に差し替える。vi.mock() のファクトリーは
// import より先（ファイル読み込み時）に実行されるため、そこで使うモックは vi.hoisted() で
// 同じく先に作っておく必要がある（AGENTS.md のテストの注意点）。各メソッドは全インスタンスで共有する
// vi.fn() で、reset() が各テストの前に既定の応答（空一覧など）を設定し直す。
const sdkMocks = vi.hoisted(() => {
  const capabilities = vi.fn();
  const brand = vi.fn();
  const workspaceMcp = vi.fn();
  const workspaceMcpTools = vi.fn();
  const workspaceMcpResources = vi.fn();
  const restartMcpServer = vi.fn();
  const workspaceSkills = vi.fn();
  const setWorkspaceSkillEnabled = vi.fn();
  const installWorkspaceSkill = vi.fn();
  const deleteWorkspaceSkill = vi.fn();
  const workspaceAcpStatus = vi.fn();
  const workspaceAcpPreheat = vi.fn();
  const workspaceTools = vi.fn();
  const setWorkspaceToolEnabled = vi.fn();
  const workspaceMemory = vi.fn();
  const readWorkspaceFile = vi.fn();
  const writeWorkspaceMemory = vi.fn();
  const listWorkspaceAgents = vi.fn();
  const getWorkspaceAgent = vi.fn();
  const createWorkspaceAgent = vi.fn();
  const deleteWorkspaceAgent = vi.fn();
  const workspaceProviders = vi.fn();
  const listWorkspaceSessionsPage = vi.fn();
  const deleteSessionsData = vi.fn();
  const exportSession = vi.fn();
  const daemonStatus = vi.fn();
  const instances: MockDaemonClient[] = [];

  class MockDaemonClient {
    constructor(opts: unknown) {
      this.baseUrl = (opts as { baseUrl?: string }).baseUrl;
      instances.push(this);
    }

    /** The baseUrl this client was constructed with, for attribution. （このクライアントの生成時の baseUrl。呼び出し元の識別用。） */
    readonly baseUrl: string | undefined;

    // Per-instance wrapper so a test can attribute each call to the client
    // it was issued against; delegates to the shared mock so the existing
    // queue/count assertions are unaffected.
    // インスタンスごとのラッパー。テストが各呼び出しを「どのクライアントに対して発行されたか」で
    // 区別できるようにする。中身は共有モックに委譲するので、既存のキュー（mockResolvedValueOnce の順番）や
    // 呼び出し回数のアサーションには影響しない。
    // 【補足】接続先（baseUrl）を切り替えたときに、ブランド取得が新旧どちらのクライアントに
    // 送られたかを検証するテストで使う。
    brand = vi.fn(() => brand());

    workspaceByCwd = vi.fn(() => ({
      runtimeMcpTools: workspaceMcpTools,
      runtimeMcpResources: workspaceMcpResources,
    }));

    capabilities = capabilities;
    workspaceMcp = workspaceMcp;
    workspaceMcpTools = workspaceMcpTools;
    workspaceMcpResources = workspaceMcpResources;
    restartMcpServer = restartMcpServer;
    workspaceSkills = workspaceSkills;
    setWorkspaceSkillEnabled = setWorkspaceSkillEnabled;
    installWorkspaceSkill = installWorkspaceSkill;
    deleteWorkspaceSkill = deleteWorkspaceSkill;
    workspaceAcpStatus = workspaceAcpStatus;
    workspaceAcpPreheat = workspaceAcpPreheat;
    workspaceTools = workspaceTools;
    setWorkspaceToolEnabled = setWorkspaceToolEnabled;
    workspaceMemory = workspaceMemory;
    readWorkspaceFile = readWorkspaceFile;
    writeWorkspaceMemory = writeWorkspaceMemory;
    listWorkspaceAgents = listWorkspaceAgents;
    getWorkspaceAgent = getWorkspaceAgent;
    createWorkspaceAgent = createWorkspaceAgent;
    deleteWorkspaceAgent = deleteWorkspaceAgent;
    workspaceProviders = workspaceProviders;
    listWorkspaceSessionsPage = listWorkspaceSessionsPage;
    deleteSessionsData = deleteSessionsData;
    exportSession = exportSession;
    daemonStatus = daemonStatus;
    dispose = vi.fn();
  }

  return {
    MockDaemonClient,
    capabilities,
    brand,
    workspaceMcp,
    workspaceMcpTools,
    workspaceMcpResources,
    restartMcpServer,
    workspaceSkills,
    setWorkspaceSkillEnabled,
    installWorkspaceSkill,
    deleteWorkspaceSkill,
    workspaceAcpStatus,
    workspaceAcpPreheat,
    workspaceTools,
    setWorkspaceToolEnabled,
    workspaceMemory,
    readWorkspaceFile,
    writeWorkspaceMemory,
    listWorkspaceAgents,
    getWorkspaceAgent,
    createWorkspaceAgent,
    deleteWorkspaceAgent,
    workspaceProviders,
    listWorkspaceSessionsPage,
    deleteSessionsData,
    exportSession,
    daemonStatus,
    instances,
    reset() {
      instances.length = 0;
      capabilities.mockReset();
      capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: [],
      });
      brand.mockReset();
      brand.mockResolvedValue({});
      workspaceMcp.mockReset();
      workspaceMcp.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        servers: [],
      });
      workspaceMcpTools.mockReset();
      workspaceMcpTools.mockResolvedValue({
        v: 1,
        serverName: 'mock',
        tools: [],
      });
      workspaceMcpResources.mockReset();
      workspaceMcpResources.mockResolvedValue({
        v: 1,
        serverName: 'mock',
        resources: [],
      });
      restartMcpServer.mockReset();
      restartMcpServer.mockResolvedValue({ restarted: true });
      workspaceSkills.mockReset();
      workspaceSkills.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [],
      });
      setWorkspaceSkillEnabled.mockReset();
      setWorkspaceSkillEnabled.mockResolvedValue({
        skillName: 'review',
        enabled: false,
        changed: true,
        activation: 'applied',
        sessionsRefreshed: 1,
        sessionsFailed: 0,
      });
      installWorkspaceSkill.mockReset();
      installWorkspaceSkill.mockResolvedValue({
        skillName: 'review',
        scope: 'workspace',
        installedPath: '/mock-workspace/.qwen/skills/review/SKILL.md',
      });
      deleteWorkspaceSkill.mockReset();
      deleteWorkspaceSkill.mockResolvedValue({
        skillName: 'review',
        scope: 'workspace',
        deleted: true,
      });
      workspaceAcpStatus.mockReset();
      workspaceAcpStatus.mockResolvedValue({ channelLive: true });
      workspaceAcpPreheat.mockReset();
      workspaceAcpPreheat.mockResolvedValue({
        ready: true,
        channelLive: true,
        durationMs: 1,
      });
      workspaceTools.mockReset();
      workspaceTools.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        acpChannelLive: true,
        tools: [],
      });
      setWorkspaceToolEnabled.mockReset();
      setWorkspaceToolEnabled.mockResolvedValue({ ok: true });
      workspaceMemory.mockReset();
      workspaceMemory.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        files: [],
      });
      readWorkspaceFile.mockReset();
      readWorkspaceFile.mockResolvedValue({ path: 'QWEN.md', text: '' });
      writeWorkspaceMemory.mockReset();
      writeWorkspaceMemory.mockResolvedValue({ ok: true });
      listWorkspaceAgents.mockReset();
      listWorkspaceAgents.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        agents: [],
      });
      getWorkspaceAgent.mockReset();
      getWorkspaceAgent.mockResolvedValue({ agent: undefined });
      createWorkspaceAgent.mockReset();
      createWorkspaceAgent.mockResolvedValue({ ok: true });
      deleteWorkspaceAgent.mockReset();
      deleteWorkspaceAgent.mockResolvedValue(undefined);
      workspaceProviders.mockReset();
      workspaceProviders.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        providers: [],
      });
      listWorkspaceSessionsPage.mockReset();
      listWorkspaceSessionsPage.mockResolvedValue({ sessions: [] });
      deleteSessionsData.mockReset();
      deleteSessionsData.mockResolvedValue({
        removed: [],
        notFound: [],
        errors: [],
      });
      exportSession.mockReset();
      exportSession.mockResolvedValue({
        content: '<html>export</html>',
        filename: 'session.html',
        mimeType: 'text/html',
        format: 'html',
      });
      daemonStatus.mockReset();
      daemonStatus.mockResolvedValue({
        v: 1,
        detail: 'summary',
        status: 'ok',
        issues: [],
      });
    },
  };
});

// 【補足】@qwen-code/sdk/daemon モジュールのうち DaemonClient だけをモックに置き換え、
// DaemonHttpError などその他のエクスポートは本物（importOriginal）を使う部分モック。
vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/sdk/daemon')>();
  return {
    ...actual,
    DaemonClient: sdkMocks.MockDaemonClient,
  };
});

describe('DaemonWorkspaceProvider', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    sdkMocks.reset();
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    vi.unstubAllGlobals();
  });

  // 【補足】既定の baseUrl で DaemonWorkspaceProvider を描画するヘルパー。autoConnect は既定で有効なので、
  // 描画するとクライアント生成・capabilities とブランドの取得が始まる。各テストは act() 内で
  // setTimeout(0) を await して、これらの非同期処理と状態更新を反映させてから検証する。
  function renderWithProvider(children: ReactNode) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    return new Promise<void>((resolve) => {
      act(() => {
        root?.render(
          <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:4170">
            {children}
          </DaemonWorkspaceProvider>,
        );
      });
      resolve();
    });
  }

  // 【補足】autoConnect で接続すると、コンテキストに baseUrl と、capabilities から得た
  // 作業ディレクトリ（workspaceCwd）が公開されること。
  it('exposes workspace context with autoConnect', async () => {
    let context: DaemonWorkspaceContextValue | undefined;

    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(context).toBeDefined();
    expect(context?.baseUrl).toBe('http://127.0.0.1:4170');
    expect(context?.workspaceCwd).toBe('/mock-workspace');
  });

  // 【補足】入力欄（composer）用のコンテキスト（../../hooks/useComposerWorkspace）にも、
  // ワークスペースのコンテキスト値が「同一オブジェクトのまま」渡されること。
  // 別オブジェクトになると、参照の同一性で再描画を抑えている利用側が無駄に再描画される。
  it('bridges the identical workspace value into the composer context', async () => {
    let daemonContext: DaemonWorkspaceContextValue | undefined;
    let composerContext: DaemonWorkspaceContextValue | undefined;

    function Harness() {
      daemonContext = useOptionalDaemonWorkspace();
      composerContext = useOptionalComposerWorkspace();
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(daemonContext).toBeDefined();
    // The bridge's whole contract is passing the memoized value unchanged.
    // このブリッジの役割は、メモ化された値をそのまま渡すことに尽きる。
    expect(composerContext).toBe(daemonContext);
  });

  // 【補足】autoConnect={false} でクライアントが無いときは、composer 用コンテキストは undefined のまま。
  it('leaves the composer context undefined without a client', async () => {
    let composerContext: DaemonWorkspaceContextValue | undefined;
    let seen = false;

    function Harness() {
      composerContext = useOptionalComposerWorkspace();
      seen = true;
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <DaemonWorkspaceProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={false}
        >
          <Harness />
        </DaemonWorkspaceProvider>,
      );
    });

    expect(seen).toBe(true);
    expect(composerContext).toBeUndefined();
  });

  // 【補足】ここから下はブランド（ホワイトラベル: 製品名やロゴを daemon 側の設定で差し替える機能）の
  // テスト群。brand は取得結果、brandSettled は「結果が確定したか」（取得成功、または 404 で
  // 『ブランド無し』と確定した場合に true）を表す。確定していれば、利用側は前回のページ表示時に
  // キャッシュしたブランド（タブのタイトル等）を消してよいと判断できる。
  it('exposes the daemon-resolved brand on the workspace context', async () => {
    sdkMocks.brand.mockResolvedValue({ name: 'QiuQiu Code' });
    let context: DaemonWorkspaceContextValue | undefined;

    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(sdkMocks.brand).toHaveBeenCalledTimes(1);
    expect(context?.brand).toEqual({ name: 'QiuQiu Code' });
    expect(context?.brandSettled).toBe(true);
  });

  it('keeps the connection healthy when the daemon has no /brand route', async () => {
    // An older daemon answers 404 — the one definitive "no brand here"
    // answer. Branding is cosmetic, so the failure is swallowed and the
    // client falls back to its built-in brand rather than putting the whole
    // shell into an error state. The fetch still SETTLES — that is what lets
    // a consumer clear branding cached from an earlier daemon.
    // 古い daemon は 404 を返す。これが唯一の確定的な「ここにブランドは無い」という答え。ブランドは
    // 見た目だけの要素なので、失敗は握りつぶし、シェル全体をエラー状態にする代わりに組み込みの
    // ブランドへフォールバックする。それでも取得は「確定（SETTLE）」する — これにより利用側は、
    // 以前の daemon からキャッシュしたブランドを消せる。
    sdkMocks.brand.mockRejectedValue(
      new DaemonHttpError(404, undefined, '404 not found'),
    );
    let context: DaemonWorkspaceContextValue | undefined;

    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(context?.brand).toBeUndefined();
    expect(context?.brandSettled).toBe(true);
    expect(context?.status).toBe('connected');
    expect(context?.error).toBeUndefined();
  });

  it('does not settle the brand on a retryable failure', async () => {
    // A 503 while the deferred runtime is still starting (likewise a 429 or a
    // transport failure) means unknown, not "no brand configured". Settling
    // would report an authoritative empty brand — resetting the tab title and
    // deleting the pre-paint cache mid-session — over a blip that is never
    // retried.
    // 遅延起動のランタイムがまだ起動中の 503（429 や通信失敗も同様）は「不明」であって、
    // 「ブランド未設定」ではない。ここで確定させると権威ある空のブランドを報告してしまい、
    // 再試行されない一時的障害のせいで、セッション途中にタブのタイトルがリセットされ、
    // 描画前用のキャッシュ（pre-paint cache）が消されてしまう。
    sdkMocks.brand.mockRejectedValue(
      new DaemonHttpError(503, undefined, 'runtime starting'),
    );
    let context: DaemonWorkspaceContextValue | undefined;

    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(context?.brand).toBeUndefined();
    expect(context?.brandSettled).toBe(false);
    expect(context?.status).toBe('connected');
    expect(context?.error).toBeUndefined();
  });

  it('re-issues the brand fetch on refreshBrand, keeping the 404-only settle rule', async () => {
    // The retryable failure above leaves the brand unsettled for the page's
    // lifetime without a re-ask. refreshBrand is that re-ask: it re-issues
    // the fetch for the SAME client, and the retry applies the same settle
    // rule — a 404 settles, another retryable failure stays unsettled.
    // 上の再試行可能な失敗は、聞き直さない限りページの寿命中ずっとブランドを未確定のままにする。
    // refreshBrand がその「聞き直し」で、同じクライアントに対して取得を再発行し、再試行でも同じ確定
    // ルールを適用する — 404 なら確定、再び再試行可能な失敗なら未確定のまま。
    // 【補足】refreshBrand は、接続が回復したとき（DaemonWorkspaceProvider の可用性 effect）などから呼ばれる。
    sdkMocks.brand
      .mockRejectedValueOnce(
        new DaemonHttpError(503, undefined, 'runtime starting'),
      )
      .mockResolvedValueOnce({ name: 'QiuQiu Code' });
    let context: DaemonWorkspaceContextValue | undefined;

    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(sdkMocks.brand).toHaveBeenCalledTimes(1);
    expect(context?.brandSettled).toBe(false);

    await act(async () => {
      context?.refreshBrand?.();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(sdkMocks.brand).toHaveBeenCalledTimes(2);
    expect(context?.brand).toEqual({ name: 'QiuQiu Code' });
    expect(context?.brandSettled).toBe(true);
  });

  // 【補足】初回 503 → refreshBrand で 404 の場合、「ブランドは確実に無い」として確定すること。
  it('lets a retried 404 settle the brand as definitively absent', async () => {
    sdkMocks.brand
      .mockRejectedValueOnce(
        new DaemonHttpError(503, undefined, 'runtime starting'),
      )
      .mockRejectedValueOnce(
        new DaemonHttpError(404, undefined, '404 not found'),
      );
    let context: DaemonWorkspaceContextValue | undefined;

    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(context?.brandSettled).toBe(false);

    await act(async () => {
      context?.refreshBrand?.();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(sdkMocks.brand).toHaveBeenCalledTimes(2);
    expect(context?.brand).toBeUndefined();
    expect(context?.brandSettled).toBe(true);
  });

  it('does not re-issue the fetch when the brand is already resolved or settled', async () => {
    // The gate protects the mid-session brand: an already-resolved brand must
    // not be blanked by a recovery-path refresh, and a definitive 404 must
    // not be turned back into "loading".
    // このゲート（再取得してよいかの判定）は、セッション途中のブランドを守る。取得済みのブランドを
    // 回復経路の再取得で空にしてはならず、確定済みの 404 を「読み込み中」に戻してもならない。
    sdkMocks.brand.mockResolvedValue({ name: 'QiuQiu Code' });
    let context: DaemonWorkspaceContextValue | undefined;

    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(context?.brand).toEqual({ name: 'QiuQiu Code' });

    await act(async () => {
      context?.refreshBrand?.();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(sdkMocks.brand).toHaveBeenCalledTimes(1);
    expect(context?.brand).toEqual({ name: 'QiuQiu Code' });
    expect(context?.brandSettled).toBe(true);
  });

  it('retries a retryable failure once on its own, without a refreshBrand call', async () => {
    // A 429 with a one-token bucket (capabilities took the other), a 503
    // while the runtime starts, or a transport blip must not leave the shell
    // split-brained — built-in name in-app, cached white-label in the tab —
    // until a manual reload. One bounded retry fires without any caller.
    // Fake timers drive the retry delay: the case must not sleep through the
    // production constant on a real clock.
    // 1 トークンしかないバケットでの 429（もう 1 つは capabilities が使った）、ランタイム起動中の 503、
    // 通信の瞬断のいずれでも、手動でリロードするまでシェルが「分裂状態」— アプリ内は組み込みの名前、
    // タブはキャッシュ済みのホワイトラベル — のままになってはならない。呼び出し側が無くても、
    // 上限 1 回の再試行が自動で走る。
    // 再試行の待ち時間は偽タイマーで進める: 本番の定数分だけ実時計で待つようなテストにしてはならない。
    vi.useFakeTimers();
    try {
      sdkMocks.brand
        .mockRejectedValueOnce(new DaemonHttpError(429, undefined, 'limited'))
        .mockResolvedValueOnce({ name: 'QiuQiu Code' });
      let context: DaemonWorkspaceContextValue | undefined;

      function Harness() {
        context = useOptionalDaemonWorkspace();
        return null;
      }

      await renderWithProvider(<Harness />);
      await act(async () => {
        await Promise.resolve();
      });
      // The immediate aftermath is still the unsettled "unknown" state.
      // 失敗直後はまだ未確定の「不明」状態。
      expect(sdkMocks.brand).toHaveBeenCalledTimes(1);
      expect(context?.brandSettled).toBe(false);

      await act(async () => {
        vi.advanceTimersByTime(BRAND_RETRY_DELAY_MS);
        await Promise.resolve();
      });

      expect(sdkMocks.brand).toHaveBeenCalledTimes(2);
      expect(context?.brand).toEqual({ name: 'QiuQiu Code' });
      expect(context?.brandSettled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('warns once a retryable failure persists past the retry, but not on a definitive 404', async () => {
    // The daemon's stderr cannot cover a request that never arrived, so the
    // exhausted-retry state gets the console. A 404 is an expected old-daemon
    // state and stays silent.
    // 届かなかったリクエストは daemon の stderr では把握できないので、再試行を使い切った状態は
    // コンソールに出す。404 は古い daemon では想定どおりの状態なので、何も出さない。
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      sdkMocks.brand.mockRejectedValue(
        new DaemonHttpError(503, undefined, 'runtime starting'),
      );
      let context: DaemonWorkspaceContextValue | undefined;

      function Harness() {
        context = useOptionalDaemonWorkspace();
        return null;
      }

      await renderWithProvider(<Harness />);
      await act(async () => {
        await Promise.resolve();
      });
      // Silent while the retry is still pending.
      // 再試行待ちの間は何も出力しない。
      expect(warn).not.toHaveBeenCalled();

      await act(async () => {
        vi.advanceTimersByTime(BRAND_RETRY_DELAY_MS);
        await Promise.resolve();
      });
      expect(sdkMocks.brand).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('brand could not be fetched'),
      );
      expect(context?.brandSettled).toBe(false);

      warn.mockClear();
      sdkMocks.brand.mockRejectedValue(
        new DaemonHttpError(404, undefined, '404 not found'),
      );
      await act(async () => {
        context?.refreshBrand?.();
        await Promise.resolve();
      });
      expect(sdkMocks.brand).toHaveBeenCalledTimes(3);
      expect(context?.brandSettled).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it('does not re-issue the fetch while one is in flight', async () => {
    // The in-flight gate leg: a recovery-path refresh during the mount fetch
    // must not supersede it into a duplicate request (on a rate-limited
    // daemon the duplicate 429s where the original would have succeeded).
    // ゲートの「取得中」の条件: マウント時の取得中に回復経路からの再取得が来ても、それを置き換えて
    // 重複リクエストにしてはならない（レート制限のある daemon では、元のリクエストなら成功していたのに
    // 重複側が 429 になる）。
    let resolveFetch!: (brand: unknown) => void;
    const pending = new Promise((r) => (resolveFetch = r));
    sdkMocks.brand.mockImplementation(() => pending);
    let context: DaemonWorkspaceContextValue | undefined;

    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      context?.refreshBrand?.();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(sdkMocks.brand).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFetch({ name: 'Daemon Brand' });
      await pending;
    });
    expect(context?.brand).toEqual({ name: 'Daemon Brand' });
    expect(context?.brandSettled).toBe(true);
  });

  it('does not re-issue the fetch after a definitive 404 settled it', async () => {
    // The settled gate leg: re-asking after a 404 would turn the definitive
    // answer back into "loading" and re-fire the cache-clearing report.
    // ゲートの「確定済み」の条件: 404 の後に聞き直すと、確定した答えを「読み込み中」に戻し、
    // キャッシュを消す通知をもう一度発火させてしまう。
    sdkMocks.brand.mockRejectedValue(
      new DaemonHttpError(404, undefined, '404 not found'),
    );
    let context: DaemonWorkspaceContextValue | undefined;

    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(context?.brandSettled).toBe(true);

    await act(async () => {
      context?.refreshBrand?.();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(sdkMocks.brand).toHaveBeenCalledTimes(1);
    expect(context?.brand).toBeUndefined();
    expect(context?.brandSettled).toBe(true);
  });

  it('survives an SDK client that has no brand method at all', async () => {
    // `@qwen-code/sdk` is a peer dependency, so a host on an older SDK hands the
    // provider a client without `brand()`. Calling it throws a synchronous
    // TypeError, which must not escape the effect: branding is cosmetic and must
    // never white-screen the shell. A TypeError is indistinguishable from a
    // transport failure, so the fetch is treated as unknown rather than absent
    // — cached chrome is kept instead of cleared on a maybe-temporary state.
    // `@qwen-code/sdk` は peer 依存（peer dependency: ホスト側アプリが用意する依存）なので、古い SDK を
    // 使うホストは `brand()` を持たないクライアントをプロバイダーに渡してくる。呼び出すと同期的に
    // TypeError が投げられるが、それを effect の外に漏らしてはならない: ブランドは見た目だけの要素で、
    // シェルを真っ白（white-screen）にしてはならない。TypeError は通信失敗と区別できないので、
    // 「無い」ではなく「不明」として扱う — 一時的かもしれない状態でキャッシュ済みの外観を消さず、保持する。
    sdkMocks.brand.mockImplementation(() => {
      throw new TypeError('client.brand is not a function');
    });
    let context: DaemonWorkspaceContextValue | undefined;

    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(context?.brand).toBeUndefined();
    expect(context?.brandSettled).toBe(false);
    expect(context?.status).toBe('connected');
    expect(context?.error).toBeUndefined();
  });

  it('does not let a superseded client write its brand into the new connection', async () => {
    // `client` is memoized on baseUrl/token, so a host that re-points the shell
    // at another daemon creates a new client while the first `/brand` response
    // is still in flight. The disposed flag on the first effect's then-handler
    // is the only thing keeping daemon A's white-label off daemon B's shell.
    // `client` は baseUrl/token をキーにメモ化されているので、ホストがシェルを別の daemon に向け直すと、
    // 最初の `/brand` 応答がまだ届いていない間に新しいクライアントが作られる。daemon A の
    // ホワイトラベルが daemon B のシェルに載るのを防いでいるのは、最初の effect の then ハンドラーにある
    // 破棄済み（disposed）フラグだけである。
    // 【補足】手順: A の応答を保留 → B に切替 → B が先に解決 → 遅れて A が解決しても B のまま、を確認する。
    let resolveFirst!: (brand: unknown) => void;
    let resolveSecond!: (brand: unknown) => void;
    const first = new Promise((r) => (resolveFirst = r));
    const second = new Promise((r) => (resolveSecond = r));
    sdkMocks.brand
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(() => second);

    let context: DaemonWorkspaceContextValue | undefined;
    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:4170">
          <Harness />
        </DaemonWorkspaceProvider>,
      );
    });

    // Re-point the shell: a new client, a new brand fetch. The first effect's
    // cleanup has now marked its resolution as disposed.
    // シェルを向け直す: 新しいクライアント、新しいブランド取得。最初の effect のクリーンアップが、
    // その結果を破棄済みとしてマークした状態になる。
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:5173">
          <Harness />
        </DaemonWorkspaceProvider>,
      );
    });

    await act(async () => {
      resolveSecond({ name: 'Daemon B' });
      await second;
    });
    expect(context?.brand).toEqual({ name: 'Daemon B' });

    await act(async () => {
      resolveFirst({ name: 'Daemon A' });
      await first;
    });

    expect(context?.brand).toEqual({ name: 'Daemon B' });

    act(() => root.unmount());
    container.remove();
  });

  it('resets a superseded brand while the new client fetches', async () => {
    // A host that re-points AFTER daemon A resolved must not keep A's brand
    // object while B's fetch is in flight: the catch path never clears
    // `brand`, so without the reset on effect re-run, A's white-label would
    // survive indefinitely on a shell connected to daemon B.
    // daemon A の取得が完了した「後」に向け直すホストでも、B の取得中に A のブランドオブジェクトを
    // 保持し続けてはならない: catch 側の経路は `brand` を消さないので、effect 再実行時のリセットが無いと、
    // A のホワイトラベルが daemon B に接続したシェルに無期限に残ってしまう。
    let resolveFirst!: (brand: unknown) => void;
    let rejectSecond!: (error: unknown) => void;
    const first = new Promise((r) => (resolveFirst = r));
    const second = new Promise((_r, rej) => (rejectSecond = rej));
    sdkMocks.brand
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(() => second);

    let context: DaemonWorkspaceContextValue | undefined;
    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:4170">
          <Harness />
        </DaemonWorkspaceProvider>,
      );
    });

    await act(async () => {
      resolveFirst({ name: 'Daemon A' });
      await first;
    });
    expect(context?.brand).toEqual({ name: 'Daemon A' });
    expect(context?.brandSettled).toBe(true);

    // Re-point: the effect re-runs and resets before fetching B.
    // 向け直す: effect が再実行され、B を取得する前にリセットする。
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:5173">
          <Harness />
        </DaemonWorkspaceProvider>,
      );
    });
    expect(context?.brand).toBeUndefined();
    expect(context?.brandSettled).toBe(false);

    // B turns out to be an old daemon: the definitive 404 settles with no
    // brand, so cached chrome from A's era can be cleared.
    // B は古い daemon だと判明: 確定的な 404 により「ブランド無し」で確定するので、A の時代に
    // キャッシュした外観を消してよい。
    await act(async () => {
      rejectSecond(new DaemonHttpError(404, undefined, '404 not found'));
      await second.catch(() => undefined);
    });
    expect(context?.brand).toBeUndefined();
    expect(context?.brandSettled).toBe(true);

    act(() => root.unmount());
    container.remove();
  });

  it('does not let a superseded client settle the new connection on failure', async () => {
    // The catch-leg `disposed` guard: a late answer from the superseded client
    // — even a definitive 404 — must not settle the NEW connection's in-flight
    // fetch, or a dead daemon's ECONNREFUSED would clobber the tab title and
    // cache while a healthy daemon B is still answering.
    // catch 側の `disposed` ガード: 置き換えられた古いクライアントからの遅れた応答は — たとえ確定的な
    // 404 であっても — 新しい接続の取得中の状態を確定させてはならない。さもないと、正常な daemon B が
    // まだ応答中なのに、停止した daemon の ECONNREFUSED（接続拒否）がタブのタイトルとキャッシュを
    // 上書きしてしまう。
    let rejectFirst!: (error: unknown) => void;
    let resolveSecond!: (brand: unknown) => void;
    const first = new Promise((_r, rej) => (rejectFirst = rej));
    const second = new Promise((r) => (resolveSecond = r));
    sdkMocks.brand
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(() => second);

    let context: DaemonWorkspaceContextValue | undefined;
    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:4170">
          <Harness />
        </DaemonWorkspaceProvider>,
      );
    });

    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:5173">
          <Harness />
        </DaemonWorkspaceProvider>,
      );
    });

    await act(async () => {
      rejectFirst(new DaemonHttpError(404, undefined, '404 not found'));
      await first.catch(() => undefined);
    });
    expect(context?.brand).toBeUndefined();
    expect(context?.brandSettled).toBe(false);

    // A recovery-path refresh while the successor is still in flight must not
    // supersede it into a duplicate request — only the in-flight leg of the
    // gate blocks here, so this is the witness for the finally-leg guard:
    // without it, the superseded rejection would have cleared the flag and
    // this call would fire a third request.
    // 後継の取得が進行中に回復経路から再取得が来ても、それを置き換えて重複リクエストにしてはならない —
    // ここで止めているのはゲートの「取得中」の条件だけなので、これは finally 側のガードの証拠になる:
    // そのガードが無ければ、置き換えられた側の reject が取得中フラグを消してしまい、この呼び出しで
    // 3 回目のリクエストが発行されていたはず。
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
      context?.refreshBrand?.();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(sdkMocks.brand).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSecond({ name: 'Daemon B' });
      await second;
    });
    expect(context?.brand).toEqual({ name: 'Daemon B' });
    expect(context?.brandSettled).toBe(true);

    act(() => root.unmount());
    container.remove();
  });

  it('re-fetches the brand when only the token changes', async () => {
    // The client is memoized on [autoConnect, baseUrl, token, transport], so
    // a token rotation produces a NEW client: the brand effect must re-run
    // (resetting, then fetching against the new identity) — otherwise the
    // context keeps describing the previous token's connection.
    // クライアントは [autoConnect, baseUrl, token, transport] をキーにメモ化されているので、トークンを
    // 差し替える（ローテーション）と新しいクライアントができる: ブランドの effect は再実行（リセットして
    // から新しい認証情報で取得）されなければならない — さもないと、コンテキストが前のトークンの接続を
    // 表したままになる。
    sdkMocks.brand
      .mockResolvedValueOnce({ name: 'Token A Brand' })
      .mockResolvedValueOnce({ name: 'Token B Brand' });
    let context: DaemonWorkspaceContextValue | undefined;
    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider
          baseUrl="http://127.0.0.1:4170"
          token="token-a"
        >
          <Harness />
        </DaemonWorkspaceProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(context?.brand).toEqual({ name: 'Token A Brand' });

    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider
          baseUrl="http://127.0.0.1:4170"
          token="token-b"
        >
          <Harness />
        </DaemonWorkspaceProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(sdkMocks.brand).toHaveBeenCalledTimes(2);
    expect(context?.brand).toEqual({ name: 'Token B Brand' });
    expect(context?.brandSettled).toBe(true);

    act(() => root.unmount());
    container.remove();
  });

  it('re-asks the CURRENT client when refreshBrand fires after a re-point', async () => {
    // The retry must go to the client the shell is connected to NOW: the
    // shared brand spy queues by call order, so without per-instance
    // attribution a retry that asks the superseded client would satisfy
    // every assertion while painting daemon A's white-label on daemon B's
    // shell.
    // 再試行は「今」シェルが接続しているクライアントに送らなければならない: 共有のブランド用スパイは
    // 呼び出し順でキューを消化するので、インスタンスごとの識別が無いと、置き換えられた古いクライアントに
    // 聞いてしまう再試行でもすべてのアサーションを満たしてしまい、daemon B のシェルに daemon A の
    // ホワイトラベルを描くバグを見逃す。
    // 【補足】そのため MockDaemonClient のインスタンスごとの brand モック（clientA / clientB）で検証する。
    let context: DaemonWorkspaceContextValue | undefined;
    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:4170">
          <Harness />
        </DaemonWorkspaceProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    // Re-point; the retryable failure on B's mount fetch leaves the brand
    // unsettled, so the gate permits a re-ask.
    // 向け直す。B のマウント時の取得が再試行可能な失敗になり、ブランドは未確定のままなので、
    // ゲートは聞き直しを許可する。
    sdkMocks.brand.mockRejectedValue(
      new DaemonHttpError(503, undefined, 'runtime starting'),
    );
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:5173">
          <Harness />
        </DaemonWorkspaceProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(context?.brandSettled).toBe(false);

    sdkMocks.brand.mockResolvedValue({ name: 'Daemon B' });
    await act(async () => {
      context?.refreshBrand?.();
      await new Promise((r) => setTimeout(r, 0));
    });

    const [clientA, clientB] = sdkMocks.instances;
    expect(clientA?.brand).toHaveBeenCalledTimes(1);
    expect(clientB?.baseUrl).toBe('http://127.0.0.1:5173');
    expect(clientB?.brand).toHaveBeenCalledTimes(2);
    expect(context?.brand).toEqual({ name: 'Daemon B' });

    act(() => root.unmount());
    container.remove();
  });

  it("never publishes the previous client's brand on the re-point commit", async () => {
    // The reset lives in the render that observes the client change, so no
    // committed frame may carry daemon A's brand beside daemon B's baseUrl —
    // a consumer effect keyed on baseUrl must see the reset state.
    // リセットはクライアントの変化を観測した描画（render）の中で行われるので、コミットされたどのフレームも、
    // daemon B の baseUrl と並んで daemon A のブランドを持ってはならない — baseUrl をキーにした利用側の
    // effect は、リセット後の状態を見なければならない。
    sdkMocks.brand
      .mockResolvedValueOnce({ name: 'Daemon A' })
      .mockResolvedValueOnce({ name: 'Daemon B' });
    const frames: Array<{
      baseUrl: string | undefined;
      brand: unknown;
      settled: boolean | undefined;
    }> = [];
    function Harness() {
      const context = useOptionalDaemonWorkspace();
      // Log COMMITTED frames (an effect fires after commit), not render
      // passes — a render-phase setState discards the stale render before
      // commit, and only committed frames can reach a consumer.
      // 描画パスではなく、コミットされたフレームを記録する（effect はコミット後に発火する）—
      // 描画中の setState は古い描画をコミット前に破棄するので、利用側に届くのはコミットされたフレームだけ。
      useEffect(() => {
        frames.push({
          baseUrl: context?.baseUrl,
          brand: context?.brand,
          settled: context?.brandSettled,
        });
      });
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:4170">
          <Harness />
        </DaemonWorkspaceProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(frames.at(-1)?.brand).toEqual({ name: 'Daemon A' });

    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:5173">
          <Harness />
        </DaemonWorkspaceProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(
      frames.some(
        (frame) =>
          frame.baseUrl === 'http://127.0.0.1:5173' &&
          (frame.brand as { name?: string } | undefined)?.name === 'Daemon A',
      ),
    ).toBe(false);

    act(() => root.unmount());
    container.remove();
  });

  // 【補足】ここから下は capabilities（daemon の機能一覧・作業ディレクトリ・登録済みワークスペース等）の
  // 取得・再取得のテスト群。refreshCapabilities は、ワークスペースの追加後などにページを
  // リロードせず最新状態を反映させるために設定画面などから呼ばれる。
  it('refreshCapabilities re-fetches and updates capabilities state', async () => {
    let context: DaemonWorkspaceContextValue | undefined;

    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    // Initial mount fetched capabilities once; no workspaces registered yet.
    // 初回マウントで capabilities を 1 回取得済み。まだワークスペースは登録されていない。
    expect(sdkMocks.capabilities).toHaveBeenCalledTimes(1);
    expect(context?.capabilities?.workspaces).toBeUndefined();

    // A workspace was registered out of band (e.g. POST /workspaces); the
    // next capabilities fetch reflects it.
    // ワークスペースが別経路で登録された（例: POST /workspaces）。次の capabilities 取得にそれが反映される。
    sdkMocks.capabilities.mockResolvedValueOnce({
      workspaceCwd: '/mock-workspace',
      features: [],
      workspaces: [
        { id: 'a', cwd: '/mock-workspace', primary: true, trusted: true },
        { id: 'b', cwd: '/other', primary: false, trusted: true },
      ],
    });

    await act(async () => {
      await context?.refreshCapabilities?.();
    });

    // A fresh request was issued (the getCapabilities promise cache is
    // bypassed) and state updated so the new workspace shows without a
    // full page reload.
    // 新しいリクエストが発行され（getCapabilities の Promise キャッシュは迂回される）、状態も更新されたので、
    // ページ全体をリロードしなくても新しいワークスペースが表示される。
    expect(sdkMocks.capabilities).toHaveBeenCalledTimes(2);
    expect(context?.capabilities?.workspaces).toHaveLength(2);
    expect(context?.capabilities?.workspaces?.[1]?.cwd).toBe('/other');
  });

  // 【補足】競合状態のテスト。初回マウント時の取得を保留している間に refreshCapabilities が完了した場合、
  // 後から届いた初回の（古い）応答が新しい結果を上書きしないことを確認する。プロバイダーは
  // 取得ごとに世代番号を進め、最新の世代の結果だけを採用している。
  it('does not let the initial request overwrite a newer refresh', async () => {
    let resolveInitial!: (value: never) => void;
    sdkMocks.capabilities.mockImplementationOnce(
      () => new Promise((resolve) => (resolveInitial = resolve)),
    );
    let context: DaemonWorkspaceContextValue | undefined;
    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }
    await renderWithProvider(<Harness />);
    const accepted = {
      workspaceCwd: '/mock-workspace',
      features: [],
      workspaces: [
        { id: 'accepted', cwd: '/accepted', primary: false, trusted: true },
      ],
    };
    sdkMocks.capabilities.mockResolvedValueOnce(accepted);

    await act(async () => {
      await context!.refreshCapabilities!();
    });
    await act(async () => {
      resolveInitial({
        workspaceCwd: '/mock-workspace',
        features: [],
        workspaces: [],
      } as never);
      await Promise.resolve();
    });

    expect(context?.capabilities).toBe(accepted);
  });

  // 【補足】上と同様に、初回取得が後から「失敗」した場合も無視されることを確認する。
  // it.each で、新しい再取得が成功するケース（false）と失敗するケース（true）の 2 通りを試し、
  // 最終的な status / capabilities / error が常に「新しい再取得」の結果に従うことを検証する。
  it.each([false, true])(
    'ignores an initial rejection after a newer refresh (refresh fails: %s)',
    async (refreshFails) => {
      let rejectInitial!: (reason: Error) => void;
      sdkMocks.capabilities.mockImplementationOnce(
        () => new Promise((_resolve, reject) => (rejectInitial = reject)),
      );
      let context: DaemonWorkspaceContextValue | undefined;
      function Harness() {
        context = useDaemonWorkspace();
        return null;
      }
      await renderWithProvider(<Harness />);
      const accepted = { workspaceCwd: '/accepted', features: [] };
      const acceptedError = new Error('latest refresh failed');
      if (refreshFails) {
        sdkMocks.capabilities.mockRejectedValueOnce(acceptedError);
      } else {
        sdkMocks.capabilities.mockResolvedValueOnce(accepted);
      }

      await act(async () => {
        const result = context!.refreshCapabilities!();
        if (refreshFails) {
          await expect(result).rejects.toBe(acceptedError);
        } else {
          await expect(result).resolves.toBe(accepted);
        }
      });
      await act(async () => {
        rejectInitial(new Error('stale discovery failed'));
        await Promise.resolve();
      });

      expect(context?.status).toBe(refreshFails ? 'error' : 'connected');
      expect(context?.capabilities).toBe(refreshFails ? undefined : accepted);
      expect(context?.error).toBe(refreshFails ? acceptedError : undefined);
    },
  );

  // 【補足】getCapabilities() は取得中の Promise をキャッシュして共有する。初回取得が失敗した直後に
  // 利用側がすぐ getCapabilities() で読み直すと新しい取得が始まるが、それでも初回の失敗は
  // status='error' としてコンテキストに公開されることを確認する（読み直しにエラーが握りつぶされない）。
  it('publishes the initial error when a cached reader retries immediately', async () => {
    let rejectInitial!: (reason: Error) => void;
    sdkMocks.capabilities.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (rejectInitial = reject)),
    );
    let context: DaemonWorkspaceContextValue | undefined;
    function Harness() {
      context = useDaemonWorkspace();
      return null;
    }
    await renderWithProvider(<Harness />);
    const initialError = new Error('initial discovery failed');
    const recovered = { workspaceCwd: '/recovered', features: [] };
    sdkMocks.capabilities.mockResolvedValueOnce(recovered);
    const retriedRead = context!.getCapabilities!().catch(() =>
      context!.getCapabilities!(),
    );

    await act(async () => {
      rejectInitial(initialError);
      await expect(retriedRead).resolves.toBe(recovered);
    });

    expect(sdkMocks.capabilities).toHaveBeenCalledTimes(2);
    expect(context?.status).toBe('error');
    expect(context?.error).toBe(initialError);
    expect(context?.capabilities).toBeUndefined();
  });

  // 【補足】refreshCapabilities を立て続けに 2 回呼ぶと、後の呼び出し（後継）の結果が採用される。
  // 先の呼び出しの応答が後から届いても、先の呼び出しの Promise は採用された後継の結果で解決される
  // （呼び出し側がどちらを待っても同じ最新値を得られる）ことを確認する。次のテストは、その後継が
  // 失敗した場合に、先の呼び出しにも同じエラーが伝わることを確認する。
  it('makes superseded refreshes resolve to the accepted successor', async () => {
    let context: DaemonWorkspaceContextValue | undefined;
    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }
    await renderWithProvider(<Harness />);
    await act(async () => {
      await Promise.resolve();
    });

    let resolveFirst!: (value: never) => void;
    let resolveSecond!: (value: never) => void;
    sdkMocks.capabilities
      .mockImplementationOnce(
        () => new Promise((resolve) => (resolveFirst = resolve)),
      )
      .mockImplementationOnce(
        () => new Promise((resolve) => (resolveSecond = resolve)),
      );
    const first = context!.refreshCapabilities!();
    const second = context!.refreshCapabilities!();
    const accepted = {
      workspaceCwd: '/mock-workspace',
      features: [],
      workspaces: [
        { id: 'accepted', cwd: '/accepted', primary: false, trusted: true },
      ],
    };
    await act(async () => {
      resolveSecond(accepted as never);
      await second;
    });
    await act(async () => {
      resolveFirst({
        workspaceCwd: '/mock-workspace',
        features: [],
        workspaces: [],
      } as never);
      expect(await first).toBe(accepted);
    });

    expect(context?.capabilities).toBe(accepted);
  });

  it('propagates the accepted successor rejection to a superseded refresh', async () => {
    let context: DaemonWorkspaceContextValue | undefined;
    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }
    await renderWithProvider(<Harness />);
    await act(async () => {
      await Promise.resolve();
    });

    let resolveFirst!: (value: never) => void;
    let rejectSecond!: (reason: Error) => void;
    sdkMocks.capabilities
      .mockImplementationOnce(
        () => new Promise((resolve) => (resolveFirst = resolve)),
      )
      .mockImplementationOnce(
        () => new Promise((_resolve, reject) => (rejectSecond = reject)),
      );
    const first = context!.refreshCapabilities!();
    const second = context!.refreshCapabilities!();
    const acceptedError = new Error('accepted refresh failed');
    const firstOutcome = first.catch((error: unknown) => error);
    const secondOutcome = second.catch((error: unknown) => error);

    await act(async () => {
      rejectSecond(acceptedError);
      expect(await secondOutcome).toBe(acceptedError);
      resolveFirst({
        workspaceCwd: '/mock-workspace',
        features: [],
      } as never);
      expect(await firstOutcome).toBe(acceptedError);
    });
  });

  // Exercises the strict hook with no provider above it. Helper-local
  // container/root — the describe-scoped pair stays owned by
  // renderWithProvider, and no mounted tree leaks past the helper's return.
  // プロバイダーが上に無い状態で、厳格版のフック（useDaemonWorkspace）を動かす。container/root はこの
  // ヘルパー内のローカル変数 — describe スコープの組は renderWithProvider が所有したままで、
  // マウントしたツリーがヘルパーの戻り後に漏れ出すこともない。
  // 【補足】フックが投げた例外を try/catch で捕まえて返すので、テストはエラーメッセージを検証できる。
  function renderBareConsumer(): Error | undefined {
    let error: Error | undefined;

    function Harness() {
      try {
        useDaemonWorkspace();
      } catch (e) {
        error = e as Error;
      }
      return null;
    }

    const bareContainer = document.createElement('div');
    document.body.appendChild(bareContainer);
    const bareRoot = createRoot(bareContainer);
    act(() => {
      bareRoot.render(<Harness />);
    });
    act(() => {
      bareRoot.unmount();
    });
    bareContainer.remove();
    return error;
  }

  // 【補足】厳格版フック useDaemonWorkspace() はプロバイダー外で使うと例外を投げる（設定ミスを早期に発見するため）。
  // 一方、下の useOptionalDaemonWorkspace() は undefined を返すだけ（プロバイダーが無くても動く部品用）。
  it('throws when useDaemonWorkspace is used without provider', () => {
    expect(renderBareConsumer()?.message).toContain(
      'useDaemonWorkspace must be used within DaemonWorkspaceProvider',
    );
  });

  // 【補足】useDaemonWorkspace() がプロバイダー外で呼ばれたときのエラーメッセージ（診断）のテスト群。
  // ページ内に DaemonWorkspaceProvider モジュールのコピーが 2 つできる（Vite 開発時の不具合や
  // 二重バンドル）と、プロバイダーがあるのに「無い」と判定される分かりにくいバグになる。
  // プロバイダーは globalThis 上のレジストリ（キー REGISTRY_KEY、値は モジュールコピー ID →
  // 'rendered'（描画しただけ）| 'provided'（コンテキスト値を生成した））に記録しており、
  // エラーメッセージで原因（配置ミス・未描画・重複コピー・クライアント無し）を言い分ける。
  // swapRegistry() は、テスト間で状態が混ざらないようレジストリを一時的に差し替え、戻す関数を返す。
  describe('useDaemonWorkspace guard diagnostics', () => {
    const REGISTRY_KEY = '__qwenWebShellDaemonWorkspaceProviderCopies';
    type Registry = Map<string, 'rendered' | 'provided'>;

    function readRegistry(): Registry {
      const scope = globalThis as typeof globalThis & {
        [REGISTRY_KEY]?: Registry;
      };
      const registry = scope[REGISTRY_KEY];
      if (!registry) throw new Error('provider copy registry missing');
      return registry;
    }

    function swapRegistry(next: Registry): () => void {
      const scope = globalThis as typeof globalThis & {
        [REGISTRY_KEY]?: Registry;
      };
      const saved = scope[REGISTRY_KEY];
      scope[REGISTRY_KEY] = next;
      return () => {
        scope[REGISTRY_KEY] = saved;
      };
    }

    it('reports the consumer as outside the subtree once this module copy rendered a provider', async () => {
      await renderWithProvider(null);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });

      // A same-element re-render skips the contextValue memo (its deps are
      // unchanged), so only the render-phase record runs — the copy must not
      // downgrade from 'provided' because of it.
      // 同じ要素での再描画では contextValue のメモ（useMemo）がスキップされる（依存値が変わらないため）ので、
      // 描画フェーズの記録だけが走る — それによってコピーが 'provided' から格下げされてはならない。
      // 【補足】その上で、プロバイダー外の利用側には「生きているサブツリーの外にある」と伝えることを確認する。
      act(() => {
        root?.render(
          <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:4170">
            {null}
          </DaemonWorkspaceProvider>,
        );
      });

      expect(renderBareConsumer()?.message).toContain(
        'outside its live subtree',
      );
    });

    // 【補足】レジストリが空（どのコピーもプロバイダーを描画していない）なら、その旨を伝える。
    it('reports when no provider has rendered in this page', () => {
      const restore = swapRegistry(new Map());
      try {
        expect(renderBareConsumer()?.message).toContain(
          'no DaemonWorkspaceProvider has rendered in this page',
        );
      } finally {
        restore();
      }
    });

    // 【補足】別のモジュールコピーだけがプロバイダーを描画していた場合、「重複コピー」と判定し、
    // 両方のコピー ID（モジュール URL 入り）をメッセージに含めることを確認する。
    it('reports duplicate module copies with both copy ids', () => {
      const restore = swapRegistry(
        new Map([['https://example.test/stale-chunk.js#abc123', 'provided']]),
      );
      try {
        const error = renderBareConsumer();

        expect(error?.message).toContain(
          'https://example.test/stale-chunk.js#abc123',
        );
        expect(error?.message).toContain('duplicate copies');
        // The hook's own id carries its module URL, so the message points at
        // the offending chunk — a bare random id would fail this.
        // フック自身の ID にはモジュール URL が含まれるので、メッセージは問題のチャンクを指し示す —
        // 単なるランダム ID ではこのアサーションに失敗する。
        expect(error?.message).toMatch(/DaemonWorkspaceProvider\.tsx#/);
      } finally {
        restore();
      }
    });

    // 【補足】自分のコピーもプロバイダーを描画済みでも、別コピーが存在すれば重複を報告する。
    it('reports duplicate copies even when this copy also rendered a provider', async () => {
      await renderWithProvider(null);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      const registry = readRegistry();
      registry.set('https://example.test/second-copy.js#zz99', 'provided');
      try {
        const error = renderBareConsumer();

        expect(error?.message).toContain('duplicate copies');
        expect(error?.message).toContain(
          'https://example.test/second-copy.js#zz99',
        );
      } finally {
        registry.delete('https://example.test/second-copy.js#zz99');
      }
    });

    it('reports a provider that rendered without an active client', async () => {
      // Isolate from earlier tests: this module copy is already 'provided' in
      // the ambient registry, and 'provided' is terminal.
      // 以前のテストから切り離す: このモジュールコピーは共有レジストリ上ですでに 'provided' になっており、
      // 'provided' は終端状態（元に戻らない）だから。
      // 【補足】autoConnect={false} でクライアントが無いプロバイダーの配下では、「アクティブなクライアント無し」と
      // 伝えることを確認する。
      const restore = swapRegistry(new Map());
      let error: Error | undefined;

      function Harness() {
        try {
          useDaemonWorkspace();
        } catch (e) {
          error = e as Error;
        }
        return null;
      }

      try {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        await act(async () => {
          root?.render(
            <DaemonWorkspaceProvider
              baseUrl="http://127.0.0.1:4170"
              autoConnect={false}
            >
              <Harness />
            </DaemonWorkspaceProvider>,
          );
        });

        expect(error?.message).toContain('without an active client');
      } finally {
        restore();
      }
    });

    // 【補足】レジストリは上限 8 件（MAX_TRACKED_PROVIDER_COPIES）。上限を超えたときに追い出すのは
    // 最も古い「他の」コピーで、現在生きているコピーは追い出されないことを確認する。
    it('never evicts the live copy when foreign copies accumulate past the cap', async () => {
      const restore = swapRegistry(new Map());
      try {
        await renderWithProvider(null);
        await act(async () => {
          await new Promise((r) => setTimeout(r, 0));
        });
        const registry = readRegistry();
        const ownId = [...registry.keys()][0];
        if (!ownId) throw new Error('live copy was not registered');
        // 8 === MAX_TRACKED_PROVIDER_COPIES in the provider module.
        // 8 はプロバイダーモジュールの MAX_TRACKED_PROVIDER_COPIES と同じ値。
        for (let i = 0; i < 8; i++) {
          registry.set(`https://example.test/copy-${i}.js#x${i}`, 'provided');
        }

        // A re-render that skips the contextValue memo re-records the live
        // copy; the eviction must target the oldest *foreign* entry.
        // contextValue のメモをスキップする再描画でも、生きているコピーは再記録される。追い出しの対象は
        // 最も古い「他の（foreign）」エントリでなければならない。
        act(() => {
          root?.render(
            <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:4170">
              {null}
            </DaemonWorkspaceProvider>,
          );
        });

        expect(registry.size).toBe(8);
        expect(registry.has(ownId)).toBe(true);
      } finally {
        restore();
      }
    });

    // 【補足】一度コンテキストを提供したコピーが、autoConnect={false} への変更でクライアントを失った場合も、
    // 「アクティブなクライアントが無い」という原因をメッセージに含めることを確認する。
    it('still names the no-active-client cause when a copy that provided loses its client', async () => {
      const restore = swapRegistry(new Map());
      let error: Error | undefined;

      function Harness() {
        try {
          useDaemonWorkspace();
        } catch (e) {
          error = e as Error;
        }
        return null;
      }

      try {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        await act(async () => {
          root?.render(
            <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:4170">
              <Harness />
            </DaemonWorkspaceProvider>,
          );
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 0));
        });
        expect(error).toBeUndefined();

        // The copy stays 'provided' (terminal), so the message must admit the
        // lost-client cause rather than only naming placement.
        // コピーは 'provided'（終端状態）のままなので、メッセージは配置ミスだけを指摘するのではなく、
        // クライアントを失ったという原因も認めなければならない。
        await act(async () => {
          root?.render(
            <DaemonWorkspaceProvider
              baseUrl="http://127.0.0.1:4170"
              autoConnect={false}
            >
              <Harness />
            </DaemonWorkspaceProvider>,
          );
        });

        expect(error?.message).toContain('no active client');
      } finally {
        restore();
      }
    });

    // 【補足】capabilities の再取得などでコンテキスト値が作り直されても、同じコピーが重複登録されないこと。
    // 次のテストは、上限いっぱいのレジストリに新しいコピーが加わると最古（copy-0）が追い出され、
    // サイズが 8 を超えないこと（ホットリロードを繰り返しても無限に増えないこと）を確認する。
    it('registers this module copy once across context recomputes', async () => {
      const restore = swapRegistry(new Map());
      try {
        let context: DaemonWorkspaceContextValue | undefined;

        function Harness() {
          context = useOptionalDaemonWorkspace();
          return null;
        }

        await renderWithProvider(<Harness />);
        await act(async () => {
          await new Promise((r) => setTimeout(r, 0));
        });
        await act(async () => {
          await context?.refreshCapabilities?.();
        });

        expect(readRegistry().size).toBe(1);
      } finally {
        restore();
      }
    });

    it('bounds the registry so repeated module re-evaluation cannot grow it without limit', async () => {
      const seeded: Registry = new Map(
        Array.from({ length: 8 }, (_, i) => [
          `https://example.test/copy-${i}.js#x`,
          'provided' as const,
        ]),
      );
      const restore = swapRegistry(seeded);
      try {
        await renderWithProvider(null);
        await act(async () => {
          await new Promise((r) => setTimeout(r, 0));
        });

        const registry = readRegistry();
        expect(registry.size).toBe(8);
        expect(registry.has('https://example.test/copy-0.js#x')).toBe(false);
      } finally {
        restore();
      }
    });
  });

  // 【補足】ここから下は、コンテキストの actions（./actions.ts のワークスペース操作群）がプロバイダー経由で
  // 公開され、モックした SDK の正しいメソッドに委譲されることを確認するテスト群。
  it('exposes workspace actions', async () => {
    let actions: DaemonWorkspaceActions | undefined;

    function Harness() {
      const workspace = useOptionalDaemonWorkspace();
      actions = workspace?.actions;
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(actions).toBeDefined();
    expect(typeof actions?.loadMcpStatus).toBe('function');
    expect(typeof actions?.reloadMcp).toBe('function');
    expect(typeof actions?.loadSkillsStatus).toBe('function');
    expect(typeof actions?.setWorkspaceSkillEnabled).toBe('function');
    expect(typeof actions?.installWorkspaceSkill).toBe('function');
    expect(typeof actions?.deleteWorkspaceSkill).toBe('function');
    expect(typeof actions?.listAgents).toBe('function');
    expect(typeof actions?.globWorkspace).toBe('function');

    await actions?.setWorkspaceSkillEnabled('review', false);
    expect(sdkMocks.setWorkspaceSkillEnabled).toHaveBeenCalledWith(
      'review',
      false,
    );
  });

  it('useOptionalDaemonWorkspace returns undefined without provider', async () => {
    let context: DaemonWorkspaceContextValue | undefined = {
      client: {} as never,
    } as never;

    function Harness() {
      context = useOptionalDaemonWorkspace();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<Harness />);
    });

    expect(context).toBeUndefined();
  });

  // 【補足】MCP（外部ツールサーバー）のツール・リソース取得: 成功時は結果を返し、SDK の失敗
  // （例: 古い daemon にルートが無い）はそのまま例外として呼び出し側（MCP 設定画面）に伝わること。
  it('propagates MCP tools failures', async () => {
    sdkMocks.workspaceMcpTools.mockRejectedValueOnce(
      new Error('missing route'),
    );
    let actions: DaemonWorkspaceActions | undefined;

    function Harness() {
      const workspace = useOptionalDaemonWorkspace();
      actions = workspace?.actions;
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    if (!actions) throw new Error('actions not defined');

    const workspaceActions = actions;

    await act(async () => {
      await expect(workspaceActions.loadMcpTools('server-a')).rejects.toThrow(
        'missing route',
      );
    });
  });

  it('loads MCP resources for a server', async () => {
    sdkMocks.workspaceMcpResources.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/mock-workspace',
      serverName: 'docs',
      initialized: true,
      acpChannelLive: true,
      resources: [{ uri: 'file:///docs/intro.md', name: 'Intro' }],
    });
    let actions: DaemonWorkspaceActions | undefined;

    function Harness() {
      const workspace = useOptionalDaemonWorkspace();
      actions = workspace?.actions;
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    if (!actions) throw new Error('actions not defined');
    const workspaceActions = actions;

    await act(async () => {
      await expect(
        workspaceActions.loadMcpResources('docs'),
      ).resolves.toMatchObject({
        serverName: 'docs',
        resources: [{ uri: 'file:///docs/intro.md', name: 'Intro' }],
      });
    });
    expect(sdkMocks.workspaceMcpResources).toHaveBeenCalledWith('docs');
  });

  it('propagates MCP resources failures', async () => {
    sdkMocks.workspaceMcpResources.mockRejectedValueOnce(
      new Error('missing route'),
    );
    let actions: DaemonWorkspaceActions | undefined;

    function Harness() {
      const workspace = useOptionalDaemonWorkspace();
      actions = workspace?.actions;
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    if (!actions) throw new Error('actions not defined');
    const workspaceActions = actions;

    await act(async () => {
      await expect(
        workspaceActions.loadMcpResources('server-a'),
      ).rejects.toThrow('missing route');
    });
  });

  // 【補足】ワークスペース内のファイルを glob パターンで検索する（入力欄の @ ファイル補完などで使う）。
  // この操作は SDK ではなく fetch で REST を直接呼ぶため fetch をモックしている。応答の matches に
  // 混ざった文字列以外の値（42）は除外されることを確認する。
  it('loads workspace glob matches', async () => {
    const fetchMock = vi.fn(
      async (
        _input: RequestInfo | URL,
        _init?: RequestInit,
      ): Promise<Response> =>
        new Response(
          JSON.stringify({ matches: ['src/App.tsx', 42, 'src/index.ts'] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);
    let actions: DaemonWorkspaceActions | undefined;

    function Harness() {
      const workspace = useOptionalDaemonWorkspace();
      actions = workspace?.actions;
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    if (!actions) throw new Error('actions not defined');

    const workspaceActions = actions;

    let result: { matches: string[] } | undefined;
    await act(async () => {
      result = await workspaceActions.globWorkspace('src/*', {
        maxResults: 10,
        includeIgnored: true,
        cwd: 'packages/web-shell',
      });
    });

    expect(result).toEqual({ matches: ['src/App.tsx', 'src/index.ts'] });
  });

  // 【補足】セッション削除。単体削除も一括削除用の deleteSessionsData を要素 1 つの配列で呼ぶ。
  // 結果の errors にエラーがあれば（次のテスト）、そのメッセージで例外にする。
  it('actions.deleteSession calls client.deleteSessionsData with single-element array', async () => {
    sdkMocks.deleteSessionsData.mockResolvedValueOnce({
      removed: ['session-123'],
      notFound: [],
      errors: [],
    });
    let actions: DaemonWorkspaceActions | undefined;

    function Harness() {
      const workspace = useOptionalDaemonWorkspace();
      actions = workspace?.actions;
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    if (!actions) throw new Error('actions not defined');

    let result: boolean | undefined;
    await act(async () => {
      result = await actions!.deleteSession('session-123');
    });

    expect(result).toBe(true);
    expect(sdkMocks.deleteSessionsData).toHaveBeenCalledWith(['session-123']);
  });

  it('actions.deleteSession throws when result has errors', async () => {
    sdkMocks.deleteSessionsData.mockResolvedValueOnce({
      removed: [],
      notFound: [],
      errors: [{ sessionId: 'session-456', error: 'invalid client id' }],
    });
    let actions: DaemonWorkspaceActions | undefined;

    function Harness() {
      const workspace = useOptionalDaemonWorkspace();
      actions = workspace?.actions;
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    if (!actions) throw new Error('actions not defined');

    await act(async () => {
      await expect(actions!.deleteSession('session-456')).rejects.toThrow(
        'invalid client id',
      );
    });
  });

  it('actions.deleteSessions calls client.deleteSessionsData', async () => {
    const batchResult = {
      removed: ['s-1', 's-2'],
      notFound: ['s-3'],
      errors: [] as Array<{ sessionId: string; error: string }>,
    };
    sdkMocks.deleteSessionsData.mockResolvedValueOnce(batchResult);
    let actions: DaemonWorkspaceActions | undefined;

    function Harness() {
      const workspace = useOptionalDaemonWorkspace();
      actions = workspace?.actions;
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    if (!actions) throw new Error('actions not defined');

    let result: typeof batchResult | undefined;
    await act(async () => {
      result = await actions!.deleteSessions(['s-1', 's-2', 's-3']);
    });

    expect(result).toEqual(batchResult);
    expect(sdkMocks.deleteSessionsData).toHaveBeenCalledWith([
      's-1',
      's-2',
      's-3',
    ]);
  });

  // 【補足】セッションのエクスポート（HTML / JSONL 形式でダウンロード）。形式は { format } として SDK に渡る。
  // workspaceActions の型を `&`（交差型: 両方の型のメンバーを併せ持つ型）で広げているのは、
  // テスト内で exportSession の引数・戻り値の型を明示するため。
  it('actions.exportSession calls client.exportSession for a session', async () => {
    let actions: DaemonWorkspaceActions | undefined;

    function Harness() {
      const workspace = useOptionalDaemonWorkspace();
      actions = workspace?.actions;
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    if (!actions) throw new Error('actions not defined');

    const workspaceActions = actions as DaemonWorkspaceActions & {
      exportSession(
        sessionId: string,
        format?: 'html',
      ): Promise<{
        content: string;
        filename: string;
        mimeType: string;
        format: string;
      }>;
    };
    let result:
      | {
          content: string;
          filename: string;
          mimeType: string;
          format: string;
        }
      | undefined;
    await act(async () => {
      result = await workspaceActions.exportSession('session-123', 'html');
    });

    expect(result).toEqual({
      content: '<html>export</html>',
      filename: 'session.html',
      mimeType: 'text/html',
      format: 'html',
    });
    expect(sdkMocks.exportSession).toHaveBeenCalledWith('session-123', {
      format: 'html',
    });
  });

  it('useDaemonSessions exposes exportSession', async () => {
    let exportSession:
      | ReturnType<typeof useDaemonSessions>['exportSession']
      | undefined;

    function Harness() {
      exportSession = useDaemonSessions({
        autoLoad: false,
      }).exportSession;
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    if (!exportSession) throw new Error('exportSession not defined');
    const runExportSession = exportSession;

    await act(async () => {
      await runExportSession('session-456', 'jsonl');
    });

    expect(sdkMocks.exportSession).toHaveBeenCalledWith('session-456', {
      format: 'jsonl',
    });
  });

  // 【補足】セッション一覧フック（./hooks/useDaemonSessions）が、ページング用の引数（pageSize / cursor /
  // view / group / sourceType）を SDK に渡し、応答のメタデータ（次ページのカーソル nextCursor、
  // ライブセッションとの統合失敗 liveMergeFailed、件数打ち切り truncated）を公開すること、
  // reload() で再取得できることを確認する。
  it('useDaemonSessions exposes session list page metadata', async () => {
    const session = {
      sessionId: 'session-123',
      workspaceCwd: '/mock-workspace',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      displayName: 'Session 123',
      clientCount: 0,
      hasActivePrompt: false,
    };
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValueOnce({
      sessions: [session],
      nextCursor: 'next-page',
      liveMergeFailed: true,
      truncated: true,
    });
    let result: ReturnType<typeof useDaemonSessions> | undefined;

    function Harness() {
      result = useDaemonSessions({
        autoLoad: true,
        view: 'organized',
        group: 'all',
        cursor: 'cursor-1',
        pageSize: 10,
        sourceType: 'default',
      });
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(sdkMocks.listWorkspaceSessionsPage).toHaveBeenCalledWith(
      '/mock-workspace',
      {
        pageSize: 10,
        cursor: 'cursor-1',
        view: 'organized',
        group: 'all',
        sourceType: 'default',
      },
    );
    expect(result?.data).toEqual([session]);
    expect(result?.sessions).toEqual([session]);
    expect(result?.nextCursor).toBe('next-page');
    expect(result?.liveMergeFailed).toBe(true);
    expect(result?.truncated).toBe(true);

    sdkMocks.listWorkspaceSessionsPage.mockResolvedValueOnce({
      sessions: [session],
      nextCursor: 'after-reload',
    });
    let reloaded:
      | Awaited<ReturnType<ReturnType<typeof useDaemonSessions>['reload']>>
      | undefined;
    await act(async () => {
      reloaded = await result?.reload();
    });
    expect(reloaded).toEqual([session]);
  });

  // 【補足】daemon の状態レポート（警告や保留中の権限確認など）の取得で、詳細度（'full' など）が
  // そのまま SDK に渡ること。
  it('actions.loadDaemonStatus forwards the detail level to client.daemonStatus', async () => {
    const report = {
      v: 1,
      detail: 'full',
      status: 'warning',
      issues: [
        {
          code: 'pending_permissions',
          severity: 'warning',
          message: '2 pending permissions',
        },
      ],
    };
    sdkMocks.daemonStatus.mockResolvedValueOnce(report);
    let actions: DaemonWorkspaceActions | undefined;

    function Harness() {
      const workspace = useOptionalDaemonWorkspace();
      actions = workspace?.actions;
      return null;
    }

    await renderWithProvider(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    if (!actions) throw new Error('actions not defined');

    let result: unknown;
    await act(async () => {
      result = await actions!.loadDaemonStatus('full');
    });

    expect(result).toEqual(report);
    expect(sdkMocks.daemonStatus).toHaveBeenCalledWith('full');
  });

  // 【補足】daemon に依存しない汎用フック useOptionalWorkspaceRuntime（../../utils/workspace-context）にも、
  // 同じコンテキストのインスタンスが公開されること。daemon 以外の実行環境でも使う共通部品が、
  // このフック経由でワークスペースにアクセスするため。
  it('publishes the same workspace context instance to neutral useOptionalWorkspaceRuntime consumers', async () => {
    let daemonWorkspace: DaemonWorkspaceContextValue | undefined;
    let neutralWorkspace: DaemonWorkspaceContextValue | undefined;

    function Harness() {
      daemonWorkspace = useOptionalDaemonWorkspace();
      neutralWorkspace = useOptionalWorkspaceRuntime();
      return null;
    }

    await renderWithProvider(<Harness />);
    expect(daemonWorkspace).toBeDefined();
    expect(neutralWorkspace).toBe(daemonWorkspace);
  });
});
