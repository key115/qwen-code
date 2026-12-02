// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  DaemonWorkspaceProvider,
  useConnection,
  useTranscriptBlocks,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { WorkspaceSessionProvider } from './WorkspaceSessionProvider';

// 【補足】このファイルの役割: WorkspaceSessionProvider（client/components/WorkspaceSessionProvider.tsx。
// デーモンの capabilities を待ってからセッションを読み込み App を描画するゲート）の「読み込み」まわりの結合テスト。
// fetch をグローバルに差し替えて偽のデーモン HTTP API（/capabilities, /brand, /health, セッションの
// /load・/events（SSE）・/detach など）を再現し、次を検証する:
// - StrictMode（開発時に effect を 2 回実行する React の検査モード）でもセッションの load は 1 回だけ
// - 初回の capabilities 取得が失敗（HTTP エラー / ネットワークエラー）したらエラー画面と再試行ボタンを出し、
//   再試行で回復できる
// - 接続後に capabilities の再取得が失敗しても、既存セッションを捨てない（再 load・再接続・detach をしない）

// 【補足】App モックが「ライブ状態機能（workspace_session_live_state）をサポートしていると見えたか」を報告するスパイ。
// vi.mock のファクトリから参照するため vi.hoisted() で先に作る。
const { observeLiveStateSupport } = vi.hoisted(() => ({
  observeLiveStateSupport: vi.fn<(supported: boolean) => void>(),
}));

// 【補足】Web Shell 本体の App を軽量モックに置き換える。接続状態・セッション ID・トランスクリプトの
// ブロック数を <output> に表示し、ワークスペースの capabilities を再取得するボタンを置く。
// これで「プロバイダーが App に何を渡したか」を DOM から観測できる。
vi.mock('../App', () => ({
  App: () => {
    const connection = useConnection();
    const workspace = useWorkspace();
    observeLiveStateSupport(
      Boolean(
        connection.capabilities?.features.includes(
          'workspace_session_live_state',
        ),
      ),
    );
    const blocks = useTranscriptBlocks();
    return (
      <>
        <output>
          {connection.status}:{connection.sessionId}:{blocks.length}
        </output>
        <button
          onClick={() => void workspace.refreshCapabilities?.().catch(() => {})}
        >
          Refresh workspace
        </button>
      </>
    );
  },
}));

afterEach(() => vi.unstubAllGlobals());

// 【補足】StrictMode の有無 × 初回失敗の種類（なし / HTTP 502 / ネットワークエラー）の 6 通りで同じシナリオを実行する。
// シナリオの流れ:
// 1. 描画直後は capabilities 応答を保留（capabilityReady）し、/capabilities と /brand だけが呼ばれることを確認
// 2. 応答を解放。初回失敗ありなら、エラー表示と「Try again」ボタンを確認し、1 回目の再試行
//    （/health → /capabilities、2 回目の取得も 503 で失敗）でもまだ load されないこと、2 回目の再試行で成功させる
// 3. 接続完了後: 表示は 'connected:session-a:1'（保存済みプロンプト 1 件が再生された）、load と /events は 1 回ずつ、detach 無し
// 4. failRefresh=true で capabilities の再取得を失敗させても、同じ <output> 要素のまま接続を維持すること
it.each(
  [false, true].flatMap((strictMode) =>
    ['none', 'http', 'network'].map((initialFailure) => ({
      strictMode,
      initialFailure,
    })),
  ),
)(
  'loads once and survives a refresh failure (StrictMode=$strictMode, initialFailure=$initialFailure)',
  async ({ strictMode, initialFailure }) => {
    observeLiveStateSupport.mockClear();
    localStorage.clear();
    sessionStorage.clear();
    let releaseCapabilities!: () => void;
    const capabilityReady = new Promise<void>((resolve) => {
      releaseCapabilities = resolve;
    });
    const calls: string[] = [];
    const loadBodies: unknown[] = [];
    const detachIds: Array<string | null> = [];
    let capabilityAttempts = 0;
    let failRefresh = false;
    let healthReady = false;
    // 【補足】偽デーモンの fetch。URL のパスごとに応答を返し、呼ばれた順序を calls に記録する。
    // - /health: healthReady かつ failRefresh でなければ ok、それ以外は 503
    // - /capabilities: capabilityReady が解放されるまで待機。初回失敗・2 回目の 503・再取得失敗を試行回数で切り替える
    // - /load: リクエスト本文を記録し、20ms 遅延の後に「保存済みプロンプト 1 件」を含むセッション状態を返す
    // - /detach: ヘッダーのクライアント ID を記録（呼ばれてはならない）
    // - /events: replay_complete を 1 件送る SSE（Server-Sent Events）ストリーム。AbortSignal で閉じる
    // - その他（context, supported-commands, goal, providers, skills, git）は空の正常応答。未知のパスは例外
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        headers: { 'Content-Type': 'application/json' },
      });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
        if (url.pathname === '/health') {
          return healthReady && !failRefresh
            ? json({ status: 'ok' })
            : new Response('Service restarting', { status: 503 });
        }
        if (url.pathname === '/capabilities') {
          capabilityAttempts++;
          await capabilityReady;
          if (capabilityAttempts === 1 && initialFailure === 'network') {
            throw new TypeError('Failed to fetch');
          }
          if (initialFailure !== 'none' && capabilityAttempts === 2) {
            return new Response(
              JSON.stringify({ error: 'Retry discovery failed' }),
              { status: 503, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (
            failRefresh ||
            (capabilityAttempts === 1 && initialFailure === 'http')
          ) {
            return new Response('Daemon restarting', { status: 502 });
          }
          return json({
            v: 1,
            workspaceCwd: '/work/a',
            features: [
              'client_identity',
              'session_transcript_pagination',
              'workspace_session_live_state',
            ],
            workspaces: [
              { id: 'a', cwd: '/work/a', primary: true, trusted: true },
            ],
          });
        }
        // A daemon without the brand route (#11244): a 404 settles the
        // provider's brand fetch immediately instead of arming its retry
        // timer.
        // ブランド取得ルートを持たないデーモン（#11244）を想定: 404 を返すと、プロバイダーのブランド取得は
        // 再試行タイマーを仕掛けずに即座に完了する。
        if (url.pathname === '/brand') {
          return new Response('not found', { status: 404 });
        }
        if (url.pathname.endsWith('/load')) {
          loadBodies.push(JSON.parse(String(init?.body)));
          const n = loadBodies.length;
          await new Promise((resolve) => setTimeout(resolve, 20));
          return json({
            sessionId: 'session-a',
            workspaceCwd: '/work/a',
            clientId: `client-${n}`,
            attached: false,
            state: {},
            compactedReplay: [
              {
                id: 1,
                v: 1,
                type: 'session_update',
                data: {
                  update: {
                    sessionUpdate: 'user_message_chunk',
                    content: { type: 'text', text: 'Saved prompt' },
                  },
                },
              },
            ],
            liveJournal: [],
            lastEventId: 1,
            eventEpoch: 'epoch-a',
          });
        }
        if (url.pathname.endsWith('/detach')) {
          detachIds.push(new Headers(init?.headers).get('X-Qwen-Client-Id'));
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith('/events')) {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    'event: message\ndata: {"v":1,"type":"replay_complete","data":{}}\n\n',
                  ),
                );
                init?.signal?.addEventListener(
                  'abort',
                  () => controller.close(),
                  { once: true },
                );
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' } },
          );
        }
        if (url.pathname.endsWith('/context'))
          return json({
            v: 1,
            sessionId: 'session-a',
            workspaceCwd: '/work/a',
            state: {},
          });
        if (url.pathname.endsWith('/supported-commands'))
          return json({
            v: 1,
            sessionId: 'session-a',
            availableCommands: [],
            availableSkills: [],
          });
        if (url.pathname.endsWith('/goal'))
          return json({ snapshot: { v: 2, goal: null, activity: 'idle' } });
        if (url.pathname.includes('/providers'))
          return json({ v: 1, workspaceCwd: '/work/a', providers: [] });
        if (url.pathname.includes('/skills'))
          return json({ v: 1, workspaceCwd: '/work/a', skills: [] });
        if (url.pathname.endsWith('/git'))
          return json({ v: 1, isGitRepository: false });
        throw new Error(`Unexpected request: ${url.pathname}`);
      }),
    );
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        const tree = (
          <DaemonWorkspaceProvider baseUrl="http://daemon.test">
            <WorkspaceSessionProvider
              sessionId="session-a"
              webShellProps={{}}
            />
          </DaemonWorkspaceProvider>
        );
        root.render(strictMode ? <StrictMode>{tree}</StrictMode> : tree);
      });
      // The workspace provider fetches the brand beside capabilities
      // (#11244); StrictMode's remount issues that brand fetch twice.
      // ワークスペースプロバイダーは capabilities と並行してブランドも取得する（#11244）。StrictMode では
      // 再マウントによりブランド取得が 2 回発行される。
      // 【補足】capabilities は 1 回だけ（重複排除されている）である点が重要。
      expect(calls).toEqual(
        strictMode
          ? ['GET /capabilities', 'GET /brand', 'GET /brand']
          : ['GET /capabilities', 'GET /brand'],
      );
      expect(observeLiveStateSupport).not.toHaveBeenCalled();
      await act(async () => {
        releaseCapabilities();
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      // 【補足】初回失敗ケース: capabilities が無いままセッションを読み込んではならない（load 0 回）。
      // 再試行ではまず /health でデーモンの復帰を確かめてから capabilities を取り直す。
      if (initialFailure !== 'none') {
        expect(loadBodies).toHaveLength(0);
        expect(observeLiveStateSupport).not.toHaveBeenCalled();
        expect(container.textContent).toContain(
          initialFailure === 'http' ? 'HTTP 502' : 'Failed to fetch',
        );
        expect(container.textContent).toContain(
          'The workspace service could not be reached. Check the daemon and try again.',
        );
        const retry = Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent === 'Try again',
        );
        expect(retry).toBeDefined();
        healthReady = true;
        const beforeRetry = calls.length;
        await act(async () => {
          retry!.click();
          await new Promise((resolve) => setTimeout(resolve, 100));
        });
        expect(calls.slice(beforeRetry)).toEqual([
          'GET /health',
          'GET /capabilities',
        ]);
        expect(container.textContent).toContain(
          initialFailure === 'http' ? 'HTTP 502' : 'Failed to fetch',
        );
        expect(container.textContent).toContain(
          'The workspace service could not be reached. Check the daemon and try again.',
        );
        expect(loadBodies).toHaveLength(0);
        await act(async () => {
          retry!.click();
          await new Promise((resolve) => setTimeout(resolve, 100));
        });
      }
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      const transcript = container.querySelector('output');
      expect(transcript?.textContent).toBe('connected:session-a:1');
      expect(capabilityAttempts).toBe(initialFailure === 'none' ? 1 : 3);
      expect(observeLiveStateSupport).toHaveBeenCalledWith(true);
      expect(observeLiveStateSupport).not.toHaveBeenCalledWith(false);
      expect(loadBodies).toHaveLength(1);
      expect(calls.filter((call) => call.endsWith('/events'))).toHaveLength(1);
      expect(detachIds).toEqual([]);
      // 【補足】接続後の capabilities 再取得を失敗させる。一時的なデーモン再起動などで再取得が失敗しても、
      // 画面を作り直したりセッションを再読み込み・切断したりせず、既存の接続を保つことを確認する。
      failRefresh = true;
      await act(async () => {
        container.querySelector('button')!.click();
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      expect(capabilityAttempts).toBe(initialFailure === 'none' ? 2 : 4);
      expect(container.querySelector('output')).toBe(transcript);
      expect(transcript?.textContent).toBe('connected:session-a:1');
      expect(loadBodies).toHaveLength(1);
      expect(calls.filter((call) => call.endsWith('/events'))).toHaveLength(1);
      expect(detachIds).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  },
);
