// @vitest-environment jsdom
import { act, StrictMode, type ContextType } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  McpAppGeneratedUi,
  McpAppGeneratedUiInvalidation,
  McpAppGeneratedUiOwner,
  McpAppGeneratedUiOwnerSource,
  McpAppMessages,
} from '../mcpAppHostContext';
import {
  McpAppGeneratedUiContext,
  McpAppGeneratedUiOwnerContext,
  McpAppHostContext,
  McpAppMessagesContext,
  McpAppReadOnlyContext,
  McpAppSessionContext,
  McpAppToolsContext,
  McpAppVisibilityContext,
} from '../mcpAppHostContext';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { McpApp, type McpAppDisplay } from '../components/messages/McpApp';
import {
  GeneratedUiRuntimeProvider,
  useGeneratedUiRetention,
} from './GeneratedUiRuntimeProvider';
import { instanceKey, resourceKey } from './instance-store';
import { VIEW_STATE_LOAD, VIEW_STATE_SAVE } from './view-state';

// 【補足】このファイルの役割: ./GeneratedUiRuntimeProvider.tsx（Generated UI カードの iframe を
// 保持・再利用するプロバイダ）を、実際の React ツリー（McpApp コンポーネント＋各種コンテキスト）に
// 組み込んだ状態で検証する DOM 統合テスト。instance-store.test.ts がストア単体を検証するのに対し、
// こちらは「React の再レンダリング・アンマウント・StrictMode・ポータル（Shadow DOM）を経ても
// 同じ iframe と AppBridge（MCP App との通信路）が保たれるか」「権限（メッセージ送信・ツール実行・
// 状態保存）が正しいタイミングで取り消されるか」を確認する。
// AppBridge は vi.mock で偽物に置き換え、生成されたインスタンスを bridges.instances に記録する。

// 【補足】AppBridge（@modelcontextprotocol/ext-apps の、ホストと iframe 内 App をつなぐ通信オブジェクト）の
// テスト用の形。on〜 はホスト側が設定するハンドラ（App からの要求を受ける）、connect 等は vi.fn() のモック。
// onmessage = App からのメッセージ送信要求、oncalltool = ツール呼び出し要求、
// fallbackRequestHandler = それ以外の独自要求（表示状態の load/save など）を処理する。
interface BridgeMock {
  capabilities?: unknown;
  onsandboxready?: () => void;
  oninitialized?: () => void;
  onsizechange?: (size: { height: number }) => void;
  onmessage?: (
    params: { role: string; content: Array<{ type: 'text'; text: string }> },
    extra: { signal: AbortSignal },
  ) => Promise<unknown>;
  oncalltool?: (
    params: { name: string; arguments?: Record<string, unknown> },
    extra: { signal: AbortSignal },
  ) => Promise<unknown>;
  fallbackRequestHandler?: (request: {
    method: string;
    params?: Record<string, unknown>;
  }) => Promise<unknown>;
  connect: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  sendSandboxResourceReady: ReturnType<typeof vi.fn>;
  sendToolInput: ReturnType<typeof vi.fn>;
  sendToolResult: ReturnType<typeof vi.fn>;
  teardownResource: ReturnType<typeof vi.fn>;
}

// 【補足】vi.mock のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// そこから参照する変数は vi.hoisted() で作る必要がある。生成された AppBridge をすべてここに集める。
const bridges = vi.hoisted(() => ({ instances: [] as BridgeMock[] }));

// 【補足】本物の AppBridge は iframe と postMessage で通信するが、jsdom ではそれができないため偽物にする。
// コンストラクタ第 3 引数 capabilities（ホストが App に公開する機能: message / serverTools など）を記録し、
// テストで「どの機能が公開されたか」を確認できるようにしている。
vi.mock('@modelcontextprotocol/ext-apps/app-bridge', () => ({
  PostMessageTransport: class PostMessageTransport {},
  AppBridge: class AppBridge implements BridgeMock {
    connect = vi.fn().mockResolvedValue(undefined);
    close = vi.fn().mockResolvedValue(undefined);
    sendSandboxResourceReady = vi.fn().mockResolvedValue(undefined);
    sendToolInput = vi.fn().mockResolvedValue(undefined);
    sendToolResult = vi.fn().mockResolvedValue(undefined);
    teardownResource = vi.fn().mockResolvedValue(undefined);
    setHostContext = vi.fn();
    capabilities: unknown;
    constructor(_app: unknown, _info: unknown, capabilities?: unknown) {
      this.capabilities = capabilities;
      bridges.instances.push(this);
    }
  },
}));

// 【補足】Element.moveBefore()（iframe を再読込せずに DOM 内で移動する新しい API）は jsdom に無いので
// beforeEach で差し替える。元の定義を退避して afterEach で復元する。
// closeHarnesses は各テストで作ったハーネスの後片付け関数の一覧。
const moveBeforeDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'moveBefore',
);
const closeHarnesses: Array<() => Promise<void>> = [];

beforeEach(() => {
  vi.useFakeTimers();
  bridges.instances = [];
  // This shim verifies React lifecycle and host routing only. It cannot prove
  // that a browser preserves iframe realms or Workers during a native move.
  // このシムは React のライフサイクルとホストへの振り分けだけを検証する。ブラウザのネイティブな移動で
  // iframe の実行環境（realm）や Worker が保持されることまでは証明できない。
  Object.defineProperty(HTMLElement.prototype, 'moveBefore', {
    configurable: true,
    value(this: HTMLElement, node: Node, before: Node | null) {
      this.insertBefore(node, before);
    },
  });
});

afterEach(async () => {
  for (const close of closeHarnesses.splice(0)) await close();
  if (moveBeforeDescriptor) {
    Object.defineProperty(
      HTMLElement.prototype,
      'moveBefore',
      moveBeforeDescriptor,
    );
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, 'moveBefore');
  }
  vi.useRealTimers();
});

// 【補足】同梱 Generated UI カード（requiredFeature: 'generated-ui'）の表示データの既定値を作る。
function appDisplay(overrides: Partial<McpAppDisplay> = {}): McpAppDisplay {
  return {
    type: 'mcp_app',
    requiredFeature: 'generated-ui',
    serverName: 'qwen-code-generated-ui',
    resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
    html: '<main>Generated simulation</main>',
    toolArguments: { workers: 8 },
    toolResult: { content: [{ type: 'text', text: 'Simulation ready' }] },
    fallbackText: 'Simulation summary',
    ...overrides,
  };
}

// 【補足】テストで描画するカード 1 枚の指定。surface は表示面（メイン／分割ペインなど）の名前、
// visible はカード自体の折りたたみ、surfaceVisible は表示面全体の可視性、portal はポータル（Shadow DOM）内に描画するか。
interface Card {
  surface: string;
  toolId: string;
  display?: McpAppDisplay;
  readOnly?: boolean;
  visible?: boolean;
  surfaceVisible?: boolean;
  portal?: boolean;
}

// 【補足】render() に渡す設定。null を渡すと「そのコンテキストが無い」状態、undefined（省略）なら既定値を使う。
interface HarnessProps {
  cards?: Card[];
  source?: McpAppGeneratedUiOwnerSource | null;
  receipt?: McpAppGeneratedUi | null;
  messages?: McpAppMessages | null;
  tools?: ContextType<typeof McpAppToolsContext>;
  viewportKey?: string;
  surfaceVisible?: boolean;
  portalRoot?: HTMLElement | null;
}

// 【補足】テストハーネスを作る。strict=true なら <StrictMode> で包む（開発時の二重マウントを再現）。
// 主な戻り値:
// - render(props): コンテキスト群＋GeneratedUiRuntimeProvider＋McpApp のツリーを描画（act で同期化）
// - close(): アンマウントして後片付け
// - store(): StoreObserver 経由で取得したインスタンスストア
// - recover(): 所有者 ID を差し替え、以前に捕捉した所有者を「古い」状態にする（再接続の再現）
// - invalidate(reason): 所有者からの無効化イベント（セッション削除・ポリシー変更など）を発火
// - surface(name) / parking(): 表示面の要素／非表示の駐車場要素を取得
function setup(strict = false) {
  let ownerIdentity = {};
  const source: McpAppGeneratedUiOwnerSource = {
    scopeId: 'daemon-a',
    sessionId: 'session-a',
    clientId: 'client-a',
    workspaceCwd: '/workspace/a',
    eventEpoch: 'epoch-a',
    captureOwner: () => {
      const captured = ownerIdentity;
      return { isCurrent: () => ownerIdentity === captured };
    },
  };
  const receipt: McpAppGeneratedUi = {
    sessionId: source.sessionId,
    status: { version: 1, enabled: true },
  };
  const listeners = new Set<(event: McpAppGeneratedUiInvalidation) => void>();
  const owner: McpAppGeneratedUiOwner = {
    scopeId: source.scopeId,
    workspaceCwd: source.workspaceCwd,
    source,
    captureSessionDeletion: () => () => undefined,
    subscribeInvalidation: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    invalidate: (event) => {
      for (const listener of listeners) listener(event);
    },
  };
  const requestMessage = vi
    .fn<McpAppMessages['requestMessage']>()
    .mockResolvedValue({});
  const messages: McpAppMessages = {
    sessionId: source.sessionId,
    requestMessage,
  };
  const display = appDisplay();
  const defaultCards: Card[] = [{ surface: 'main', toolId: 'call-a', display }];
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  let closed = false;
  let store: ReturnType<typeof useGeneratedUiRetention>;
  function StoreObserver() {
    store = useGeneratedUiRetention();
    return null;
  }
  // 【補足】コンテキストの入れ子は実アプリの構成を模したもの（ホスト URL、セッション、Generated UI の受領情報、
  // 所有者、ツール、メッセージ、可視性、読み取り専用）。props の値が null なら undefined を Provider に渡し、
  // 「コンテキスト無し」の状態を作る。card.portal が true ならポータルルート（Shadow DOM 内）へ createPortal する。
  const render = async (props: HarnessProps = {}) => {
    const tree = (
      <I18nProvider language="en">
        <McpAppHostContext.Provider value="http://127.0.0.1:4170">
          <McpAppSessionContext.Provider value={source.sessionId}>
            <McpAppGeneratedUiContext.Provider
              value={
                props.receipt === null ? undefined : (props.receipt ?? receipt)
              }
            >
              <McpAppGeneratedUiOwnerContext.Provider
                value={{
                  ...owner,
                  source:
                    props.source === null
                      ? undefined
                      : (props.source ?? source),
                }}
              >
                <McpAppToolsContext.Provider value={props.tools}>
                  <McpAppMessagesContext.Provider
                    value={
                      props.messages === null
                        ? undefined
                        : (props.messages ?? messages)
                    }
                  >
                    <GeneratedUiRuntimeProvider>
                      <StoreObserver />
                      <section key={props.viewportKey ?? 'viewport'}>
                        {(props.cards ?? defaultCards).map((card) => {
                          const content = (
                            <McpAppVisibilityContext.Provider
                              key={card.surface}
                              value={
                                card.surfaceVisible ??
                                props.surfaceVisible ??
                                true
                              }
                            >
                              <article data-surface={card.surface}>
                                <McpAppReadOnlyContext.Provider
                                  value={card.readOnly ?? false}
                                >
                                  <McpApp
                                    display={card.display ?? display}
                                    toolId={card.toolId}
                                    visible={card.visible ?? true}
                                  />
                                </McpAppReadOnlyContext.Provider>
                              </article>
                            </McpAppVisibilityContext.Provider>
                          );
                          return card.portal && props.portalRoot
                            ? createPortal(
                                content,
                                props.portalRoot,
                                card.surface,
                              )
                            : content;
                        })}
                      </section>
                    </GeneratedUiRuntimeProvider>
                  </McpAppMessagesContext.Provider>
                </McpAppToolsContext.Provider>
              </McpAppGeneratedUiOwnerContext.Provider>
            </McpAppGeneratedUiContext.Provider>
          </McpAppSessionContext.Provider>
        </McpAppHostContext.Provider>
      </I18nProvider>
    );
    const content = (
      <WebShellPortalRootContext.Provider value={props.portalRoot ?? null}>
        {tree}
      </WebShellPortalRootContext.Provider>
    );
    await act(async () =>
      root.render(strict ? <StrictMode>{content}</StrictMode> : content),
    );
  };
  const close = async () => {
    if (closed) return;
    closed = true;
    await act(async () => root.unmount());
    container.remove();
  };
  closeHarnesses.push(close);
  return {
    source,
    receipt,
    display,
    container,
    requestMessage,
    listeners,
    render,
    close,
    store: () => {
      if (!store) throw new Error('Provider has not rendered');
      return store;
    },
    recover: () => {
      ownerIdentity = {};
    },
    invalidate: async (reason: McpAppGeneratedUiInvalidation['reason']) => {
      await act(async () =>
        owner.invalidate({
          scopeId: source.scopeId,
          sessionId: source.sessionId,
          reason,
        }),
      );
    },
    surface: (name = 'main') =>
      container.querySelector<HTMLElement>(`[data-surface="${name}"]`)!,
    parking: () =>
      container.querySelector<HTMLElement>('[data-generated-ui-parking]')!,
  };
}

// 【補足】close されていない（＝まだ生きている）AppBridge だけを返す。
function activeBridges() {
  return bridges.instances.filter(
    (bridge) => bridge.close.mock.calls.length === 0,
  );
}

// 【補足】iframe 側のサンドボックス準備完了と App の初期化完了を擬似的に発火させる。
// 初期化後にツール入力・ツール結果がそれぞれ 1 回だけ App に送られることも確認する
// （再利用時にこれが再送されないことを、各テストで sendToolInput の回数で検証している）。
async function initialize(bridge: BridgeMock) {
  await act(async () => {
    bridge.onsandboxready?.();
    bridge.oninitialized?.();
  });
  expect(bridge.sendToolInput).toHaveBeenCalledTimes(1);
  expect(bridge.sendToolResult).toHaveBeenCalledTimes(1);
}

// 【補足】App からホストへのメッセージ送信要求（ユーザー発言としてモデルに送る）を擬似的に行う。
// 権限があれば requestMessage が呼ばれて {} が、取り消されていれば { isError: true } が返る。
function message(bridge: BridgeMock) {
  expect(bridge.onmessage).toBeTypeOf('function');
  return bridge.onmessage!(
    {
      role: 'user',
      content: [{ type: 'text', text: 'Continue with 8 workers' }],
    },
    { signal: new AbortController().signal },
  );
}

// 【補足】Shadow DOM 内にポータルルートを作る（Web Shell をシャドウルートに埋め込んだ構成の再現）。
function createShadowPortal() {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });
  const portalRoot = document.createElement('div');
  shadow.appendChild(portalRoot);
  closeHarnesses.push(async () => host.remove());
  return { shadow, portalRoot };
}

describe('GeneratedUiRuntimeProvider lifecycle', () => {
  // 【補足】同じカード（同じツール ID）が 2 つの表示面にある場合、メインが非表示になると
  // iframe（同じ AppBridge）が可視の分割ペインへ移る。移動時に古いシグナルは中断されるが、App は作り直されず
  // ツール入力の再送もない。メインが戻れば iframe もメインへ戻る。
  it('hands a hidden surface to a visible surface for the same producer', async () => {
    const h = setup();
    const main = { surface: 'main', toolId: 'call-a' };
    const split = { surface: 'split', toolId: 'call-a' };
    await h.render({ cards: [main] });
    const bridge = activeBridges()[0];
    const frame = h.surface().querySelector('iframe');
    await initialize(bridge);
    expect(await message(bridge)).toEqual({});
    const oldSignal = h.requestMessage.mock.calls[0][0].signal;

    await h.render({ cards: [{ ...main, surfaceVisible: false }, split] });

    expect(oldSignal.aborted).toBe(true);
    expect(h.surface().querySelector('iframe')).toBeNull();
    expect(h.surface('split').querySelector('iframe')).toBe(frame);
    expect(activeBridges()).toEqual([bridge]);
    expect(await message(bridge)).toEqual({});
    await h.render({ cards: [main] });
    expect(h.surface().querySelector('iframe')).toBe(frame);
    expect(activeBridges()).toEqual([bridge]);
    expect(bridge.sendToolInput).toHaveBeenCalledTimes(1);
    expect(h.requestMessage).toHaveBeenCalledTimes(2);
  });

  // 【補足】最初の attach が「所有者が最新でない」で拒否されても、それを「解放済みカード」と扱って
  // 再オープンボタンを出してはいけない。所有者が最新になった次のレンダリングで普通に iframe が付くことを確認する。
  it('attaches a live card once a refused first attach becomes current', async () => {
    const h = setup();
    let current = false;
    const source: McpAppGeneratedUiOwnerSource = {
      scopeId: 'daemon-a',
      sessionId: 'session-a',
      clientId: 'client-a',
      workspaceCwd: '/workspace/a',
      eventEpoch: 'epoch-a',
      captureOwner: () => ({ isCurrent: () => current }),
    };
    // During a live turn the owner snapshot can be stale when the card first
    // renders; that refusal must not turn into a released card.
    // ライブのターン中は、カードの初回描画時点で所有者のスナップショットが古いことがある。
    // その拒否を「解放済みカード」に変えてはならない。
    await h.render({ source });
    expect(h.surface().querySelector('iframe')).toBeNull();
    current = true;
    await h.render({ source });
    expect(h.surface().querySelectorAll('iframe')).toHaveLength(1);
    expect(h.surface().textContent).not.toContain('Reopen interactive view');
  });

  // 【補足】moveBefore が無いブラウザでも初回表示はできる。ただし表示中のカードを別の場所へ移す
  // （viewportKey 変更で親要素が作り直される）と、iframe を安全に保てないため AppBridge を閉じ、
  // 「Reopen interactive view」ボタン（明示的な再オープン）を表示する。
  it('initializes without native moves but releases a populated runtime on relocation', async () => {
    Reflect.deleteProperty(HTMLElement.prototype, 'moveBefore');
    const h = setup(true);
    await h.render({ cards: [] });
    expect(bridges.instances).toHaveLength(0);

    await h.render();

    expect(h.surface().querySelectorAll('iframe')).toHaveLength(1);
    expect(activeBridges()).toHaveLength(1);
    const bridge = activeBridges()[0];
    await initialize(bridge);
    expect(await message(bridge)).toEqual({});
    expect(h.requestMessage).toHaveBeenCalledTimes(1);
    await h.render({ viewportKey: 'history-slice' });
    expect(h.surface().querySelector('iframe')).toBeNull();
    expect(h.surface().querySelector('button')?.textContent).toBe(
      'Reopen interactive view',
    );
    expect(bridge.close).toHaveBeenCalledTimes(1);
    expect(activeBridges()).toEqual([]);
  });

  // 【補足】StrictMode の二重マウント後も生きている AppBridge は 1 つだけ。プロバイダを閉じると
  // teardownResource（App への終了通知、タイムアウト 500ms）と close が呼ばれ、無効化リスナーとタイマーも残らない。
  it('leaves one live bridge after StrictMode replay and tears down on close', async () => {
    const h = setup(true);
    await h.render();
    expect(h.surface().querySelectorAll('iframe')).toHaveLength(1);
    expect(activeBridges()).toHaveLength(1);
    const bridge = activeBridges()[0];
    await initialize(bridge);
    expect(await message(bridge)).toEqual({});
    expect(h.requestMessage).toHaveBeenCalledTimes(1);
    expect(h.listeners.size).toBe(1);

    await h.close();

    expect(activeBridges()).toHaveLength(0);
    expect(bridge.teardownResource).toHaveBeenCalledExactlyOnceWith(
      {},
      { timeout: 500 },
    );
    for (const created of bridges.instances) {
      expect(created.close).toHaveBeenCalledTimes(1);
    }
    expect(h.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】カードが一時的にツリーから消えても、親要素が削除される前に iframe を駐車場（inert・aria-hidden で
  // 操作不可・読み上げ対象外）へ退避し、AppBridge は閉じない。駐車中のメッセージ送信は拒否される。
  // 再び描画されると同じ iframe が戻り、ツール入力・結果は再送されない。
  it('parks before ancestor removal and restores the same runtime on remount', async () => {
    const h = setup();
    await h.render();
    const bridge = activeBridges()[0];
    const frame = h.surface().querySelector('iframe')!;
    await initialize(bridge);
    expect(await message(bridge)).toEqual({});

    await h.render({ cards: [] });

    expect(h.parking().contains(frame)).toBe(true);
    expect(h.parking().hasAttribute('inert')).toBe(true);
    expect(h.parking().getAttribute('aria-hidden')).toBe('true');
    expect(bridge.close).not.toHaveBeenCalled();
    expect(await message(bridge)).toEqual({ isError: true });
    expect(h.requestMessage).toHaveBeenCalledTimes(1);
    await h.render({ viewportKey: 'history-slice' });

    expect(h.surface().querySelector('iframe')).toBe(frame);
    expect(activeBridges()).toEqual([bridge]);
    expect(bridge.sendToolInput).toHaveBeenCalledTimes(1);
    expect(bridge.sendToolResult).toHaveBeenCalledTimes(1);
    expect(await message(bridge)).toEqual({});
    expect(h.requestMessage).toHaveBeenCalledTimes(2);
  });

  // 【補足】Shadow DOM 内のポータルに描画されたカードは、同じシャドウルート内の駐車場に退避される
  // （メインの駐車場には行かない）。StrictMode でも、駐車中の再レンダリングでも、同じインスタンス・同じ iframe が保たれ、
  // 戻ったときには parkedAt が消え、新しいシグナルで要求できる。
  it('retains a populated shadow portal across parked rerenders and StrictMode remounts', async () => {
    const h = setup(true);
    const { shadow, portalRoot } = createShadowPortal();
    const card = { surface: 'shadow', toolId: 'call-a', portal: true };
    await h.render({ portalRoot, cards: [] });
    await h.render({ portalRoot, cards: [card] });
    const bridge = activeBridges()[0];
    const frame = portalRoot.querySelector('iframe')!;
    const entry = h.store().getEntries()[0];
    await initialize(bridge);
    expect(frame.getRootNode()).toBe(shadow);
    expect(entry.container.contains(frame)).toBe(true);
    expect(await message(bridge)).toEqual({});
    const previousSignal = h.requestMessage.mock.calls[0][0].signal;

    await h.render({ portalRoot, cards: [] });

    const parking = portalRoot.querySelector<HTMLElement>(
      '[data-generated-ui-parking]',
    )!;
    expect(parking.hidden).toBe(true);
    expect(parking.hasAttribute('inert')).toBe(true);
    expect(parking.getAttribute('aria-hidden')).toBe('true');
    expect(parking.contains(frame)).toBe(true);
    expect(entry.parkedAt).toBeDefined();
    expect(h.parking().contains(frame)).toBe(false);
    expect(previousSignal.aborted).toBe(true);
    expect(await message(bridge)).toEqual({ isError: true });
    expect(h.requestMessage).toHaveBeenCalledTimes(1);
    await h.render({ portalRoot, cards: [], viewportKey: 'history-slice' });
    expect(h.store().getEntries()).toEqual([entry]);
    expect(parking.contains(frame)).toBe(true);
    expect(bridge.close).not.toHaveBeenCalled();

    await h.render({ portalRoot, cards: [card], viewportKey: 'returned' });

    expect(portalRoot.querySelector('[data-surface="shadow"] iframe')).toBe(
      frame,
    );
    expect(h.store().getEntries()).toEqual([entry]);
    expect(entry.parkedAt).toBeUndefined();
    expect(activeBridges()).toEqual([bridge]);
    expect(await message(bridge)).toEqual({});
    expect(h.requestMessage.mock.calls[1][0].signal.aborted).toBe(false);
    expect(bridge.sendToolInput).toHaveBeenCalledTimes(1);
    expect(bridge.sendToolResult).toHaveBeenCalledTimes(1);
  });

  // 【補足】ポータルルート自体が無くなる（portalRoot: null）と、そのシャドウ駐車場にあったカードだけが
  // 'parking-removed' で破棄され、メイン駐車場のカードは残る。破棄されたカードは再表示時に再オープンボタンになる。
  it('removes only the parked shadow runtime when its portal parking host disappears', async () => {
    const h = setup();
    const { portalRoot } = createShadowPortal();
    const main = { surface: 'main', toolId: 'main' };
    const shadow = { surface: 'shadow', toolId: 'shadow', portal: true };
    await h.render({ portalRoot, cards: [main, shadow] });
    const [mainBridge, shadowBridge] = activeBridges();
    await initialize(mainBridge);
    await initialize(shadowBridge);
    const mainFrame = h.surface().querySelector('iframe');
    const shadowFrame = portalRoot.querySelector('iframe')!;
    const [mainEntry, shadowEntry] = h.store().getEntries();
    await h.render({ portalRoot, cards: [] });

    await h.render({ portalRoot: null, cards: [] });

    expect(h.store().getRecord(shadowEntry.key)?.reason).toBe(
      'parking-removed',
    );
    expect(shadowFrame.isConnected).toBe(false);
    expect(shadowBridge.close).toHaveBeenCalledTimes(1);
    expect(h.store().getEntries()).toEqual([mainEntry]);
    expect(h.parking().contains(mainFrame)).toBe(true);
    expect(mainBridge.close).not.toHaveBeenCalled();
    expect(portalRoot.querySelector('[data-generated-ui-parking]')).toBeNull();
    await h.render({ portalRoot, cards: [main, shadow] });
    expect(h.surface().querySelector('iframe')).toBe(mainFrame);
    expect(
      portalRoot.querySelector('[data-surface="shadow"] iframe'),
    ).toBeNull();
    expect(
      portalRoot.querySelector('[data-surface="shadow"] button'),
    ).not.toBeNull();
    expect(activeBridges()).toEqual([mainBridge]);
  });

  // 【補足】同じキーのカードが 2 箇所にあると、iframe は先に付いた 1 箇所だけ（重複側は何も出さない）。
  // 元の持ち主が消えた後、重複側には再オープンボタンが出て、押すと元の内容から作り直される（古い iframe は閉じる）。
  it('keeps an active key in one surface and allows reopening after its owner leaves', async () => {
    const h = setup();
    const main = { surface: 'main', toolId: 'call-a' };
    const duplicate = { surface: 'duplicate', toolId: 'call-a' };
    await h.render({ cards: [main, duplicate] });
    const bridge = activeBridges()[0];
    await initialize(bridge);
    const parkedFrame = h.surface().querySelector('iframe');
    expect(h.surface().querySelectorAll('iframe')).toHaveLength(1);
    expect(h.surface('duplicate').querySelector('iframe')).toBeNull();
    expect(h.surface('duplicate').querySelector('button')).toBeNull();
    expect(activeBridges()).toHaveLength(1);

    await h.render({ cards: [duplicate] });
    const reopen = h
      .surface('duplicate')
      .querySelector<HTMLButtonElement>('button');
    expect(reopen).not.toBeNull();
    await act(async () => reopen!.click());

    expect(h.surface('duplicate').querySelectorAll('iframe')).toHaveLength(1);
    expect(bridge.close).toHaveBeenCalledTimes(1);
    expect(h.surface('duplicate').querySelector('iframe')).not.toBe(
      parkedFrame,
    );
    expect(h.surface('duplicate').textContent).toContain(
      'Reopening starts from the original content',
    );
    expect(activeBridges()).toHaveLength(1);
    expect(await message(activeBridges()[0])).toEqual({});
    expect(h.requestMessage).toHaveBeenCalledTimes(1);
  });

  // 【補足】ツール ID が違えば別インスタンスとして両方保持される（入れ替えても再利用される）。
  // 一方、同じツール ID でも HTML が変わったら古い iframe を閉じ、再オープンボタン経由で新しい内容で作り直す。
  it('keeps separate tool keys and requires explicit reopen after a resource change', async () => {
    const h = setup();
    await h.render();
    const firstBridge = activeBridges()[0];
    const firstFrame = h.surface().querySelector('iframe');
    await initialize(firstBridge);
    await h.render({ cards: [{ surface: 'main', toolId: 'call-b' }] });
    const secondFrame = h.surface().querySelector('iframe');
    expect(secondFrame).not.toBe(firstFrame);
    expect(h.parking().contains(firstFrame)).toBe(true);
    expect(activeBridges()).toHaveLength(2);
    await h.render();
    expect(h.surface().querySelector('iframe')).toBe(firstFrame);
    expect(h.parking().contains(secondFrame)).toBe(true);

    const changed = appDisplay({ html: '<main>New simulation</main>' });
    await h.render({
      cards: [{ surface: 'main', toolId: 'call-a', display: changed }],
    });
    expect(h.surface().querySelector('iframe')).toBeNull();
    expect(firstBridge.close).toHaveBeenCalledTimes(1);
    const reopen = h.surface().querySelector<HTMLButtonElement>('button')!;
    await act(async () => reopen.click());
    const replacement = activeBridges().at(-1)!;
    await initialize(replacement);
    expect(h.surface().querySelectorAll('iframe')).toHaveLength(1);
    expect(h.surface().querySelector('iframe')).not.toBe(firstFrame);
    expect(replacement.sendSandboxResourceReady).toHaveBeenCalledWith(
      expect.objectContaining({ html: changed.html }),
    );
  });

  // 【補足】所有者からの無効化（例: 'policy'）で、カードは中断・破棄され、自動では再オープンしない
  // （再描画しても AppBridge は作られず、ボタンが出るだけ）。
  it('wires owner invalidation to disposal without automatically reopening', async () => {
    const h = setup();
    await h.render();
    const bridge = activeBridges()[0];
    await initialize(bridge);
    expect(await message(bridge)).toEqual({});
    const signal = h.requestMessage.mock.calls[0][0].signal;

    await h.invalidate('policy');

    expect(signal.aborted).toBe(true);
    expect(h.surface().querySelector('iframe')).toBeNull();
    expect(bridge.close).toHaveBeenCalledTimes(1);
    expect(bridge.onmessage).toBeUndefined();
    await h.render();
    expect(activeBridges()).toHaveLength(0);
    expect(h.surface().querySelector('button')).not.toBeNull();
    expect(h.requestMessage).toHaveBeenCalledTimes(1);
  });

  // 【補足】表示内容（HTML・CSP・権限・ツール引数・ツール結果）やイベントエポックのどれかが変わったら、
  // 保持していたインスタンスを再利用せず閉じ、再オープンボタンを出す（古い内容のまま動き続けないように）。
  it.each(['html', 'csp', 'permissions', 'arguments', 'result', 'epoch'])(
    'invalidates a memoized resource when %s changes',
    async (change) => {
      const h = setup();
      await h.render();
      const bridge = activeBridges()[0];
      const frame = h.surface().querySelector('iframe');
      await initialize(bridge);
      const updates: Record<string, Partial<McpAppDisplay>> = {
        html: { html: '<main>Changed</main>' },
        csp: { csp: { connectDomains: ['https://example.test'] } },
        permissions: {
          permissions: { clipboardWrite: {} } as McpAppDisplay['permissions'],
        },
        arguments: { toolArguments: { workers: 9 } },
        result: {
          toolResult: { content: [{ type: 'text', text: 'Changed' }] },
        },
      };
      await h.render({
        source:
          change === 'epoch'
            ? { ...h.source, eventEpoch: 'epoch-b' }
            : h.source,
        cards: [
          {
            surface: 'main',
            toolId: 'call-a',
            display:
              change === 'epoch' ? h.display : appDisplay(updates[change]),
          },
        ],
      });
      expect(bridge.close).toHaveBeenCalledTimes(1);
      expect(frame!.isConnected).toBe(false);
      expect(h.surface().querySelector('iframe')).toBeNull();
      expect(h.surface().querySelector('button')?.textContent).toBe(
        'Reopen interactive view',
      );
    },
  );

  // 【補足】プロバイダを閉じると、表示中・駐車中の両方の AppBridge が teardown / close され、
  // ハンドラも外れ、駐車の期限タイマーも残らない。
  it('cleans both an attached and a parked runtime when the provider closes', async () => {
    const h = setup();
    await h.render({
      cards: [
        { surface: 'main', toolId: 'call-a' },
        { surface: 'second', toolId: 'call-b' },
      ],
    });
    const initial = [...activeBridges()];
    expect(initial).toHaveLength(2);
    for (const bridge of initial) await initialize(bridge);
    await h.render();
    expect(h.parking().querySelectorAll('iframe')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);

    await h.close();

    for (const bridge of initial) {
      expect(bridge.teardownResource).toHaveBeenCalledTimes(1);
      expect(bridge.close).toHaveBeenCalledTimes(1);
      expect(bridge.onmessage).toBeUndefined();
    }
    expect(activeBridges()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('GeneratedUiRuntimeProvider eligibility and authority', () => {
  // 【補足】読み取り専用ペイン（他のクライアントの閲覧用など）では、普通の MCP App も Generated UI も
  // iframe を動かさず、保存済みのテキスト（fallbackText や structuredContent.summary）だけを表示する。
  // 書き込み可能な表示で動かした後に読み取り専用へ切り替えると、以前のツール呼び出しハンドラも拒否される。
  it.each(['ordinary', 'generated'] as const)(
    'shows the %s MCP result without running its card in a read-only pane',
    async (kind) => {
      const h = setup();
      const display =
        kind === 'ordinary'
          ? appDisplay({
              requiredFeature: undefined,
              serverName: 'demo',
              resourceUri: 'ui://demo/view.html',
              fallbackText: 'Saved tool output',
            })
          : appDisplay({
              toolResult: {
                content: [],
                structuredContent: {
                  title: 'Generated card',
                  summary: 'Saved card summary',
                },
              },
            });
      const callTool = vi.fn().mockResolvedValue({ content: [] });
      const tools = { sessionId: h.source.sessionId, callTool };
      const renderCard = (readOnly: boolean) =>
        h.render({
          cards: [{ surface: 'main', toolId: 'call-a', display, readOnly }],
          tools,
        });

      await renderCard(true);
      expect(h.surface().textContent).toContain(
        kind === 'ordinary' ? 'Saved tool output' : 'Saved card summary',
      );
      expect(h.surface().querySelector('iframe')).toBeNull();
      expect(bridges.instances).toHaveLength(0);
      expect(h.store().getEntries()).toEqual([]);

      await renderCard(false);
      const bridge = activeBridges()[0];
      await initialize(bridge);
      const runTool = bridge.oncalltool!;
      const params = { name: 'calculate', arguments: { workers: 8 } };
      const extra = { signal: new AbortController().signal };
      await expect(runTool(params, extra)).resolves.toEqual({ content: [] });

      await renderCard(true);
      expect(h.surface().querySelector('iframe')).toBeNull();
      await expect(runTool(params, extra)).rejects.toBeDefined();
      expect(callTool).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】同梱でない普通の MCP App（第三者サーバー）は保持（retention）の対象外。
  // Generated UI のスロットを使わず、ツリーから消えたら即 close される。
  it('keeps an ordinary MCP App outside retention and closes it on removal', async () => {
    const h = setup();
    await h.render({
      cards: [
        {
          surface: 'main',
          toolId: 'foreign-call',
          display: appDisplay({
            requiredFeature: undefined,
            serverName: 'foreign-server',
            resourceUri: 'ui://foreign/view.html',
          }),
        },
      ],
    });
    const bridge = activeBridges()[0];
    await initialize(bridge);
    expect(h.surface().querySelector('iframe')).not.toBeNull();
    expect(h.surface().querySelector('[data-generated-ui-slot]')).toBeNull();
    expect(h.store().getEntries()).toEqual([]);
    await h.render({ cards: [] });
    expect(bridge.close).toHaveBeenCalledTimes(1);
    expect(h.parking().querySelector('iframe')).toBeNull();
    expect(activeBridges()).toEqual([]);
  });

  // 【補足】駐車中（非表示）の App から届くサイズ変更は無視し、戻ったときに元の高さ（400px）を保つ。
  // 非表示中は高さ 0 などが報告され得るため、それで表示が潰れるのを防ぐ。
  it('ignores size changes while parked and keeps the previous height on return', async () => {
    const h = setup();
    await h.render();
    const bridge = activeBridges()[0];
    const frame = h.surface().querySelector('iframe')!;
    await initialize(bridge);
    await act(async () => bridge.onsizechange!({ height: 400 }));
    expect(frame.style.height).toBe('400px');
    await h.render({ cards: [] });
    for (const height of [0, 500]) {
      await act(async () => bridge.onsizechange!({ height }));
      expect(frame.style.height).toBe('400px');
    }
    await h.render();
    expect(h.surface().querySelector('iframe')).toBe(frame);
    expect(frame.style.height).toBe('400px');
  });

  // 【補足】ホストのメッセージ／ツール機能が無い、または別セッションのものなら、App に capabilities を公開せず
  // ハンドラも設定しない（他セッションの権限で App が動くのを防ぐ）。
  it.each(['missing', 'foreign'] as const)(
    'does not advertise message or tool capabilities for a %s host',
    async (hostKind) => {
      const h = setup();
      const requestMessage = vi.fn().mockResolvedValue({});
      const callTool = vi.fn().mockResolvedValue({ content: [] });
      await h.render({
        messages:
          hostKind === 'missing'
            ? null
            : { sessionId: 'other', requestMessage },
        tools:
          hostKind === 'missing' ? undefined : { sessionId: 'other', callTool },
      });
      expect(activeBridges()).toHaveLength(1);
      const bridge = activeBridges()[0];
      await initialize(bridge);

      expect(bridge.capabilities).not.toHaveProperty('message');
      expect(bridge.capabilities).not.toHaveProperty('serverTools');
      expect(bridge.onmessage).toBeUndefined();
      expect(bridge.oncalltool).toBeUndefined();
      expect(requestMessage).not.toHaveBeenCalled();
      expect(callTool).not.toHaveBeenCalled();
    },
  );

  // 【補足】ホスト側のメッセージ／ツール機能が同じセッションのものなら、capabilities に message / serverTools を公開し、
  // App からの要求を requestMessage / callTool（サーバー名・リソース URI 付き）に正しく振り分ける。
  it('advertises and routes matching host capabilities', async () => {
    const h = setup();
    const callTool = vi
      .fn()
      .mockResolvedValue({ content: [{ type: 'text', text: 'Calculated' }] });
    await h.render({ tools: { sessionId: h.source.sessionId, callTool } });
    const bridge = activeBridges()[0];
    await initialize(bridge);

    expect(bridge.capabilities).toMatchObject({
      message: { text: {} },
      serverTools: {},
    });
    expect(await message(bridge)).toEqual({});
    expect(h.requestMessage).toHaveBeenCalledTimes(1);
    expect(bridge.oncalltool).toBeTypeOf('function');
    expect(
      await bridge.oncalltool!(
        { name: 'calculate', arguments: { workers: 8 } },
        { signal: new AbortController().signal },
      ),
    ).toEqual({ content: [{ type: 'text', text: 'Calculated' }] });
    expect(callTool).toHaveBeenCalledExactlyOnceWith(
      {
        serverName: h.display.serverName,
        resourceUri: h.display.resourceUri,
        name: 'calculate',
        arguments: { workers: 8 },
      },
      expect.any(AbortSignal),
    );
  });

  // 【補足】表示中に公開機能（message / serverTools）が変わったら、App は初期化時の capabilities を前提に動いているため、
  // いったん閉じて明示的に再オープンさせる。機能が減った状態で開いたものは、機能が戻ったときもまた再オープンが必要。
  it.each(['message', 'serverTools'] as const)(
    'requires explicit reopening when a visible %s capability changes',
    async (capability) => {
      const h = setup();
      const tools = {
        sessionId: h.source.sessionId,
        callTool: vi.fn().mockResolvedValue({ content: [] }),
      };
      await h.render({ tools });
      const first = activeBridges()[0];
      await initialize(first);
      expect(first.capabilities).toHaveProperty(capability);
      expect(await message(first)).toEqual({});
      const signal = h.requestMessage.mock.calls[0][0].signal;

      await h.render({
        tools: capability === 'serverTools' ? undefined : tools,
        messages: capability === 'message' ? null : undefined,
      });

      expect(signal.aborted).toBe(true);
      expect(first.close).toHaveBeenCalledTimes(1);
      expect(h.surface().querySelector('iframe')).toBeNull();
      expect(activeBridges()).toHaveLength(0);
      await act(async () =>
        h.surface().querySelector<HTMLButtonElement>('button')!.click(),
      );
      const limited = activeBridges()[0];
      await initialize(limited);
      expect(limited.capabilities).not.toHaveProperty(capability);
      expect(
        capability === 'message' ? limited.onmessage : limited.oncalltool,
      ).toBeUndefined();

      await h.render({ tools });
      expect(limited.close).toHaveBeenCalledTimes(1);
      expect(h.surface().querySelector('iframe')).toBeNull();
      expect(activeBridges()).toHaveLength(0);
      await act(async () =>
        h.surface().querySelector<HTMLButtonElement>('button')!.click(),
      );
      const restored = activeBridges()[0];
      await initialize(restored);
      expect(restored.capabilities).toHaveProperty(capability);
      expect(await message(restored)).toEqual({});
      expect(h.requestMessage).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】所有者のセッションが一時的に別物になったら、保持中のカードは駐車して権限を取り消し、
  // その間は普通の McpApp（保持なし）で表示する。元のセッションに戻ると一時的な App は閉じ、元の iframe が戻る。
  it('parks a mounted card during an owner-session mismatch and restores it on return', async () => {
    const h = setup();
    await h.render();
    const bridge = activeBridges()[0];
    const frame = h.surface().querySelector('iframe');
    await initialize(bridge);
    expect(await message(bridge)).toEqual({});
    await h.render({
      source: { ...h.source, sessionId: 'session-b', clientId: 'client-b' },
      messages: null,
    });

    expect(h.parking().contains(frame)).toBe(true);
    expect(bridge.close).not.toHaveBeenCalled();
    expect(await message(bridge)).toEqual({ isError: true });
    expect(activeBridges()).toHaveLength(2);
    const ordinary = activeBridges().find((other) => other !== bridge)!;
    expect(h.surface().querySelector('[data-generated-ui-slot]')).toBeNull();
    expect(h.surface().querySelector('iframe')).not.toBeNull();
    await h.render();
    expect(ordinary.close).toHaveBeenCalledTimes(1);
    expect(h.surface().querySelector('iframe')).toBe(frame);
    expect(activeBridges()).toEqual([bridge]);
    expect(await message(bridge)).toEqual({});
    expect(h.requestMessage).toHaveBeenCalledTimes(2);
    expect(bridge.sendToolInput).toHaveBeenCalledTimes(1);
  });

  // 【補足】レコード上限（128 件）が満杯の状態を作り、保持ストアが使えない「フォールバック表示」を検証する:
  //   1. 新しいカードは自動では開かず、ボタンで明示的に開く（ストアには登録されない）
  //   2. 折りたたみ、内容の変更、エポックの変更、ツリーからの除去のいずれでも App は閉じられ、
  //      古いハンドラからの要求もエラーになる。再表示しても自動では開かず、再び明示的に開く必要がある
  // 保持できないカードが勝手に復活して古い権限で動くことを防ぐのが目的。
  it('requires a fresh explicit open for saturated fallback visibility, resource, epoch and mount changes', async () => {
    const h = setup();
    await h.render({ cards: [] });
    const store = h.store();
    const filler = document.createElement('div');
    h.container.appendChild(filler);
    await act(async () => {
      for (let index = 0; index < 128; index++) {
        const key = instanceKey(h.source, `released-${index}`, h.display);
        expect(
          store.attach({
            key,
            resourceKey: resourceKey(h.display, h.source.eventEpoch),
            display: h.display,
            source: h.source,
            receipt: h.receipt,
            baseUrl: 'http://127.0.0.1:4170',
            element: filler,
            token: {},
            visible: true,
            reset: () => {},
          }),
        ).toBeDefined();
        store.dispose(key, 'evicted');
      }
    });
    filler.remove();
    expect(bridges.instances).toHaveLength(0);

    await h.render();
    expect(h.surface().querySelector('iframe')).toBeNull();
    expect(activeBridges()).toHaveLength(0);
    const openFallback = async () => {
      const button = h.surface().querySelector<HTMLButtonElement>('button');
      expect(button).not.toBeNull();
      await act(async () => button!.click());
      expect(h.surface().querySelectorAll('iframe')).toHaveLength(1);
      expect(h.surface().querySelector('button')).toBeNull();
      expect(activeBridges()).toHaveLength(1);
      const bridge = activeBridges()[0];
      await initialize(bridge);
      expect(await message(bridge)).toEqual({});
      expect(store.getEntries()).toEqual([]);
      return bridge;
    };
    const first = await openFallback();
    expect(
      store.getRecord(instanceKey(h.source, 'call-a', h.display)),
    ).toBeUndefined();

    const beforeFold = h.requestMessage.mock.calls[0][0].signal;
    const beforeFoldMessage = first.onmessage!;
    await h.render({
      cards: [{ surface: 'main', toolId: 'call-a', visible: false }],
    });
    expect(beforeFold.aborted).toBe(true);
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(h.surface().querySelector('iframe')).toBeNull();
    expect(first.onmessage).toBeUndefined();
    expect(
      await beforeFoldMessage(
        { role: 'user', content: [{ type: 'text', text: 'Stale message' }] },
        { signal: new AbortController().signal },
      ),
    ).toEqual({ isError: true });
    expect(h.requestMessage).toHaveBeenCalledTimes(1);
    await h.render();
    expect(h.surface().querySelector('iframe')).toBeNull();
    const afterFold = await openFallback();

    const cards = [
      {
        surface: 'main',
        toolId: 'call-a',
        display: appDisplay({ html: '<main>Changed resource</main>' }),
      },
    ];
    await h.render({ cards });
    expect(afterFold.close).toHaveBeenCalledTimes(1);
    expect(h.surface().querySelector('iframe')).toBeNull();
    expect(activeBridges()).toHaveLength(0);
    await h.render();
    expect(h.surface().querySelector('iframe')).toBeNull();
    await h.render({ cards });
    const second = await openFallback();

    const source = { ...h.source, eventEpoch: 'epoch-b' };
    await h.render({ cards, source });
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(h.surface().querySelector('iframe')).toBeNull();
    expect(activeBridges()).toHaveLength(0);
    await h.render({ cards });
    expect(h.surface().querySelector('iframe')).toBeNull();
    await h.render({ cards, source });
    const third = await openFallback();

    await h.render({ cards: [], source });
    expect(third.close).toHaveBeenCalledTimes(1);
    expect(h.parking().querySelector('iframe')).toBeNull();
    await h.render({ cards, source });
    expect(h.surface().querySelector('iframe')).toBeNull();
    expect(activeBridges()).toHaveLength(0);
    await openFallback();
    expect(h.requestMessage).toHaveBeenCalledTimes(5);
  });

  // 【補足】所有者や受領情報が「中身は同じで別オブジェクト」として再レンダリングされても、
  // 処理中（レビュー待ち）のメッセージ送信を中断しない。参照の同一性ではなく内容で比較していることの確認。
  it('keeps a pending review during an equivalent owner and receipt rerender', async () => {
    const h = setup();
    let resolveRequest!: (result: { isError?: boolean }) => void;
    h.requestMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRequest = resolve;
        }),
    );
    await h.render();
    const bridge = activeBridges()[0];
    await initialize(bridge);
    const pending = message(bridge);
    const signal = h.requestMessage.mock.calls[0][0].signal;

    await h.render({
      source: { ...h.source },
      receipt: { ...h.receipt, status: { ...h.receipt.status } },
    });

    expect(signal.aborted).toBe(false);
    expect(activeBridges()).toEqual([bridge]);
    expect(bridge.sendToolInput).toHaveBeenCalledTimes(1);
    resolveRequest({});
    expect(await pending).toEqual({});
    expect(h.requestMessage).toHaveBeenCalledTimes(1);
  });

  // 【補足】イベントエポックが不明な場合は保持の仕組みを使わず、普通の McpApp として扱う
  // （消えたら閉じ、再表示時は新しい AppBridge を作る）。
  it('uses the ordinary McpApp lifecycle when the producer epoch is unavailable', async () => {
    const h = setup();
    const unknown = { ...h.source, eventEpoch: undefined };
    await h.render({ source: unknown });
    const bridge = activeBridges()[0];
    await initialize(bridge);
    expect(h.surface().querySelector('iframe')).not.toBeNull();
    expect(h.surface().querySelector('[data-generated-ui-slot]')).toBeNull();
    expect(await message(bridge)).toEqual({});

    await h.render({ source: unknown, cards: [] });

    expect(bridge.close).toHaveBeenCalledTimes(1);
    expect(h.parking().querySelector('iframe')).toBeNull();
    await h.render({ source: unknown });
    expect(activeBridges()).toHaveLength(1);
    expect(activeBridges()[0]).not.toBe(bridge);
    expect(h.requestMessage).toHaveBeenCalledTimes(1);
  });

  // 【補足】Generated UI の受領情報（receipt）が無くなると権限を取り消して iframe を退避し、
  // 受領情報が戻ると同じ iframe を新しいリース（中断されていないシグナル）で再表示する。
  it('revokes on a missing receipt and uses a fresh lease when the receipt returns', async () => {
    const h = setup();
    await h.render();
    const bridge = activeBridges()[0];
    const frame = h.surface().querySelector('iframe');
    await initialize(bridge);
    expect(await message(bridge)).toEqual({});
    const before = h.requestMessage.mock.calls[0][0].signal;

    await h.render({ receipt: null });

    expect(before.aborted).toBe(true);
    expect(h.surface().querySelector('iframe')).toBeNull();
    expect(await message(bridge)).toEqual({ isError: true });
    expect(h.requestMessage).toHaveBeenCalledTimes(1);
    await h.render({
      receipt: { ...h.receipt, status: { ...h.receipt.status } },
    });
    expect(h.surface().querySelector('iframe')).toBe(frame);
    expect(await message(bridge)).toEqual({});
    expect(h.requestMessage).toHaveBeenCalledTimes(2);
    expect(h.requestMessage.mock.calls[1][0].signal.aborted).toBe(false);
    expect(bridge.sendToolInput).toHaveBeenCalledTimes(1);
  });

  // 【補足】所有者ソースが無くなると、保持中のカードは駐車し、その間は一時的な普通の App で表示する。
  // ソースが戻ると一時的な App は閉じ、保持していた iframe が戻る。
  it('revokes a missing source and removes the temporary ordinary runtime on return', async () => {
    const h = setup();
    await h.render();
    const retained = activeBridges()[0];
    const frame = h.surface().querySelector('iframe');
    await initialize(retained);
    expect(await message(retained)).toEqual({});
    const oldSignal = h.requestMessage.mock.calls[0][0].signal;

    await h.render({ source: null });

    expect(oldSignal.aborted).toBe(true);
    expect(h.parking().contains(frame)).toBe(true);
    expect(await message(retained)).toEqual({ isError: true });
    const ordinary = activeBridges().find((bridge) => bridge !== retained)!;
    expect(ordinary).toBeDefined();
    await h.render();
    expect(ordinary.close).toHaveBeenCalledTimes(1);
    expect(h.surface().querySelector('iframe')).toBe(frame);
    expect(activeBridges()).toEqual([retained]);
    expect(await message(retained)).toEqual({});
    expect(h.requestMessage).toHaveBeenCalledTimes(2);
  });

  // 【補足】所有者が回復（recover）した後の再レンダリングでは、古い所有者の下で処理中だった要求は
  // 中断され結果もエラーになる。新しい要求は通常どおり処理され、App は作り直されない。
  it('updates recovered owners without keeping stale in-flight authority', async () => {
    const h = setup();
    let resolveRequest!: (result: { isError?: boolean }) => void;
    h.requestMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRequest = resolve;
        }),
    );
    await h.render();
    const bridge = activeBridges()[0];
    await initialize(bridge);
    const old = message(bridge);
    const oldSignal = h.requestMessage.mock.calls[0][0].signal;

    h.recover();
    await h.render({ source: { ...h.source } });

    expect(oldSignal.aborted).toBe(true);
    resolveRequest({});
    expect(await old).toEqual({ isError: true });
    expect(await message(bridge)).toEqual({});
    expect(h.requestMessage).toHaveBeenCalledTimes(2);
    expect(activeBridges()).toEqual([bridge]);
    expect(bridge.sendToolResult).toHaveBeenCalledTimes(1);
  });

  // 【補足】折りたたまれた（不可視の）カードは表示状態（view state）の読込を 'inactive' で拒否する。
  // 展開されると新しい AppBridge で開き直し、読込（value: 1, revision 5）と保存（baseRevision 5）ができる。
  // 再び折りたたむと読込は拒否され、展開すれば同じ App が戻る。
  it.each(['initially folded', 'folded before loading'])(
    'restores persistence after a card is %s',
    async (visibility) => {
      const h = setup();
      const cardId = 'gc_aaaaaaaaaaaaaaaaaaaaaa';
      const card = {
        surface: 'main',
        toolId: 'call-a',
        display: appDisplay({
          toolResult: { _meta: { 'qwen/generated-ui': { cardId } } },
        }),
      };
      const get = vi.fn().mockResolvedValue({ cardId, revision: 5, value: 1 });
      const set = vi.fn().mockResolvedValue({
        outcome: 'saved',
        cardId,
        revision: 6,
      });
      const tools = {
        sessionId: h.source.sessionId,
        callTool: vi.fn(),
        viewState: { get, set },
      };
      if (visibility === 'folded before loading')
        await h.render({ cards: [card], tools });
      await h.render({ cards: [{ ...card, visible: false }], tools });
      const folded = activeBridges()[0];
      await initialize(folded);
      await act(async () => {
        await expect(
          folded.fallbackRequestHandler!({ method: VIEW_STATE_LOAD }),
        ).rejects.toThrow('inactive');
      });
      expect(get).not.toHaveBeenCalled();

      await h.render({ cards: [card], tools });
      const opened = activeBridges()[0];
      expect(opened).not.toBe(folded);
      await initialize(opened);
      await act(async () => {
        await expect(
          opened.fallbackRequestHandler!({ method: VIEW_STATE_LOAD }),
        ).resolves.toEqual({ value: 1 });
        await opened.fallbackRequestHandler!({
          method: VIEW_STATE_SAVE,
          params: { value: 2 },
        });
      });
      expect(set).toHaveBeenCalledWith(cardId, { baseRevision: 5, value: 2 });

      await h.render({ cards: [{ ...card, visible: false }], tools });
      await expect(
        h.store().getEntries()[0].tools.viewState!.get(cardId),
      ).rejects.toThrow('inactive');
      await h.render({ cards: [card], tools });
      expect(activeBridges()).toEqual([opened]);
    },
  );

  // 【補足】カードの「リセット」ボタン（状態を null で消去）の完了時の挙動を検証する。消去が成功したら
  // App を作り直す（再マウント）が、そのタイミングがカード表示中・折りたたみ中・折りたたみ直し中のどれでも、
  // 最終的に新しい App が最新リビジョン（2）を読み、そこから保存できることを確認する。
  // Promise.withResolvers() は外から resolve できる Promise を作る標準 API（ES2024）。
  it.each(['visible', 'folded', 'folded and then folded again'])(
    'remounts after a successful clear that settles while %s',
    async (visibility) => {
      const h = setup();
      const cardId = 'gc_aaaaaaaaaaaaaaaaaaaaaa';
      const card = {
        surface: 'main',
        toolId: 'call-a',
        display: appDisplay({
          toolResult: { _meta: { 'qwen/generated-ui': { cardId } } },
        }),
      };
      const clearing = Promise.withResolvers<{
        outcome: 'saved';
        cardId: string;
        revision: number;
      }>();
      const get = vi.fn().mockResolvedValue({ cardId, revision: 1, value: 1 });
      const set = vi
        .fn()
        .mockReturnValueOnce(clearing.promise)
        .mockResolvedValue({ outcome: 'saved', cardId, revision: 3 });
      const tools = {
        sessionId: h.source.sessionId,
        callTool: vi.fn(),
        viewState: { get, set },
      };
      await h.render({ cards: [card], tools });
      const bridge = activeBridges()[0];
      await initialize(bridge);
      await act(async () => {
        await bridge.fallbackRequestHandler!({ method: VIEW_STATE_LOAD });
        h.surface().querySelector('button')!.click();
      });
      expect(set).toHaveBeenCalledExactlyOnceWith(cardId, {
        baseRevision: 1,
        value: null,
      });

      if (visibility !== 'visible')
        await h.render({ cards: [{ ...card, visible: false }], tools });
      expect(activeBridges()).toEqual([bridge]);
      get.mockResolvedValue({ cardId, revision: 2, value: null });
      await act(async () =>
        clearing.resolve({ outcome: 'saved', cardId, revision: 2 }),
      );
      if (visibility !== 'visible') {
        expect(activeBridges()).toEqual([bridge]);
        await h.render({ cards: [card], tools });
      }

      if (visibility === 'folded and then folded again') {
        const remounted = activeBridges()[0];
        expect(remounted).not.toBe(bridge);
        await h.render({ cards: [{ ...card, visible: false }], tools });
        await initialize(remounted);
        await act(async () => {
          await expect(
            remounted.fallbackRequestHandler!({ method: VIEW_STATE_LOAD }),
          ).rejects.toThrow('inactive');
        });
        await h.render({ cards: [card], tools });
        expect(activeBridges()[0]).not.toBe(remounted);
      }

      const reopened = activeBridges()[0];
      expect(reopened).not.toBe(bridge);
      await initialize(reopened);
      await act(async () => {
        await expect(
          reopened.fallbackRequestHandler!({ method: VIEW_STATE_LOAD }),
        ).resolves.toEqual({ value: null });
        await reopened.fallbackRequestHandler!({
          method: VIEW_STATE_SAVE,
          params: { value: 2 },
        });
      });
      expect(set).toHaveBeenCalledTimes(2);
      expect(set).toHaveBeenLastCalledWith(cardId, {
        baseRevision: 2,
        value: 2,
      });
    },
  );

  // 【補足】保存待ちの値（2）が残ったままカードが折りたたまれた場合:
  // - 所有者が同じなら、先行の書き込み完了後に保留中の値を送る（ユーザーの入力を失わない）
  // - 所有者が変わったなら、送らない（古い権限での書き込みを防ぐ）
  // どちらでも折りたたみ中の新しい保存要求は 'inactive' で拒否され、展開後のカードには保存失敗の表示が出る。
  it.each(['same owner', 'owner changed'])(
    'handles a queued save when the card folds with %s',
    async (ownership) => {
      const h = setup();
      const cardId = 'gc_aaaaaaaaaaaaaaaaaaaaaa';
      const card = {
        surface: 'main',
        toolId: 'call-a',
        display: appDisplay({
          toolResult: { _meta: { 'qwen/generated-ui': { cardId } } },
        }),
      };
      const first = Promise.withResolvers<{
        outcome: 'saved';
        cardId: string;
        revision: number;
      }>();
      const set = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValue({ outcome: 'saved', cardId, revision: 3 });
      const tools = {
        sessionId: h.source.sessionId,
        callTool: vi.fn(),
        viewState: {
          get: vi.fn().mockResolvedValue({ cardId, revision: 1, value: 0 }),
          set,
        },
      };
      await h.render({ cards: [card], tools });
      const bridge = activeBridges()[0];
      await initialize(bridge);
      const request = bridge.fallbackRequestHandler!;
      const save = (value: number) =>
        request({ method: VIEW_STATE_SAVE, params: { value } });
      await act(async () => {
        await request({ method: VIEW_STATE_LOAD });
        await save(1);
        await save(2);
      });
      expect(set).toHaveBeenCalledExactlyOnceWith(cardId, {
        baseRevision: 1,
        value: 1,
      });

      await h.render({ cards: [{ ...card, visible: false }], tools });
      if (ownership === 'owner changed') h.recover();
      await act(async () => {
        const hiddenRequest = save(99);
        first.resolve({ outcome: 'saved', cardId, revision: 2 });
        await expect(hiddenRequest).rejects.toThrow('inactive');
      });
      if (ownership === 'same owner') {
        expect(set).toHaveBeenCalledTimes(2);
        expect(set).toHaveBeenLastCalledWith(cardId, {
          baseRevision: 2,
          value: 2,
        });
      } else {
        expect(set).toHaveBeenCalledTimes(1);
      }
      await h.render({ cards: [card], tools });
      expect(
        h.surface().querySelector('[data-generated-ui-save="failed"]'),
      ).not.toBeNull();
    },
  );

  // 【補足】カードの折りたたみ・表示面の非表示のどちらでも、権限は取り消すが App は作り直さない。
  // 折りたたみ時は iframe はその場に残り、表示面が非表示のときは駐車場へ移る。可視に戻ると同じ App で再開する。
  it.each(['folded', 'hidden-surface'])(
    'revokes %s cards without remounting their runtime',
    async (visibility) => {
      const h = setup();
      await h.render();
      const bridge = activeBridges()[0];
      const frame = h.surface().querySelector('iframe');
      await initialize(bridge);
      expect(await message(bridge)).toEqual({});
      const oldSignal = h.requestMessage.mock.calls[0][0].signal;

      await h.render({
        cards: [
          {
            surface: 'main',
            toolId: 'call-a',
            visible: visibility !== 'folded',
          },
        ],
        surfaceVisible: visibility !== 'hidden-surface',
      });

      expect(oldSignal.aborted).toBe(true);
      expect(await message(bridge)).toEqual({ isError: true });
      expect(h.requestMessage).toHaveBeenCalledTimes(1);
      expect(
        (visibility === 'folded' ? h.surface() : h.parking()).querySelector(
          'iframe',
        ),
      ).toBe(frame);
      await h.render();
      expect(await message(bridge)).toEqual({});
      expect(h.requestMessage).toHaveBeenCalledTimes(2);
      expect(activeBridges()).toEqual([bridge]);
      expect(bridge.sendToolInput).toHaveBeenCalledTimes(1);
    },
  );
});
