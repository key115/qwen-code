// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from './components/managed/managed-agent-provider';
import type { ManagedAgentWebShellProps } from './ManagedAgentWebShell';

import {
  hasManagedAppMarker,
  ManagedStandaloneApp,
} from './ManagedStandaloneApp';

// 【補足】このファイルの役割: ManagedStandaloneApp.tsx（Java 製 managed-agent-server が配信する
// 「Managed アプリ」モードの起動処理）のテスト。jsdom（ブラウザ DOM のエミュレーション）上で React を描画し、
//   - Managed モードの判定がサーバー埋め込みの <meta> だけで行われ、URL では切り替えられないこと
//   - `/managed/boot` 取得時の認証・安全な fetch オプション、ブラウザ側の識別情報を信用しないこと
//   - 起動設定の検証（不正なら fail closed＝安全側に倒してエラー表示）と再試行
//   - managedOnly モードでのセッション ID と URL 履歴（history）の同期
// を検証する。いずれもなりすましや別テナントへの誘導を防ぐセキュリティ境界に関わる。

// 【補足】ManagedAgentWebShell をモックに差し替え、渡された props を記録するだけのボタンにする。
// managedOnly モードで「どんな props で描画されたか」を検証し、ボタンのクリックで
// onSessionChange('session-new')（ユーザーが別セッションを選んだ操作）を再現するため。
// vi.hoisted() は vi.mock() より先に評価される値を作る仕組み（vi.mock はファイル先頭へ巻き上げられるため、
// 普通の const だとモック工場関数から参照できない）。

const gateway = vi.hoisted(() => ({
  props: [] as ManagedAgentWebShellProps[],
}));
vi.mock('./ManagedAgentWebShell', () => ({
  ManagedAgentWebShell: (props: ManagedAgentWebShellProps) => {
    gateway.props.push(props);
    return (
      <button onClick={() => props.onSessionChange?.('session-new')}>
        Managed only
      </button>
    );
  },
}));

// 【補足】`/managed/boot` が返す正しい起動設定の最小形。各テストはこれを基に一部を変えて使う。
const BOOT = {
  mode: 'managed',
  productScope: 'local:installation-1',
  agentId: 'qwen-code',
  enableWorkspaceBinding: true,
};

describe('Managed standalone application', () => {
  let container: HTMLDivElement;
  let root: Root;
  const fetch = vi.fn();
  // 【補足】ManagedStandaloneApp の children（render prop: Provider を受け取って UI を返す関数）のモック。
  // 渡された ManagedAgentProvider を mock.calls から取り出して検証できる。
  const renderShell = vi.fn((provider: ManagedAgentProvider) => (
    <div>Local and Managed: {String(provider.canCancel)}</div>
  ));

  // 【補足】毎回: 記録をクリアし、グローバル fetch を vi.fn に差し替え（実通信しない）、描画先の div を用意する。
  // afterEach では描画を破棄し、テストが足した <meta> と URL を元に戻して、テスト間の干渉を防ぐ。
  beforeEach(() => {
    gateway.props = [];
    renderShell.mockClear();
    fetch.mockReset();
    vi.stubGlobal('fetch', fetch);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    document.querySelector('meta[name="qwen-managed-app"]')?.remove();
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  // 【補足】URL クエリ（?managed=true 等）では Managed モードにならず、サーバーが HTML に埋め込んだ
  // <meta name="qwen-managed-app" content="true"> があるときだけ true になることを確認する。
  // 第三者が細工したリンクで動作モードを切り替えられないようにするため。
  it('selects managed mode only from the server HTML marker', () => {
    window.history.replaceState(
      null,
      '',
      '/?managedProvider=java&managed=true',
    );
    expect(hasManagedAppMarker()).toBe(false);
    const marker = document.createElement('meta');
    marker.name = 'qwen-managed-app';
    marker.content = 'true';
    document.head.appendChild(marker);
    expect(hasManagedAppMarker()).toBe(true);
  });

  // 【補足】セキュリティ上もっとも重要なテスト。確認内容:
  //   1. URL に daemon / tenant / actor を仕込まれても無視し、同一オリジンの /managed/boot を
  //      Bearer トークン付き・キャッシュ無し・リダイレクト禁止（redirect: 'error'）で取得する
  //   2. boot 応答に baseUrl / tenantId / signingKey が含まれていても採用しない
  //      （接続先は常に同一オリジン、テナントや署名はサーバー側で決める）
  //   3. Provider の storageKey はオリジン・productScope・agentId を含む JSON 配列
  //      （別環境・別エージェントの保存データと混ざらないようにする）
  //   4. その後の listSessions も同一オリジンの API へ送られ、ヘッダーは Authorization だけで
  //      テナント ID・actor ID・署名といった識別ヘッダーをブラウザ側から付けない
  it('uses authenticated same-origin boot and Java provider without accepting browser identity', async () => {
    window.history.replaceState(
      null,
      '',
      '/?daemon=https://attacker.example&tenant=other&actor=other',
    );
    fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          ...BOOT,
          baseUrl: 'https://attacker.example',
          tenantId: 'attacker',
          signingKey: 'untrusted',
        }),
      ),
    );
    await act(async () => {
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token" language="zh-CN">
          {renderShell}
        </ManagedStandaloneApp>,
      );
    });
    expect(fetch).toHaveBeenCalledWith(
      `${window.location.origin}/managed/boot`,
      expect.objectContaining({
        headers: { Authorization: 'Bearer browser-token' },
        cache: 'no-store',
        redirect: 'error',
      }),
    );
    expect(container.textContent).toBe('Local and Managed: true');
    const provider = renderShell.mock.calls.at(-1)?.[0];
    expect(provider?.workspaceBinding?.agentId).toBe('qwen-code');
    expect(provider?.storageKey).toBe(
      JSON.stringify([
        window.location.origin,
        BOOT.productScope,
        BOOT.agentId,
        'workspace-binding-v1',
      ]),
    );
    fetch.mockResolvedValueOnce(Response.json({ data: [], hasMore: false }));
    await provider?.listSessions({ clientId: 'browser-client' });
    expect(fetch.mock.calls.at(-1)?.[0]).toBe(
      `${window.location.origin}/api/agent/web-shell/v1/sessions/query`,
    );
    const request = fetch.mock.calls.at(-1)?.[1] as RequestInit;
    const headers = new Headers(request.headers);
    expect(headers.get('authorization')).toBe('Bearer browser-token');
    expect(headers.get('x-qwen-tenant-id')).toBeNull();
    expect(headers.get('x-qwen-actor-id')).toBeNull();
    expect(headers.get('x-qwen-signature')).toBeNull();
  });

  // 【補足】親が再描画されても（ここでは language を変えて再 render）、boot の fetch は 1 回きりで、
  // children に渡す Provider は同じオブジェクトのままであることを確認する。
  // Provider が毎回作り直されると、下位の React コンポーネントが状態や接続を作り直してしまうため。
  it('keeps the composed shell and provider stable across parent renders', async () => {
    fetch.mockResolvedValue(Response.json(BOOT));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    const provider = renderShell.mock.calls.at(-1)?.[0];
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token" language="zh-CN">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(renderShell.mock.calls.at(-1)?.[0]).toBe(provider);
    expect(fetch).toHaveBeenCalledOnce();
  });

  // 【補足】boot 応答が managedOnly: true のとき:
  //   1. children（ローカル daemon と統合した通常 UI）は描画せず、ManagedAgentWebShell だけを表示する
  //   2. 渡す props（baseUrl は同一オリジン、URL の managedSession を初期セッションに）が正しい
  //   3. getHeaders() が Bearer トークンを返す
  //   4. セッション変更（ボタンクリック）で sessionId と URL の managedSession が更新される
  //   5. ブラウザの戻る/進む（popstate イベント）で URL が変わると sessionId も追従する
  it('boots the existing Managed-only UI without composing daemon contexts', async () => {
    window.history.replaceState(
      null,
      '',
      '/?managed=1&managedSession=session-kept',
    );
    fetch.mockResolvedValue(Response.json({ ...BOOT, managedOnly: true }));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token" language="zh-CN">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(renderShell).not.toHaveBeenCalled();
    expect(container.textContent).toBe('Managed only');
    expect(fetch).toHaveBeenCalledOnce();
    expect(gateway.props.at(-1)).toMatchObject({
      baseUrl: window.location.origin,
      productScope: BOOT.productScope,
      agentId: 'qwen-code',
      enableWorkspaceBinding: true,
      language: 'zh-CN',
      sessionId: 'session-kept',
    });
    expect(await gateway.props.at(-1)?.getHeaders?.()).toEqual({
      Authorization: 'Bearer browser-token',
    });
    await act(async () => container.querySelector('button')?.click());
    expect(gateway.props.at(-1)?.sessionId).toBe('session-new');
    expect(
      new URL(window.location.href).searchParams.get('managedSession'),
    ).toBe('session-new');
    await act(async () => {
      window.history.replaceState(
        null,
        '',
        '/?managed=1&managedSession=session-kept',
      );
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(gateway.props.at(-1)?.sessionId).toBe('session-kept');
  });

  // 【補足】セッション選択が実際に変わったときだけ history に 1 件追加（pushState）され、
  // 同じ値での通知では増えないことを確認する。余計な履歴が積まれると「戻る」ボタンが効かないように見えるため。
  // 他のクエリ（view=history）やハッシュ（#fragment）は保持され、undefined（セッション未選択）への変更も 1 件として扱う。
  it('adds history only when the selected gateway Session changes', async () => {
    window.history.replaceState(
      null,
      '',
      '/?managed=1&managedSession=session-kept&view=history#fragment',
    );
    fetch.mockResolvedValue(Response.json({ ...BOOT, managedOnly: true }));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    const initialLength = window.history.length;
    await act(async () =>
      gateway.props.at(-1)?.onSessionChange?.('session-kept'),
    );
    expect(window.history.length).toBe(initialLength);
    await act(async () =>
      gateway.props.at(-1)?.onSessionChange?.('session-new'),
    );
    expect(window.history.length).toBe(initialLength + 1);
    await act(async () =>
      gateway.props.at(-1)?.onSessionChange?.('session-new'),
    );
    expect(window.history.length).toBe(initialLength + 1);
    expect(gateway.props.at(-1)?.sessionId).toBe('session-new');
    expect(window.location.search).toContain('view=history');
    expect(window.location.hash).toBe('#fragment');
    await act(async () => gateway.props.at(-1)?.onSessionChange?.(undefined));
    expect(window.history.length).toBe(initialLength + 2);
    await act(async () => gateway.props.at(-1)?.onSessionChange?.(undefined));
    expect(window.history.length).toBe(initialLength + 2);
    expect(gateway.props.at(-1)?.sessionId).toBeUndefined();
  });

  // 【補足】boot 応答の modelPresets（新規タスク作成時に選べるモデル/エージェントの候補）が、
  // 検証を通ったうえで Provider の workspaceBinding.modelPresets としてそのまま渡されることを確認する。
  it('supplies admitted local model presets to the new-task picker', async () => {
    const modelPresets = [{ agentId: 'agent_model_b', label: 'Model B' }];
    fetch.mockResolvedValue(Response.json({ ...BOOT, modelPresets }));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(
      renderShell.mock.calls.at(-1)?.[0]?.workspaceBinding?.modelPresets,
    ).toEqual(modelPresets);
  });

  // 【補足】同じ agentId でも modelId が違えば別の候補として両方残ること（重複扱いで削られないこと）を確認する。
  it('keeps multiple local model choices on the built-in Agent', async () => {
    const modelPresets = [
      { agentId: 'qwen-code', modelId: 'model-a', label: 'A' },
      { agentId: 'qwen-code', modelId: 'model-b', label: 'B' },
    ];
    fetch.mockResolvedValue(Response.json({ ...BOOT, modelPresets }));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(
      renderShell.mock.calls.at(-1)?.[0]?.workspaceBinding?.modelPresets,
    ).toEqual(modelPresets);
  });

  // 【補足】boot 取得中（決して解決しない Promise で待ち状態を固定）は、言語ごとの「接続中…」表示が
  // role="status" 要素に出て、children はまだ描画されないことを確認する。
  it.each([
    ['en', 'Connecting…'],
    ['zh-CN', '正在连接…'],
    ['zh-TW', '正在連線…'],
    ['ru', 'Подключение…'],
  ] as const)('shows the boot status in %s', async (language, expected) => {
    fetch.mockReturnValue(new Promise(() => {}));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token" language={language}>
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      expected,
    );
    expect(renderShell).not.toHaveBeenCalled();
  });

  // 【補足】boot が失敗または不正な場合に、推測で起動を続けず role="alert" のエラー表示にする（fail closed）。
  // 各ケース: HTTP 503 / mode が managed 以外 / productScope・agentId が空 / ワークスペース連携が無効 /
  // managedOnly が真偽値でない / modelPresets が null・agentId 欠落・空白だけの agentId や label /
  // 同一 agentId（modelId 無し）の重複。どれも Provider を作る前に弾かれることを確認する。
  it.each([
    new Response('unavailable', { status: 503 }),
    new Response(JSON.stringify({ ...BOOT, mode: 'daemon' })),
    new Response(JSON.stringify({ ...BOOT, productScope: '' })),
    new Response(JSON.stringify({ ...BOOT, agentId: '' })),
    new Response(JSON.stringify({ ...BOOT, enableWorkspaceBinding: false })),
    Response.json({ ...BOOT, managedOnly: 'true' }),
    Response.json({ ...BOOT, modelPresets: null }),
    Response.json({
      ...BOOT,
      modelPresets: [{ modelId: 'model-a', label: 'A' }],
    }),
    Response.json({ ...BOOT, modelPresets: [{ agentId: ' ', label: 'A' }] }),
    Response.json({ ...BOOT, modelPresets: [{ agentId: 'a', label: ' ' }] }),
    Response.json({
      ...BOOT,
      modelPresets: [
        { agentId: 'a', label: 'A' },
        { agentId: 'a', label: 'B' },
      ],
    }),
  ])(
    'fails closed on unavailable or invalid boot options',
    async (response) => {
      fetch.mockResolvedValue(response);
      await act(async () =>
        root.render(
          <ManagedStandaloneApp daemonToken="browser-token">
            {renderShell}
          </ManagedStandaloneApp>,
        ),
      );
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(renderShell).not.toHaveBeenCalled();
    },
  );

  // 【補足】1 回目の boot が 503 で失敗 → エラー画面の再試行ボタンを押す → 2 回目が成功して通常 UI が出る、
  // という再試行の流れを確認する。fetch が合計 2 回呼ばれることで、再試行で本当に取り直したことも分かる。
  it('retries failed boot before composing the unified shell', async () => {
    fetch
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(BOOT)));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(renderShell).not.toHaveBeenCalled();
    await act(async () => container.querySelector('button')?.click());
    expect(container.textContent).toBe('Local and Managed: true');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
