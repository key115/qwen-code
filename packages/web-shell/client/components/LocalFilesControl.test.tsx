/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useEffect, useState } from 'react';
import { I18nProvider } from '../i18n';
import { cleanupReact, flushReact, mountReact } from '../test/reactHarness';
import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import type { LocalFilesStatus } from '../local-files/useLocalFilesBridge';
import {
  LocalFilesControl,
  createLocalFilesRewarm,
  resolveLocalFilesWorkspaceRoute,
  getLocalFilesDotClass,
  getLocalFilesTooltip,
  deriveLocalFilesTunnelCommand,
  deriveLocalFilesTunnelLocalPort,
  deriveLocalFilesDaemonCommand,
} from './LocalFilesControl';
import { WebShellPortalRootContext } from '../portalRoot';

// 【補足】このファイルの役割: デーモンモード（qwen serve に接続する Web Shell）の「ローカルファイル接続」
// コントロール LocalFilesControl.tsx と、そこからエクスポートされる純粋関数群のテスト。主な対象:
//   1. resolveLocalFilesWorkspaceRoute(): セッションのブリッジをどの経路で繋ぐか
//      （legacy=従来の /acp、qualified=ワークスペース指定ルート、none=提供しない、pending=判定保留）
//   2. createLocalFilesRewarm(): 登録再試行時に、セッションを持つランタイムを温める（起動する）関数の生成
//   3. LocalFilesControl の配線: 判定結果（withheldBlocker / workspaceSelector）がブリッジのフックに渡るか
//   4. 状態ドットの色・ツールチップ、SSH トンネル / デーモン起動コマンドの導出、トースト通知、コピー処理
// ブリッジ本体（useLocalFilesBridge）とデーモン SDK フックはモックし、テストごとに上書き値を差し込む。
// テスト名の (R1-3) 等は過去のレビュー指摘番号と思われる【推測】。

// 【補足】ブリッジフックのマウント / アンマウント（useEffect の実行と後始末）を数えるスパイ。
// ポップオーバーの開閉でブリッジが作り直されないことの検証に使う。
const bridgeLifecycle = vi.hoisted(() => ({
  mount: vi.fn(),
  cleanup: vi.fn(),
}));

// 【補足】コントロールが useLocalFilesBridge(options) に渡した引数を記録する箱。配線テストで中身を検証する。
const capturedHookOptions = vi.hoisted(() => ({
  current: undefined as unknown,
}));

// Per-case capabilities/connection for the single file-level mock factory:
// the factory runs at module load, so per-test vi.doMock would override the
// file-level mock and never restore it, leaking the LAST factory into every
// test appended after it.
//
// 日本語
// ファイル全体で 1 つだけのモック factory に、テストごとの capabilities / 接続情報を渡すための上書き値。
// factory はモジュール読み込み時に実行されるため、テストごとに vi.doMock を使うとファイル全体のモックを
// 上書きしたまま元に戻らず、最後に設定した factory がその後に追加された全テストへ漏れてしまう。
const capsOverride = vi.hoisted(() => ({
  current: undefined as unknown,
}));
// Sentinel for "render with the mock's default capabilities": a bare null
// override means "capabilities undefined" (pending snapshot), and `??`
// inside the factory would collapse null into the default.
// 「モックの既定 capabilities で描画する」ことを表す目印（sentinel）。素の null の上書きは
// 「capabilities が undefined（スナップショット未着）」を意味するが、factory 内で `??` を使うと
// null が既定値に潰れてしまうため、専用のオブジェクトで区別している。
const DEFAULT_CAPS = vi.hoisted(() => ({ sentinel: 'default-caps' }));
const connectionOverride = vi.hoisted(() => ({
  current: undefined as
    | { sessionId?: string; workspaceCwd?: string; displayName?: string }
    | undefined,
}));

// Per-case bridge status / connect spy for the wiring tests appended below.
// 後半の配線テスト用に、テストごとに差し替えるブリッジの状態（status）と connect のスパイ。
const bridgeStatusOverride = vi.hoisted(() => ({
  current: undefined as unknown,
}));
// The real hook's connect() always returns a promise; the control chains
// .then() on it for the repick-failed toast.
// 本物のフックの connect() は常に Promise を返し、コントロールは再選択失敗トーストのために
// その結果へ .then() をつなぐ。
// 【補足】戻り値: { kind: 'repick-failed' }=再選択失敗、{ kind: 'change-deferred' }=変更を保留、undefined=成功。
const bridgeConnectSpy = vi.hoisted(() =>
  vi.fn(
    async (): Promise<
      { kind: 'repick-failed' } | { kind: 'change-deferred' } | undefined
    > => undefined,
  ),
);
const toastSpy = vi.hoisted(() => vi.fn());
const newSessionSpy = vi.hoisted(() => vi.fn(async () => {}));

// 【補足】デーモン SDK の React フック群のモック。fallback は「逆方向チャネル（client_mcp_over_ws）あり・
// プライマリは未信頼（trusted: false）」の既定 capabilities。useConnection / useWorkspace は
// connectionOverride / capsOverride があればそれで上書きする（capsOverride が null なら capabilities=undefined）。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => {
  const fallback = {
    qwenCodeVersion: '1.2.3',
    workspaceCwd: '/primary',
    features: ['dynamic_workspace_registration', 'client_mcp_over_ws'],
    workspaces: [
      {
        id: 'ws-1',
        cwd: '/primary',
        kind: 'directory',
        primary: true,
        trusted: false,
      },
    ],
  };
  return {
    useConnection: () => ({
      sessionId: 'session-1',
      workspaceCwd: '/primary',
      ...connectionOverride.current,
    }),
    useWorkspace: () => ({
      baseUrl: 'https://daemon.example/',
      token: undefined,
      capabilities:
        capsOverride.current === undefined ||
        capsOverride.current === DEFAULT_CAPS
          ? fallback
          : capsOverride.current || undefined,
      client: {},
    }),
    useWorkspaceActions: () => ({ preheatAcp: vi.fn() }),
    useActions: () => ({ newSession: newSessionSpy }),
  };
});

// 【補足】ブリッジフックのモック: マウント / 後始末を bridgeLifecycle に記録し、受け取った options を保存し、
// 状態は bridgeStatusOverride（無ければ idle）を返す。実際の MCP 接続や File System Access API は使わない。
vi.mock('../local-files/useLocalFilesBridge', () => ({
  useLocalFilesBridge: (options: unknown) => {
    useEffect(() => {
      bridgeLifecycle.mount();
      return bridgeLifecycle.cleanup;
    }, []);
    capturedHookOptions.current = options;
    return {
      status: bridgeStatusOverride.current ?? { phase: 'idle', blocker: null },
      connect: bridgeConnectSpy,
      disconnect: vi.fn(),
    };
  },
}));

vi.mock('./ToastHost', () => ({
  requestToast: toastSpy,
}));

// 【補足】リゾルバーのテスト用ワークスペース。primary=デーモン起動時のプライマリ、
// locked=後から登録された信頼済みのセカンダリ（スナップショットには載っていないことがある）。
// capabilities は locked を含まない「素のスナップショット」。
const primary = {
  id: 'ws-1',
  cwd: '/primary',
  kind: 'directory',
  primary: true,
  trusted: true,
} as unknown as DaemonWorkspaceCapability;

const locked = {
  id: 'locked-ws',
  cwd: '/locked',
  kind: 'directory',
  primary: false,
  trusted: true,
} as unknown as DaemonWorkspaceCapability;

const capabilities = {
  qwenCodeVersion: '1.2.3',
  workspaceCwd: '/primary',
  features: ['dynamic_workspace_registration'],
  workspaces: [primary],
} as unknown as DaemonCapabilities;

// 【補足】ブリッジの接続経路を決める純粋関数のテスト。誤ってプライマリの /acp に繋ぐと、別ワークスペースの
// セッションに手元のファイル操作ツールが紐付く（＝信頼境界を越える）ため、「判断できないなら保留 / 提供しない」
// 側に倒すこと（fail closed）を重点的に確認している。
describe('resolveLocalFilesWorkspaceRoute', () => {
  // 【補足】セカンダリ（locked）は統合済み一覧 workspaces に載って初めて qualified（ID 指定ルート）に解決する。
  it('resolves a locked workspace only from the merged list', () => {
    const base = {
      capabilities,
      workspaceCwd: '/locked',
      sessionId: 'session-1',
    };
    // The bare snapshot lacks the locked entry: judgement waits (pending)
    // until the merged list (or a refreshed snapshot) arrives.
    // 素のスナップショットには locked のエントリが無い: 統合済み一覧（または更新されたスナップショット）が
    // 届くまで判定は保留（pending）になる。
    expect(resolveLocalFilesWorkspaceRoute(base)).toEqual({ kind: 'pending' });
    expect(
      resolveLocalFilesWorkspaceRoute({
        ...base,
        workspaces: [primary, locked],
      }),
    ).toEqual({
      kind: 'qualified',
      selector: { kind: 'id', value: 'locked-ws' },
    });
  });

  // 【補足】信頼済みプライマリのセッションは従来ルート（legacy = /acp）のまま。
  it('keeps the legacy route for the primary workspace', () => {
    expect(
      resolveLocalFilesWorkspaceRoute({
        capabilities,
        workspaces: [primary, locked],
        workspaceCwd: '/primary',
        sessionId: 'session-1',
      }),
    ).toEqual({ kind: 'legacy' });
  });

  // 【補足】提供しない（none）ケースの一覧: 未信頼、trusted フィールド自体が無い（不明は未信頼扱い）、
  // live 種別（ディレクトリではないワークスペース）、同じ cwd が重複して曖昧、cwd 不明のセッション。
  it('withholds the bridge for untrusted, live and ambiguous workspaces', () => {
    const untrusted = {
      ...locked,
      id: 'untrusted-ws',
      cwd: '/untrusted',
      trusted: false,
    } as unknown as DaemonWorkspaceCapability;
    const live = {
      ...locked,
      id: 'live-ws',
      cwd: '/live',
      kind: 'live',
    } as unknown as DaemonWorkspaceCapability;
    const noTrustField = {
      ...locked,
      id: 'notrust-ws',
      cwd: '/notrust',
      trusted: undefined,
    } as unknown as DaemonWorkspaceCapability;
    const base = { capabilities, sessionId: 'session-1' };
    expect(
      resolveLocalFilesWorkspaceRoute({
        ...base,
        workspaces: [primary, untrusted],
        workspaceCwd: '/untrusted',
      }),
    ).toEqual({ kind: 'none' });
    expect(
      resolveLocalFilesWorkspaceRoute({
        ...base,
        workspaces: [primary, noTrustField],
        workspaceCwd: '/notrust',
      }),
    ).toEqual({ kind: 'none' });
    expect(
      resolveLocalFilesWorkspaceRoute({
        ...base,
        workspaces: [primary, live],
        workspaceCwd: '/live',
      }),
    ).toEqual({ kind: 'none' });
    expect(
      resolveLocalFilesWorkspaceRoute({
        ...base,
        workspaces: [primary, locked, { ...locked }],
        workspaceCwd: '/locked',
      }),
    ).toEqual({ kind: 'none' });
    // A session with no workspace cwd against a known registry cannot be
    // mapped to any eligible workspace either.
    // ワークスペースの cwd を持たないセッションも、既知のレジストリ上のどの対象ワークスペースにも
    // 対応付けられない。
    expect(
      resolveLocalFilesWorkspaceRoute({
        ...base,
        workspaces: [primary],
        workspaceCwd: undefined,
      }),
    ).toEqual({ kind: 'none' });
  });

  it('withholds the bridge for an untrusted or live primary workspace', () => {
    // The shared resolver exempts the primary workspace from its trust/live
    // test, but the bare /acp mount performs no trust check at registration.
    // 共通リゾルバーはプライマリワークスペースを信頼 / live の判定対象から外しているが、素の /acp マウントは
    // 登録時に信頼チェックを一切しない。
    // 【補足】そのため、このリゾルバーではプライマリでも未信頼・live・信頼不明なら none にする必要がある。
    const untrustedPrimary = {
      ...primary,
      trusted: false,
    } as unknown as DaemonWorkspaceCapability;
    const livePrimary = {
      ...primary,
      kind: 'live',
    } as unknown as DaemonWorkspaceCapability;
    const noTrustFieldPrimary = {
      ...primary,
      trusted: undefined,
    } as unknown as DaemonWorkspaceCapability;
    for (const entry of [untrustedPrimary, livePrimary, noTrustFieldPrimary]) {
      expect(
        resolveLocalFilesWorkspaceRoute({
          capabilities,
          workspaces: [entry],
          workspaceCwd: '/primary',
          sessionId: 'session-1',
        }),
      ).toEqual({ kind: 'none' });
      // No session yet: the shared resolver matched the primary by the cwd
      // it derived itself, so keying the trust lookup on the undefined
      // workspaceCwd would miss and fail open.
      // セッションがまだ無い場合: 共通リゾルバーは自分で導いた cwd でプライマリに一致させたので、
      // 信頼情報の検索を undefined の workspaceCwd で行うと見つからず、安全側でなく許可側に倒れて
      // しまう（fail open）。
      expect(
        resolveLocalFilesWorkspaceRoute({
          capabilities,
          workspaces: [entry],
          workspaceCwd: undefined,
          sessionId: undefined,
        }),
      ).toEqual({ kind: 'none' });
    }
  });

  // 【補足】capabilities 未着、またはセッションの cwd がまだ一覧に載っていない間は pending（判定保留）。
  it('stays undecided while the capabilities snapshot is pending', () => {
    expect(
      resolveLocalFilesWorkspaceRoute({
        capabilities: undefined,
        workspaceCwd: '/primary',
        sessionId: 'session-1',
      }),
    ).toEqual({ kind: 'pending' });
    expect(
      resolveLocalFilesWorkspaceRoute({
        capabilities,
        workspaces: [primary],
        workspaceCwd: '/not-in-snapshot-yet',
        sessionId: 'session-1',
      }),
    ).toEqual({ kind: 'pending' });
  });

  // 【補足】ワークスペース登録機能を持たない旧来の単一ワークスペースデーモンでは legacy にする（後方互換）。
  it('resolves legacy for a single-workspace daemon without a registry', () => {
    expect(
      resolveLocalFilesWorkspaceRoute({
        capabilities: {
          ...capabilities,
          features: [],
          workspaces: undefined,
        } as unknown as DaemonCapabilities,
        workspaces: [],
        workspaceCwd: '/primary',
        sessionId: 'session-1',
      }),
    ).toEqual({ kind: 'legacy' });
  });

  it('withholds while a registration-advertising daemon bootstraps', () => {
    // Bootstrap envelope: the features are advertised but the workspaces
    // array has not been published yet, so the trust verdict has not landed
    // and answering eligible would dial the bare mount without its check.
    // 起動途中の応答: 機能（features）は広告されているが workspaces 配列がまだ公開されていないため、
    // 信頼の判定結果が届いていない。ここで「対象」と答えると、チェック無しで素のマウントに接続してしまう。
    // 【補足】直前のテスト（features なし → legacy）との違いは、登録機能を広告しているかどうか。
    expect(
      resolveLocalFilesWorkspaceRoute({
        capabilities: {
          ...capabilities,
          features: ['dynamic_workspace_registration', 'client_mcp_over_ws'],
          workspaces: undefined,
        } as unknown as DaemonCapabilities,
        workspaces: [],
        workspaceCwd: '/primary',
        sessionId: 'session-1',
      }),
    ).toEqual({ kind: 'pending' });
  });
});

// 【補足】createLocalFilesRewarm() は「呼ぶとランタイムを温める関数」を返す。ブリッジ登録の再試行前に、
// セッションを所有するワークスペースのランタイム（子プロセス）を起動しておくために使われる。
describe('createLocalFilesRewarm', () => {
  // 【補足】selector（ワークスペース ID）があれば、そのワークスペースの ensureRuntime() を呼び、
  // プライマリ用の preheat は呼ばない。
  it('warms the qualified runtime for a secondary selector', async () => {
    const ensureRuntime = vi.fn().mockResolvedValue({});
    const workspaceById = vi.fn(() => ({ ensureRuntime }));
    const client = { workspaceById } as unknown as DaemonClient;
    const preheat = vi.fn();

    await createLocalFilesRewarm({
      client,
      selector: { kind: 'id', value: 'ws-2' },
      preheat,
    })();

    expect(workspaceById).toHaveBeenCalledWith('ws-2');
    expect(ensureRuntime).toHaveBeenCalled();
    expect(preheat).not.toHaveBeenCalled();
  });

  // 【補足】ensureRuntime のルートが 404（旧デーモンで未実装）の場合と、selector 自体が無い場合は、
  // 従来の preheat にフォールバックする。
  it('falls back to the legacy preheat without a selector or on route failure', async () => {
    const ensureRuntime = vi
      .fn()
      .mockRejectedValue(new DaemonHttpError(404, {}, 'no such route'));
    const client = {
      workspaceById: vi.fn(() => ({ ensureRuntime })),
    } as unknown as DaemonClient;
    const preheat = vi.fn();

    await createLocalFilesRewarm({
      client,
      selector: { kind: 'id', value: 'ws-2' },
      preheat,
    })();
    expect(preheat).toHaveBeenCalledTimes(1);

    await createLocalFilesRewarm({ client, selector: undefined, preheat })();
    expect(preheat).toHaveBeenCalledTimes(2);
  });

  it('propagates non-404 ensureRuntime failures instead of preheating primary', async () => {
    // Silently warming the primary runtime for a secondary session is the
    // exact failure the qualified rewarm exists to prevent.
    // セカンダリのセッションのためにプライマリのランタイムを黙って温めることこそ、ワークスペース指定の
    // リウォームが防ぐために存在する失敗そのものである。
    // 【補足】よって 404 以外（ここでは 500）のエラーは preheat に逃げず、そのまま呼び出し元へ伝播させる。
    const ensureRuntime = vi
      .fn()
      .mockRejectedValue(new DaemonHttpError(500, {}, 'runtime spawn failed'));
    const client = {
      workspaceById: vi.fn(() => ({ ensureRuntime })),
    } as unknown as DaemonClient;
    const preheat = vi.fn();

    await expect(
      createLocalFilesRewarm({
        client,
        selector: { kind: 'id', value: 'ws-2' },
        preheat,
      })(),
    ).rejects.toThrow(/runtime spawn failed/);
    expect(preheat).not.toHaveBeenCalled();
  });
});

// 【補足】リゾルバーの判定結果が、実際に LocalFilesControl からブリッジフックの options に渡っているかの配線テスト。
describe('LocalFilesControl wiring', () => {
  // `caps === undefined` keeps the file-level mock's default capabilities;
  // `caps === null` renders a pending snapshot (capabilities undefined).
  // `caps === undefined` ならファイル全体のモックの既定 capabilities を使い、
  // `caps === null` なら未着のスナップショット（capabilities が undefined）として描画する。
  // 【補足】renderCaptured は 1 回描画してフックに渡った options を取り出し、すぐアンマウントして返すヘルパー。
  const renderCaptured = async (
    caps: unknown,
    connection?: { sessionId?: string; workspaceCwd?: string },
  ) => {
    capsOverride.current = caps === undefined ? DEFAULT_CAPS : caps;
    connectionOverride.current = connection;
    capturedHookOptions.current = undefined;
    const { act } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('../i18n');
    const { LocalFilesControl } = await import('./LocalFilesControl');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <LocalFilesControl triggerClassName="t" />
        </I18nProvider>,
      );
    });
    const options = capturedHookOptions.current as
      | {
          withheldBlocker?: string;
          workspaceSelector?: { kind: string; value: string };
        }
      | undefined;
    act(() => root.unmount());
    container.remove();
    // Without this a render that never reached the hook would read as
    // "no blocker" and the positive control would pass vacuously.
    // これが無いと、フックまで到達しなかった描画が「ブロッカー無し」と読めてしまい、
    // 陽性対照（positive control）のテストが中身なしに合格してしまう。
    if (options === undefined) throw new Error('hook never ran');
    return options;
  };

  afterEach(() => {
    capsOverride.current = undefined;
    connectionOverride.current = undefined;
    capturedHookOptions.current = undefined;
  });

  it('passes the withheld blocker into the bridge hook for an untrusted primary', async () => {
    // The resolver's decision is pinned above; this pins its APPLICATION -
    // without the wiring line the hook never sees the blocker and the trust
    // fix never reaches the bridge. Default mock caps: untrusted primary.
    // リゾルバーの判定自体は上のテストで固定済み。ここではその「適用」を固定する — 配線の 1 行が無いと
    // フックはブロッカーを受け取らず、信頼に関する修正がブリッジまで届かない。モックの既定 capabilities は
    // 未信頼のプライマリ。
    expect((await renderCaptured(undefined)).withheldBlocker).toBe(
      'workspace-ineligible',
    );
    // The same verdict with no session at all: the resolver matched the
    // primary by its own derived cwd, so the trust lookup must not key on
    // the undefined workspaceCwd either.
    // セッションが全く無い場合も同じ判定になること: リゾルバーは自分で導いた cwd でプライマリに一致させたので、
    // 信頼情報の検索も undefined の workspaceCwd をキーにしてはならない。
    expect(
      (
        await renderCaptured(undefined, {
          sessionId: undefined,
          workspaceCwd: undefined,
        })
      ).withheldBlocker,
    ).toBe('workspace-ineligible');
  });

  it('withholds when the daemon lacks the feature or the snapshot is pending', async () => {
    // Daemon without the reverse channel: no point offering Connect.
    // 逆方向チャネル（client_mcp_over_ws）を持たないデーモン: 「接続」を提供しても意味がない。
    expect((await renderCaptured({ ...capabilities })).withheldBlocker).toBe(
      'unsupported-daemon',
    );

    // Capabilities without a features array at all (version skew): the
    // preflight must withhold instead of throwing during render. Both cases
    // derive from one fixture, so they differ by exactly the `features` key.
    // features 配列そのものが無い capabilities（バージョン差異）: 事前チェックは描画中に例外を投げず、
    // 提供を控えなければならない。2 ケースは同じフィクスチャから作るので、違いは `features` キーだけ。
    const noFeatures: Partial<DaemonCapabilities> = { ...capabilities };
    delete noFeatures.features;
    expect((await renderCaptured(noFeatures)).withheldBlocker).toBe(
      'unsupported-daemon',
    );

    // Snapshot pending: starting now would fail open onto the primary mount.
    // スナップショット未着: 今接続を始めると、許可側に倒れてプライマリのマウントに繋がってしまう。
    expect((await renderCaptured(null)).withheldBlocker).toBe(
      'workspace-resolving',
    );
  });

  it('withholds nothing for eligible routes (positive control)', async () => {
    const capable = {
      ...capabilities,
      features: ['dynamic_workspace_registration', 'client_mcp_over_ws'],
    };
    // A mutation that maps an eligible route onto a blocker would silently
    // turn the feature off for everyone: legacy is the most common shape.
    // 対象となるルートをブロッカーに変えてしまう改変は、全員に対して機能を黙って無効にする:
    // legacy が最もよくある形なのでまずそれを確認する。
    const legacy = await renderCaptured(capable);
    expect(legacy.withheldBlocker).toBeUndefined();
    // The other half of the wiring: the qualified route must forward the
    // resolver's selector, or the bridge dials the wrong mount.
    // 配線のもう半分: qualified ルートではリゾルバーの selector を転送しなければならない。
    // さもないとブリッジは誤ったマウントに接続する。
    expect(legacy.workspaceSelector).toBeUndefined();
    const qualified = await renderCaptured(
      { ...capable, workspaces: [primary, locked] },
      { workspaceCwd: '/locked' },
    );
    expect(qualified.withheldBlocker).toBeUndefined();
    expect(qualified.workspaceSelector).toEqual({
      kind: 'id',
      value: 'locked-ws',
    });
  });
});

// 【補足】トリガーボタンはヘッダーの「その他（More）」メニュー内の slot（portalContainer）にポータル描画される。
// slot が開閉（null ⇔ 要素）しても、ボタンだけが出入りし、ブリッジ（接続状態を持つフック）は
// アンマウントされず 1 回だけマウントされ続けることを検証する。ブリッジが作り直されると接続が切れてしまうため。
// cleanup が呼ばれるのは finally で全体を片付けたときの 1 回だけ。
it('keeps the local-files bridge mounted while the More slot opens and closes', async () => {
  bridgeLifecycle.mount.mockClear();
  bridgeLifecycle.cleanup.mockClear();
  let setSlot: (slot: HTMLElement | null) => void = () => {};
  function Harness() {
    const [slot, updateSlot] = useState<HTMLElement | null>(null);
    setSlot = updateSlot;
    return (
      <I18nProvider language="en">
        <LocalFilesControl triggerClassName="" portalContainer={slot} />
      </I18nProvider>
    );
  }
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  try {
    mountReact(<Harness />);
    await flushReact();
    expect(bridgeLifecycle.mount).toHaveBeenCalledTimes(1);
    expect(slot.querySelector('button')).toBeNull();
    act(() => setSlot(slot));
    await flushReact();
    expect(slot.querySelector('button')?.getAttribute('aria-label')).toBe(
      'Local files',
    );
    act(() => setSlot(null));
    await flushReact();
    expect(slot.querySelector('button')).toBeNull();
    expect(bridgeLifecycle.cleanup).not.toHaveBeenCalled();
    act(() => setSlot(slot));
    await flushReact();
    expect(bridgeLifecycle.mount).toHaveBeenCalledTimes(1);
  } finally {
    cleanupReact();
    slot.remove();
  }
  expect(bridgeLifecycle.cleanup).toHaveBeenCalledTimes(1);
});

// 【補足】トリガー上の状態ドットの色（Tailwind クラス）の対応表。null はドットを出さないことを意味する。
// primary 色=接続中、灰=処理中・別タブ、警告色=再接続中・要操作、赤=失敗。
describe('getLocalFilesDotClass', () => {
  it.each<[LocalFilesStatus['phase'], string | null]>([
    ['connected', 'bg-primary'],
    ['held-elsewhere', 'bg-muted-foreground'],
    ['connecting', 'bg-muted-foreground'],
    ['registering', 'bg-muted-foreground'],
    ['reconnecting', 'bg-[var(--warning-color)]'],
    ['needs-gesture', 'bg-[var(--warning-color)]'],
    ['failed', 'bg-destructive'],
    ['idle', null],
    ['needs-session', null],
    ['unavailable', null],
  ])('maps %s to %s', (phase, expected) => {
    expect(getLocalFilesDotClass({ phase, blocker: null })).toBe(expected);
  });

  it('uses the theme-aware warning token for the warning states (R2-1)', () => {
    // A fixed palette color (bg-amber-500) is low-contrast in the light theme;
    // the warning states must resolve to the theme-aware token. Reverting to a
    // raw palette color makes this go red.
    // 固定のパレット色（bg-amber-500）はライトテーマでコントラストが低い。警告状態はテーマに応じて
    // 変わるトークン（CSS 変数 --warning-color）で解決されなければならない。生のパレット色に戻すとこのテストが失敗する。
    for (const phase of ['reconnecting', 'needs-gesture'] as const) {
      expect(getLocalFilesDotClass({ phase, blocker: null })).toBe(
        'bg-[var(--warning-color)]',
      );
    }
  });

  it('keeps held-elsewhere visually distinct from a bridge this tab owns', () => {
    // A bridge held by another tab is live but not usable here; the trigger
    // must not show the same "connected" dot as one this tab owns.
    // 別タブが保持するブリッジは生きているが、このタブからは使えない。トリガーに、このタブが持つ
    // ブリッジと同じ「接続中」のドットを出してはならない。
    expect(
      getLocalFilesDotClass({ phase: 'held-elsewhere', blocker: null }),
    ).not.toBe(getLocalFilesDotClass({ phase: 'connected', blocker: null }));
  });
});

// 【補足】トリガーのツールチップ（title）文字列の組み立て。t はキーをそのまま返す偽の翻訳関数なので、
// 期待値は「トリガー名 — 状態名 (ディレクトリ名)」の翻訳キーの並びになる。
describe('getLocalFilesTooltip', () => {
  const t = (key: string) => key;
  it('names the state and the directory', () => {
    expect(
      getLocalFilesTooltip(
        { phase: 'connected', blocker: null, rootName: 'proj' },
        t,
      ),
    ).toBe('localFiles.trigger — localFiles.status.connected (proj)');
  });
  it('omits the directory when none is named', () => {
    expect(getLocalFilesTooltip({ phase: 'failed', blocker: null }, t)).toBe(
      'localFiles.trigger — localFiles.status.failed',
    );
  });
  it('uses the resolving label during a transient resolving blip (R1-7)', () => {
    expect(
      getLocalFilesTooltip(
        { phase: 'unavailable', blocker: 'workspace-resolving' },
        t,
      ),
    ).toBe('localFiles.trigger — localFiles.status.resolving');
  });
  it('keeps the permanent label for hard blockers (R4-4)', () => {
    // Broadening the predicate to `blocker !== null` would mislabel every
    // hard verdict as still resolving.
    // 判定条件を `blocker !== null` に広げてしまうと、確定した（恒久的な）判定まで全部「解決中」と
    // 誤表示してしまう。
    expect(
      getLocalFilesTooltip(
        { phase: 'unavailable', blocker: 'workspace-ineligible' },
        t,
      ),
    ).toBe('localFiles.trigger — localFiles.status.unavailable');
  });
});

// 【補足】非セキュアコンテキスト（http://LAN-IP 等）で開いた場合の回避策として案内する
// SSH ポートフォワードコマンド（ssh -L ローカルポート:localhost:リモートポート ホスト）の導出。
// ローカルポートの決め方: 1024 未満の特権ポートは 8080 / 8443 に置き換え、それ以外は +8000
// （65535 を超えるなら -8000）ずらす。ブラウザはその後 http://localhost:<ローカルポート> を開く。
describe('deriveLocalFilesTunnelCommand (R1-3)', () => {
  it('clamps a privileged remote port to an unprivileged local bind', () => {
    // http://daemon.example/ has no explicit port → remote 80, which a non-root
    // user cannot bind locally. Without the clamp this copies -L 80:…:80.
    // http://daemon.example/ にはポート指定が無い → リモートは 80 番で、root 以外のユーザーはローカルで
    // そのポートを待ち受け（bind）できない。この補正が無いと -L 80:…:80 をコピーさせてしまう。
    expect(deriveLocalFilesTunnelCommand('http://daemon.example/')).toBe(
      'ssh -L 8080:localhost:80 daemon.example',
    );
    expect(deriveLocalFilesTunnelCommand('https://daemon.example/')).toBe(
      'ssh -L 8443:localhost:443 daemon.example',
    );
  });
  it('offsets an unprivileged port so the same-machine LAN bind is free', () => {
    // The browser may run ON the daemon host (page opened via the LAN IP):
    // the daemon already holds 4170 there, so an identity forward cannot
    // bind. The local port must differ from the remote one.
    // ブラウザがデーモンと同じマシン上で動いている（LAN IP でページを開いた）こともある: その場合デーモンが
    // 既に 4170 番を使っているので、同じ番号への転送は bind できない。ローカルポートはリモートと違う番号にする。
    expect(deriveLocalFilesTunnelCommand('http://host:4170/')).toBe(
      'ssh -L 12170:localhost:4170 host',
    );
  });
  // 【補足】+8000 すると上限 65535 を超えるポート（60000）では、逆に -8000 して 52000 にする。
  it('wraps the offset down near the top of the port range', () => {
    expect(deriveLocalFilesTunnelCommand('http://host:60000/')).toBe(
      'ssh -L 52000:localhost:60000 host',
    );
  });
  // 【補足】URL 上の IPv6 アドレスは [2001:db8::1] と角括弧付きだが、ssh には括弧なしで渡す。
  it('strips IPv6 brackets so ssh gets a bare host', () => {
    expect(deriveLocalFilesTunnelCommand('http://[2001:db8::1]:4170/')).toBe(
      'ssh -L 12170:localhost:4170 2001:db8::1',
    );
  });
  // 【補足】相対 URL（Managed モードの API パス等）や空文字からはホストが分からないので、コマンドを作らない。
  it('returns undefined for a relative or base-less URL', () => {
    expect(
      deriveLocalFilesTunnelCommand('/api/agent/web-shell/v1'),
    ).toBeUndefined();
    expect(deriveLocalFilesTunnelCommand('')).toBeUndefined();
  });
  it('refuses hosts carrying shell metacharacters or a leading dash (R3-15)', () => {
    // The WHATWG parser preserves these in the hostname; the command is
    // pasted into a shell, and a leading '-' would reach ssh's option parser.
    // WHATWG の URL パーサーはこれらの文字をホスト名に残す。コマンドはシェルに貼り付けられるので、
    // メタ文字はコマンド注入（injection）になり、先頭の '-' は ssh のオプションとして解釈されてしまう
    // （例: -oProxyCommand=… で任意コマンド実行）。そのため該当ホストではコマンドもポートも返さない。
    for (const host of [
      'http://`id`/',
      'http://a;b/',
      'http://$(id)/',
      'http://-oProxyCommand=x/',
      'http://a|b/',
      'http://a&b/',
      // Every character is allowlisted; only the leading-dash check rejects
      // this one, so dropping that check keeps the suite green without it.
      // （このホストは全文字が許可リスト内にあり、弾けるのは先頭ダッシュのチェックだけ。この行が無いと、
      // そのチェックを消してもテストは合格のままになってしまう。）
      'http://-host/',
    ]) {
      expect(deriveLocalFilesTunnelCommand(host)).toBeUndefined();
      expect(deriveLocalFilesTunnelLocalPort(host)).toBeUndefined();
    }
  });
});

// 【補足】逆方向チャネルを有効にしてデーモンを起動するコマンドの導出。引数は navigator.platform 相当の文字列で、
// Windows 系（'Windows' / 'Win32'）なら PowerShell 形式、それ以外と不明（undefined）なら POSIX シェル形式。
describe('deriveLocalFilesDaemonCommand (R5-3)', () => {
  it('uses the PowerShell form on Windows and POSIX elsewhere', () => {
    expect(deriveLocalFilesDaemonCommand('Windows')).toBe(
      '$env:QWEN_SERVE_CLIENT_MCP_OVER_WS=1; qwen serve',
    );
    expect(deriveLocalFilesDaemonCommand('Win32')).toBe(
      '$env:QWEN_SERVE_CLIENT_MCP_OVER_WS=1; qwen serve',
    );
    expect(deriveLocalFilesDaemonCommand('Linux')).toBe(
      'QWEN_SERVE_CLIENT_MCP_OVER_WS=1 qwen serve',
    );
    expect(deriveLocalFilesDaemonCommand('MacIntel')).toBe(
      'QWEN_SERVE_CLIENT_MCP_OVER_WS=1 qwen serve',
    );
    expect(deriveLocalFilesDaemonCommand(undefined)).toBe(
      'QWEN_SERVE_CLIENT_MCP_OVER_WS=1 qwen serve',
    );
  });
});

describe('deriveLocalFilesTunnelLocalPort (R3-15)', () => {
  it('names the local bind the copied tunnel actually opens', () => {
    // The blocker copy tells the user which address to open; with the
    // privileged-port clamp that is the LOCAL port, not the remote one.
    // ブロッカーの説明文は、ユーザーが開くべきアドレスを伝える。特権ポートの補正があるので、
    // それはリモートではなくローカルのポートである。
    expect(deriveLocalFilesTunnelLocalPort('http://daemon.example/')).toBe(
      8080,
    );
    expect(deriveLocalFilesTunnelLocalPort('https://daemon.example/')).toBe(
      8443,
    );
    expect(deriveLocalFilesTunnelLocalPort('http://host:4170/')).toBe(12170);
    expect(
      deriveLocalFilesTunnelLocalPort('/api/agent/web-shell/v1'),
    ).toBeUndefined();
  });
});

// 【補足】実際に LocalFilesControl を描画し、トリガー表示・トースト通知・ポップオーバー内の操作
// （ディレクトリ変更、コマンドのコピー、新規セッション）を検証する統合寄りのテスト群。
// afterEach では上書き値・スパイ・navigator.clipboard の差し替えを毎回元に戻す。
describe('LocalFilesControl trigger and notices', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    bridgeStatusOverride.current = undefined;
    bridgeConnectSpy.mockClear();
    toastSpy.mockClear();
    newSessionSpy.mockClear();
    capsOverride.current = undefined;
    connectionOverride.current = undefined;
    Object.defineProperty(navigator, 'clipboard', {
      value: undefined,
      configurable: true,
    });
  });

  // 【補足】ポータルルート（任意）の Context でコントロールを包んで描画し、container と
  // 同じツリーで再描画する rerender を返す。後始末は cleanup に登録し afterEach で実行する。
  async function renderControl(portalRoot?: HTMLElement | null) {
    const { createRoot } = await import('react-dom/client');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderTree = () => (
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot ?? null}>
          <LocalFilesControl triggerClassName="t" />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>
    );
    act(() => {
      root.render(renderTree());
    });
    cleanup = () => {
      act(() => root.unmount());
      container.remove();
    };
    return {
      container,
      rerender: () =>
        act(() => {
          root.render(renderTree());
        }),
    };
  }

  function triggerOf(container: HTMLElement): HTMLElement {
    const trigger = container.querySelector<HTMLElement>(
      'button[aria-label="Local files"]',
    );
    if (!trigger) throw new Error('trigger never rendered');
    return trigger;
  }

  // 【補足】失敗状態: title に「Local files — Failed (proj)」、ドットは赤（bg-destructive）。
  it('renders a red dot and a state tooltip for a failed bridge', async () => {
    bridgeStatusOverride.current = {
      phase: 'failed',
      blocker: null,
      rootName: 'proj',
      message: 'x',
    };
    const { container } = await renderControl();
    const trigger = triggerOf(container);
    expect(trigger.getAttribute('title')).toBe('Local files — Failed (proj)');
    expect(trigger.querySelector('.bg-destructive')).not.toBeNull();
  });

  it('renders a warning-token dot for a grant that needs a gesture', async () => {
    bridgeStatusOverride.current = {
      phase: 'needs-gesture',
      blocker: null,
      rootName: 'proj',
    };
    const { container } = await renderControl();
    const dot = triggerOf(container).querySelector('span[aria-hidden="true"]');
    expect(dot?.className).toContain('var(--warning-color)');
  });

  it('exposes the state as an accessible description, name unchanged (R1-8)', async () => {
    bridgeStatusOverride.current = {
      phase: 'failed',
      blocker: null,
      rootName: 'proj',
      message: 'x',
    };
    const { container } = await renderControl();
    const trigger = triggerOf(container);
    // The accessible name stays the stable trigger label…
    // アクセシブル名は常に固定のトリガーラベルのまま…
    expect(trigger.getAttribute('aria-label')).toBe('Local files');
    // …while the state is reachable as a description for assistive tech.
    // …一方で状態は、支援技術（スクリーンリーダー等）向けの説明文（aria-describedby の参照先）として読める。
    const describedBy = trigger.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const description = document.getElementById(describedBy!);
    expect(description?.textContent).toBe('Local files — Failed (proj)');
  });

  it('tooltip says Resolving during a transient resolving blip (R1-7)', async () => {
    bridgeStatusOverride.current = {
      phase: 'unavailable',
      blocker: 'workspace-resolving',
    };
    const { container } = await renderControl();
    expect(triggerOf(container).getAttribute('title')).toBe(
      'Local files — Resolving…',
    );
  });

  // 【補足】ページ再読み込み後に保存済み許可の再承認（ユーザー操作）が必要になったら、警告トーストを 1 回だけ出す。
  // 同じ phase のまま再描画されても重複して出さない。
  it('warns once when a grant needs a gesture, and not on re-render', async () => {
    bridgeStatusOverride.current = {
      phase: 'needs-gesture',
      blocker: null,
      rootName: 'proj',
    };
    const { rerender } = await renderControl();
    expect(toastSpy).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('proj'),
      null,
    );
    // Force the effect to re-run with the same phase (rootName is a dep):
    // the dedupe ref must suppress a second toast.
    // 同じ phase のまま effect を再実行させる（rootName は依存配列に入っている）: 重複抑止用の ref が
    // 2 回目のトーストを抑えなければならない。
    bridgeStatusOverride.current = {
      phase: 'needs-gesture',
      blocker: null,
      rootName: 'other',
    };
    rerender();
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it('warns again when a later reload re-enters needs-gesture (R1-15)', async () => {
    bridgeStatusOverride.current = {
      phase: 'needs-gesture',
      blocker: null,
      rootName: 'proj',
    };
    const { rerender } = await renderControl();
    expect(toastSpy).toHaveBeenCalledTimes(1);
    // The user reconnects and works for a while…
    // ユーザーが再接続してしばらく作業し…
    bridgeStatusOverride.current = {
      phase: 'connected',
      blocker: null,
      rootName: 'proj',
      toolCount: 4,
    };
    rerender();
    // …then a later reload falls back to needing re-authorization again. A
    // fire-once-per-mount latch (prev === undefined) would stay silent here.
    // …その後の再読み込みで再び再承認が必要な状態に戻る。「マウントごとに 1 回だけ」の仕組み
    // （prev === undefined で判定）だと、ここで警告が出なくなってしまう。
    // 【補足】つまり重複抑止は「直前の phase が needs-gesture 以外から入ったとき」に出す方式であるべき。
    bridgeStatusOverride.current = {
      phase: 'needs-gesture',
      blocker: null,
      rootName: 'proj',
    };
    rerender();
    expect(toastSpy).toHaveBeenCalledTimes(2);
  });

  it('does not warn for a connected bridge', async () => {
    bridgeStatusOverride.current = {
      phase: 'connected',
      blocker: null,
      rootName: 'proj',
      toolCount: 4,
    };
    await renderControl();
    expect(toastSpy).not.toHaveBeenCalled();
  });

  // 【補足】ポップオーバーの「ディレクトリを変更…」で connect({ forcePicker: true })（必ず選択ダイアログを出す）が呼ばれる。
  it('change directory calls connect with forcePicker', async () => {
    bridgeStatusOverride.current = {
      phase: 'connected',
      blocker: null,
      rootName: 'proj',
      toolCount: 4,
    };
    const { container } = await renderControl();
    const trigger = triggerOf(container);
    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const change = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Change directory…',
    );
    if (!change) throw new Error('popover never opened');
    act(() => {
      change.click();
    });
    expect(bridgeConnectSpy).toHaveBeenCalledWith({ forcePicker: true });
  });

  // 【補足】再選択に失敗したらエラートースト（現在のディレクトリは接続されたまま、と伝える）、成功なら何も出さない。
  it('toasts when a forced re-pick fails, and stays silent otherwise', async () => {
    bridgeStatusOverride.current = {
      phase: 'connected',
      blocker: null,
      rootName: 'proj',
      toolCount: 4,
    };
    const { container } = await renderControl();
    openPopover(container);
    bridgeConnectSpy.mockResolvedValueOnce({ kind: 'repick-failed' });
    await act(async () => {
      panelButton('Change directory…').click();
    });
    expect(toastSpy).toHaveBeenCalledWith(
      'error',
      'Could not change the directory. The current directory is still connected.',
      null,
    );
    toastSpy.mockClear();
    await act(async () => {
      panelButton('Change directory…').click();
    });
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it('toasts a pending notice when the change is deferred by a resolving blip', async () => {
    bridgeStatusOverride.current = {
      phase: 'connected',
      blocker: null,
      rootName: 'proj',
      toolCount: 4,
    };
    const { container } = await renderControl();
    openPopover(container);
    bridgeConnectSpy.mockResolvedValueOnce({ kind: 'change-deferred' });
    await act(async () => {
      panelButton('Change directory…').click();
    });
    // The live bridge still serves the old directory until the verdict
    // settles; a silent success would misreport the change as effective.
    // 判定が確定するまで、稼働中のブリッジは古いディレクトリを提供し続ける。黙って成功扱いにすると、
    // 変更が既に反映されたと誤って伝えてしまう。
    // 【補足】そのため connect が { kind: 'change-deferred' } を返したら info トーストで「保存済み・後で反映」と知らせる。
    expect(toastSpy).toHaveBeenCalledWith(
      'info',
      'Directory change saved. It takes effect once the workspace finishes resolving; until then the current directory stays connected.',
      null,
    );
  });

  it('scopes its toasts to the portal root it is mounted under (F3)', async () => {
    // The explicit scope is what keeps a notice in its own shell when a host
    // page mounts several; nulling toastScope must red this even though the
    // single-root fallback would still deliver in a one-shell document.
    // ホストページが複数のシェルを埋め込んだとき、通知を自分のシェル内に留めるのはこの明示的なスコープである。
    // シェルが 1 つだけの文書ではルート 1 つ前提のフォールバックでも届いてしまうが、toastScope を null に
    // するとこのテストは失敗しなければならない。
    const shellRoot = document.createElement('div');
    shellRoot.setAttribute('data-web-shell-root', '');
    document.body.appendChild(shellRoot);
    try {
      bridgeStatusOverride.current = {
        phase: 'connected',
        blocker: null,
        rootName: 'proj',
        toolCount: 4,
      };
      const { container } = await renderControl(shellRoot);
      openPopover(container);
      bridgeConnectSpy.mockResolvedValueOnce({ kind: 'repick-failed' });
      await act(async () => {
        panelButton('Change directory…').click();
      });
      expect(toastSpy).toHaveBeenCalledWith(
        'error',
        'Could not change the directory. The current directory is still connected.',
        shellRoot,
      );
    } finally {
      shellRoot.remove();
    }
  });

  // 【補足】テスト用ヘルパー: トリガーをクリックしてポップオーバーを開く / ポップオーバー内のボタンを
  // 表示文字列で探す（ポータルで document 直下に描画されるため document 全体から探す）/
  // navigator.clipboard.writeText をスパイに差し替える（jsdom には Clipboard API が無い）。
  function openPopover(container: HTMLElement): void {
    act(() => {
      triggerOf(container).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
  }

  function panelButton(label: string): HTMLButtonElement {
    const button = Array.from(document.querySelectorAll('button')).find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    if (!button) throw new Error(`popover button never rendered: ${label}`);
    return button;
  }

  function stubClipboard() {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    return writeText;
  }

  it('copies the daemon startup command and reports success', async () => {
    const writeText = stubClipboard();
    bridgeStatusOverride.current = {
      phase: 'unavailable',
      blocker: 'unsupported-daemon',
    };
    const { container } = await renderControl();
    openPopover(container);
    await act(async () => {
      panelButton('Copy startup command').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // Pin the literal, not the constant-to-constant tautology (R1-12): a
    // command that does not enable the reverse channel must go red.
    // 定数同士を比べるだけの恒真式ではなく、文字列リテラルそのもので固定する（R1-12）: 逆方向チャネルを
    // 有効にしないコマンドに変わったら、このテストが失敗しなければならない。
    expect(writeText).toHaveBeenCalledWith(
      'QWEN_SERVE_CLIENT_MCP_OVER_WS=1 qwen serve',
    );
    expect(toastSpy).toHaveBeenCalledWith('success', 'Command copied', null);
  });

  // 【補足】navigator.platform を 'Win32' に偽装し、PowerShell 形式のコマンドがコピーされることを確認する。
  // Object.defineProperty で一時的に上書きし、finally で delete して元に戻す。
  it('copies the PowerShell startup command on Windows (R5-3)', async () => {
    const writeText = stubClipboard();
    Object.defineProperty(navigator, 'platform', {
      value: 'Win32',
      configurable: true,
    });
    try {
      bridgeStatusOverride.current = {
        phase: 'unavailable',
        blocker: 'unsupported-daemon',
      };
      const { container } = await renderControl();
      openPopover(container);
      await act(async () => {
        panelButton('Copy startup command').click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      // The POSIX env-prefix form is not parseable by PowerShell; dropping
      // the platform branch copies a command that cannot enable the feature.
      // POSIX 形式の環境変数前置きは PowerShell では解釈できない。プラットフォーム分岐を消すと、
      // 機能を有効にできないコマンドをコピーさせてしまう。
      expect(writeText).toHaveBeenCalledWith(
        '$env:QWEN_SERVE_CLIENT_MCP_OVER_WS=1; qwen serve',
      );
    } finally {
      delete (navigator as { platform?: string }).platform;
    }
  });

  // 【補足】コピー処理の結果報告の検証（以下 3 テスト）。コピー手段は 2 段構え:
  //   1. 非同期 Clipboard API（navigator.clipboard.writeText）
  //   2. 失敗時は旧来の document.execCommand('copy') にフォールバック
  // どちらかが成功したときだけ「Command copied」、両方失敗なら「Could not copy」を出す。
  // このテストでは execCommand を差し替えていないため、フォールバックも失敗してエラートーストになる【推測: jsdom の execCommand は未実装扱い】。
  it('reports a clipboard rejection instead of claiming success (R1-13)', async () => {
    const writeText = vi.fn(async () => {
      throw new Error('denied');
    });
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    bridgeStatusOverride.current = {
      phase: 'unavailable',
      blocker: 'unsupported-daemon',
    };
    const { container } = await renderControl();
    openPopover(container);
    await act(async () => {
      panelButton('Copy startup command').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(toastSpy).toHaveBeenCalledWith(
      'error',
      'Could not copy the command',
      null,
    );
    expect(toastSpy).not.toHaveBeenCalledWith(
      'success',
      'Command copied',
      null,
    );
  });

  // 【補足】Clipboard API は失敗、execCommand('copy') は成功（true）→ 成功トーストになること。
  it('reports success when the execCommand fallback carries the copy (R4-4)', async () => {
    const writeText = vi.fn(async () => {
      throw new Error('no async clipboard');
    });
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
    });
    try {
      bridgeStatusOverride.current = {
        phase: 'unavailable',
        blocker: 'unsupported-daemon',
      };
      const { container } = await renderControl();
      openPopover(container);
      await act(async () => {
        panelButton('Copy startup command').click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(toastSpy).toHaveBeenCalledWith('success', 'Command copied', null);
    } finally {
      delete (document as { execCommand?: unknown }).execCommand;
    }
  });

  it('reports failure when the execCommand fallback also fails (R4-4)', async () => {
    const writeText = vi.fn(async () => {
      throw new Error('no async clipboard');
    });
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn(() => false);
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
    });
    try {
      bridgeStatusOverride.current = {
        phase: 'unavailable',
        blocker: 'unsupported-daemon',
      };
      const { container } = await renderControl();
      openPopover(container);
      await act(async () => {
        panelButton('Copy startup command').click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      // Forcing copyViaExecCommand to fail must surface the error, not claim
      // success.
      // copyViaExecCommand を強制的に失敗（false）させたら、成功と偽らずにエラーを表示しなければならない。
      expect(toastSpy).toHaveBeenCalledWith(
        'error',
        'Could not copy the command',
        null,
      );
      expect(toastSpy).not.toHaveBeenCalledWith(
        'success',
        'Command copied',
        null,
      );
    } finally {
      delete (document as { execCommand?: unknown }).execCommand;
    }
  });

  it('derives and copies the SSH tunnel command for an insecure origin', async () => {
    const writeText = stubClipboard();
    bridgeStatusOverride.current = {
      phase: 'unavailable',
      blocker: 'insecure-context',
    };
    const { container } = await renderControl();
    openPopover(container);
    await act(async () => {
      panelButton('Copy SSH tunnel command').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // Default mock baseUrl is https://daemon.example/ → remote 443, and a
    // non-root user cannot bind 443 locally, so the local port is clamped high.
    // モックの既定 baseUrl は https://daemon.example/ → リモートは 443 番。root 以外は 443 をローカルで
    // bind できないので、ローカルポートは高い番号（8443）に補正される。
    expect(writeText).toHaveBeenCalledWith(
      'ssh -L 8443:localhost:443 daemon.example',
    );
    // The instruction must name the LOCAL bind the tunnel opens — the only
    // 'localhost' token in the command is the remote side (R3-15).
    // 案内文はトンネルが開くローカル側の待ち受けアドレスを示さなければならない — コマンド中の
    // 'localhost' はリモート側を指すものだけだから（R3-15）。
    expect(document.body.textContent).toContain('http://localhost:8443');
  });

  // 【補足】セッション未開始時の「New session」ボタンが SDK の useActions().newSession を呼ぶこと。
  it('offers new session in needs-session and calls the session action', async () => {
    bridgeStatusOverride.current = { phase: 'needs-session', blocker: null };
    const { container } = await renderControl();
    openPopover(container);
    act(() => {
      panelButton('New session').click();
    });
    expect(newSessionSpy).toHaveBeenCalledOnce();
  });

  it('handles a rejected newSession without an unhandled rejection (R4-4)', async () => {
    bridgeStatusOverride.current = { phase: 'needs-session', blocker: null };
    const { container } = await renderControl();
    openPopover(container);
    // A thenable that records whether the caller attached a rejection
    // handler: dropping the control's .catch leaves the rejection unhandled.
    // 呼び出し側が拒否（rejection）ハンドラーを付けたかどうかを記録する thenable（then を持つ Promise 風オブジェクト）。
    // コントロールの .catch を消すと、拒否が未処理（unhandled rejection）のまま残る。
    // 【補足】手順:
    //   1. 拒否済み Promise（rejected）を作り、テスト自身でも catch してテスト側の未処理警告を防ぐ。
    //   2. then/catch のどちらかで拒否ハンドラーが渡されたら handlerAttached=true にする thenable を作る。
    //   3. newSession がこの thenable を返すようにして、コントロールがハンドラーを付けたかを確認する。
    let handlerAttached = false;
    const rejected = Promise.reject(new Error('creation refused'));
    rejected.catch(() => {});
    const thenable = {
      then(onFulfilled?: unknown, onRejected?: unknown) {
        if (onRejected) handlerAttached = true;
        return rejected.then(
          onFulfilled as (() => unknown) | undefined,
          onRejected as (() => unknown) | undefined,
        );
      },
      catch(onRejected?: unknown) {
        handlerAttached = true;
        return rejected.catch(onRejected as (() => unknown) | undefined);
      },
    };
    newSessionSpy.mockImplementationOnce(
      () => thenable as unknown as Promise<void>,
    );
    await act(async () => {
      panelButton('New session').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(newSessionSpy).toHaveBeenCalledOnce();
    // newSession reports through the notice system; the control must not
    // add a toast of its own, and must handle the rejection itself.
    // newSession は失敗を自前の通知システムで報告する。コントロールは独自のトーストを追加してはならず、
    // かつ拒否は自分で処理しなければならない。
    expect(toastSpy).not.toHaveBeenCalled();
    expect(handlerAttached).toBe(true);
  });

  // 【補足】接続中は、useConnection() の displayName（セッションの表示名）をポップオーバーに表示する。
  it('shows the bound session name from the connection', async () => {
    connectionOverride.current = { displayName: 'My task' };
    bridgeStatusOverride.current = {
      phase: 'connected',
      blocker: null,
      rootName: 'proj',
      toolCount: 4,
    };
    const { container } = await renderControl();
    openPopover(container);
    expect(document.body.textContent).toContain('My task');
  });
});
