// 【補足】このファイルの役割: 同梱 Generated UI（モデルが生成する MCP App カード）の iframe を
// 「保持（retention）」して使い回すための React 側の仕組み。
// - GeneratedUiRuntimeProvider: アプリ全体（App.tsx）を包み、GeneratedUiInstanceStore（instance-store.ts）を
//   1 つ持つ。保持中の各インスタンスを createPortal でそのインスタンスのコンテナ DOM に描画する。
//   カードが画面から外れてもコンテナを非表示の「駐車場（parking）」要素へ移すだけなので、
//   iframe はアンロードされず App の状態が残る。
// - GeneratedUiSlot: トランスクリプト内のカード位置に置かれるプレースホルダー。ストアに attach して
//   保持中のコンテナを自分の位置へ移し、使えない場合は要約と「再度開く」ボタンを出す。
// components/messages/McpApp.tsx の McpApp() が条件を満たすときに GeneratedUiSlot を使う。
// 【補足】React の Context は、Java でいう DI コンテナのスコープ付きインスタンスのように、
// 子孫コンポーネントへ値を受け渡す仕組み。
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  McpAppGeneratedUiContext,
  McpAppGeneratedUiOwnerContext,
  McpAppHostContext,
  McpAppMessagesContext,
  McpAppSessionContext,
  McpAppToolsContext,
} from '../mcpAppHostContext';
import {
  GeneratedUiSummary,
  McpAppRuntime,
  type McpAppDisplay,
} from '../components/messages/McpApp';
import { Button } from '../components/ui/button';
import { useI18n } from '../i18n';
import { useWebShellPortalRoot } from '../portalRoot';
import {
  GeneratedUiInstanceStore,
  instanceKey,
  resourceKey,
  type InstanceSlot,
} from './instance-store';

const InstanceStoreContext = createContext<
  GeneratedUiInstanceStore | undefined
>(undefined);

// 【補足】ストアを生成して Context で配り、駐車場要素と保持インスタンスの描画を担うプロバイダ。
// 主な処理:
// - setParking: 通常ツリー内の駐車場 <div> を store.parking に登録（inert 属性で操作・フォーカス不可にする）
// - setPortalParking: ポータルルート（ダイアログ等が描画される別ルート）側の駐車場を登録。
//   Shadow DOM などでルートノードが異なる場合でも、同じルートの駐車場へ移せるようにするため。
//   ref コールバックが再実行されたら前回の登録解除関数を呼ぶ。
// - useSyncExternalStore: React 外のストアの変更を購読し、保持エントリ一覧（スナップショット）を取得
// - 所有者（McpAppGeneratedUiOwnerContext）の無効化イベントを store.invalidate に接続
// - アンマウント時に store.clear() で全インスタンスを破棄
export function GeneratedUiRuntimeProvider({
  children,
}: {
  children: ReactNode;
}) {
  // 【補足】useState の初期化関数で一度だけ生成し、再レンダリングでも同じストアを保つ。
  const [store] = useState(() => new GeneratedUiInstanceStore());
  const portalRoot = useWebShellPortalRoot();
  const portalParkingCleanup = useRef<(() => void) | undefined>(undefined);
  const setParking = useCallback(
    (element: HTMLDivElement | null) => {
      element?.setAttribute('inert', '');
      store.parking = element ?? undefined;
    },
    [store],
  );
  const setPortalParking = useCallback(
    (element: HTMLDivElement | null) => {
      portalParkingCleanup.current?.();
      portalParkingCleanup.current = undefined;
      if (element) {
        element.setAttribute('inert', '');
        portalParkingCleanup.current = store.registerParking(element);
      }
    },
    [store],
  );
  const owner = useContext(McpAppGeneratedUiOwnerContext);
  const subscribeInvalidation = owner?.subscribeInvalidation;
  const entries = useSyncExternalStore(
    store.subscribe,
    store.getEntries,
    store.getEntries,
  );
  useLayoutEffect(
    () => subscribeInvalidation?.(store.invalidate),
    [store, subscribeInvalidation],
  );
  useLayoutEffect(() => () => store.clear(), [store]);
  // 【補足】描画内容: 子要素、非表示の駐車場 2 つ（通常ツリーとポータルルート）、そして保持中の各エントリ。
  // 各エントリは entry.container（カード位置または駐車場にある DOM）へポータル描画され、
  // ホスト URL・セッション ID・ツール／メッセージ機能を Context で McpAppRuntime に渡す。
  // canCallTool / canMessage が false なら undefined を渡して機能を無効化する。
  // createPortal の第 3 引数 String(entry.id) は key で、id が変わるとランタイムが作り直される（再読み込み）。
  return (
    <InstanceStoreContext.Provider value={store}>
      {children}
      <div
        hidden
        aria-hidden="true"
        data-generated-ui-parking
        ref={setParking}
      />
      {portalRoot &&
        createPortal(
          <div
            hidden
            aria-hidden="true"
            data-generated-ui-parking
            ref={setPortalParking}
          />,
          portalRoot,
        )}
      {entries.map((entry) =>
        createPortal(
          <McpAppHostContext.Provider value={entry.baseUrl}>
            <McpAppSessionContext.Provider value={entry.sessionId}>
              <McpAppToolsContext.Provider
                value={entry.canCallTool ? entry.tools : undefined}
              >
                <McpAppMessagesContext.Provider
                  value={entry.canMessage ? entry.messages : undefined}
                >
                  <McpAppRuntime
                    display={entry.display}
                    retained={entry.runtime}
                  />
                </McpAppMessagesContext.Provider>
              </McpAppToolsContext.Provider>
            </McpAppSessionContext.Provider>
          </McpAppHostContext.Provider>,
          entry.container,
          String(entry.id),
        ),
      )}
    </InstanceStoreContext.Provider>
  );
}

// 【補足】保持ストアを取得するフック。プロバイダの外では undefined を返すので、
// McpApp() はこれで「保持機構が使えるか」を判定する。
export function useGeneratedUiRetention() {
  return useContext(InstanceStoreContext);
}

// 【補足】トランスクリプト内でカードを表示する位置に置かれるスロット。
// 状態の意味:
// - key: インスタンスを一意に識別するキー（スコープ・ワークスペース・セッション・ツール ID・リソース）
// - resource: 表示内容と利用可能な機能のキー。変わると既存インスタンスは破棄して作り直す
// - token: このスロット固有のオブジェクト（同一性で所有者を判定）。他スロットが保持中なら「別の場所で開いている」
// - ordinary: 保持に失敗したとき（上限超過など）に、保持なしの通常 McpAppRuntime で表示するための状態
// - open(): 「再度開く」ボタンの処理。既存の解放済みインスタンスを 'reset' で破棄し、明示的（explicit）に attach する
export function GeneratedUiSlot({
  display,
  toolId,
  visible,
}: {
  display: McpAppDisplay;
  toolId: string;
  visible: boolean;
}) {
  const store = useContext(InstanceStoreContext)!;
  const { t } = useI18n();
  const source = useContext(McpAppGeneratedUiOwnerContext)?.source;
  const receipt = useContext(McpAppGeneratedUiContext);
  const sessionId = useContext(McpAppSessionContext);
  const baseUrl = useContext(McpAppHostContext);
  const tools = useContext(McpAppToolsContext);
  const messages = useContext(McpAppMessagesContext);
  const element = useRef<HTMLDivElement>(null);
  const token = useRef({}).current;
  const [ordinary, setOrdinary] = useState<{
    key: string;
    resourceKey: string;
  }>();
  useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion);
  const key = useMemo(
    () =>
      source && source.sessionId === sessionId
        ? instanceKey(source, toolId, display)
        : '',
    [source, sessionId, toolId, display],
  );
  const toolsMatch = !!sessionId && tools?.sessionId === sessionId;
  const messagesMatch = !!sessionId && messages?.sessionId === sessionId;
  const viewStateMatch = toolsMatch && !!tools?.viewState;
  const resource = useMemo(
    () =>
      resourceKey(display, source?.eventEpoch, {
        tools: toolsMatch,
        messages: messagesMatch,
        ...(viewStateMatch ? { viewState: true } : {}),
      }),
    [display, source?.eventEpoch, toolsMatch, messagesMatch, viewStateMatch],
  );
  const ordinaryActive =
    visible && ordinary?.key === key && ordinary.resourceKey === resource;
  useLayoutEffect(() => {
    if (ordinary && !ordinaryActive) setOrdinary(undefined);
  }, [ordinary, ordinaryActive]);
  // 【補足】input には毎レンダリングで最新のスロット情報を入れる（ref なので再描画は起こさない）。
  // 必要な情報（所有者ソース・受領情報 receipt・ベース URL・key）が揃い、セッションが一致する時だけ値を持つ。
  const input = useRef<InstanceSlot | undefined>(undefined);
  const open = () => {
    const slot = input.current;
    if (
      !slot ||
      !slot.element.isConnected ||
      !slot.source.captureOwner().isCurrent()
    )
      return;
    const previous = store.getRecord(slot.key)?.entry;
    if (previous?.token && previous.token !== slot.token) return;
    if (previous) store.dispose(slot.key, 'reset');
    if (!store.attach(slot, true))
      setOrdinary({ key: slot.key, resourceKey: slot.resourceKey });
  };
  input.current =
    source && receipt && baseUrl && key && receipt.sessionId === sessionId
      ? {
          source,
          receipt,
          baseUrl,
          tools,
          messages,
          key,
          resourceKey: resource,
          display,
          element: element.current!,
          token,
          visible,
          reset: open,
        }
      : undefined;
  // 【補足】key / resource が変わったとき（およびマウント時）に attach し、クリーンアップで release する。
  // release されたインスタンスは駐車場へ移され、一定時間（PARKED_INSTANCE_TTL）内に再 attach されれば復帰する。
  useLayoutEffect(() => {
    const slot = input.current;
    if (slot && element.current) {
      slot.element = element.current;
      if (!ordinaryActive) store.attach(slot);
    }
    return () => store.release(key, token);
  }, [store, key, resource, ordinaryActive, token]);
  useLayoutEffect(() => {
    const slot = input.current;
    if (slot && element.current) {
      slot.element = element.current;
      // The first attach can be refused while the owner snapshot is stale,
      // which happens during a live turn. Retry until the card first attaches;
      // a card whose instance was later released still needs an explicit open.
      // 最初の attach は所有者のスナップショットが古いあいだ拒否されることがあり、これはライブのターン中に起こる。
      // カードが最初に attach できるまで再試行する。いったん attach された後に解放されたインスタンスは、
      // 明示的に開き直す必要がある。
      // 【補足】依存配列の無い useLayoutEffect なので毎レンダリング後に実行される。レコードがあれば
      // update() で可視性やホスト情報（リース）だけを更新する。
      if (!ordinaryActive && !store.getRecord(slot.key)) store.attach(slot);
      else store.update(slot);
    }
  });
  const entry = store.getRecord(key)?.entry;
  const elsewhere = !!entry?.token && entry.token !== token;
  const attached = entry?.token === token;
  // 【補足】表示は 3 通り:
  // 1. ordinary 表示中 → 「再度開いた」旨の注記 + 保持なしの McpAppRuntime
  // 2. このスロットに attach されていない → 要約 + 注記（別の場所で開いている／再度開けます）+ 再度開くボタン
  // 3. attach 済み → 何も描かない（保持コンテナがこの <div> の中へ移され、プロバイダがポータル描画する）
  return (
    <div ref={element} data-generated-ui-slot>
      {ordinaryActive && key ? (
        <>
          <p className="p-3 text-sm text-muted-foreground">
            {t('mcpApp.generatedUi.reopenNotice')}
          </p>
          <McpAppRuntime display={display} />
        </>
      ) : !attached ? (
        <div className="p-3 text-sm text-muted-foreground">
          <div className="whitespace-pre-wrap">
            <GeneratedUiSummary display={display} />
          </div>
          <p>
            {t(
              elsewhere
                ? 'mcpApp.generatedUi.openElsewhere'
                : 'mcpApp.generatedUi.reopenNotice',
            )}
          </p>
          {!elsewhere && (
            <Button
              variant="outline"
              size="sm"
              onClick={open}
              disabled={!input.current}
            >
              {t('mcpApp.generatedUi.reopen')}
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}
