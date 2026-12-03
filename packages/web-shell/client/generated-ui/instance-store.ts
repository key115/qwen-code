// 【補足】このファイルの役割: 同梱 Generated UI（MCP App カード）の iframe インスタンスを保持・再利用する
// React 非依存のストア（GeneratedUiInstanceStore）と、そのキー生成関数を定義する。
// generated-ui/GeneratedUiRuntimeProvider.tsx がストアを 1 つ生成し、GeneratedUiSlot から
// attach / update / release を呼ぶ。主な概念:
// - インスタンス（entry）: 1 枚のカードに対応する DOM コンテナと、その中で動くランタイムへの制御。
// - スロット（slot）: トランスクリプト上の表示位置。token（オブジェクトの同一性）で「今の持ち主」を表す。
// - リース（lease）: 「このカードは今、ツール呼び出し・メッセージ送信・状態保存をしてよい」という許可。
//   所有者（owner）が最新・カードが可視・セッション一致などの条件を満たす間だけ有効で、
//   失効時は AbortController で進行中の要求を中断する。世代番号（generation）で古いリースを判別する。
// - 駐車（park）: スロットから外れたインスタンスを非表示の駐車場要素へ移して iframe を生かしておくこと。
//   TTL（15 分）または最大数（4 件）を超えると破棄（dispose）される。
// - レコード（record）: キーごとに「破棄済みか・理由は何か」も含めて記録する。最大 128 件。
import type { ContextType } from 'react';
import type { McpAppDisplay } from '../components/messages/McpApp';
import type {
  McpAppGeneratedUi,
  McpAppGeneratedUiInvalidation,
  McpAppGeneratedUiOwnerSource,
  McpAppMessages,
  McpAppToolsContext,
} from '../mcpAppHostContext';

export const MAX_PARKED_INSTANCES = 4;
export const PARKED_INSTANCE_TTL = 15 * 60_000;
export const MAX_INSTANCE_RECORDS = 128;

// 【補足】McpAppToolsContext が保持する値の型から undefined/null を除いた型。
// `ContextType<typeof X>` は Context X の値の型を取り出す TypeScript の型演算。
type ToolHost = NonNullable<ContextType<typeof McpAppToolsContext>>;

// 【補足】カードを表示しているホスト側の情報（所有者ソース、受領情報、ツール／メッセージ機能、デーモン URL）。
export interface InstanceHost {
  source: McpAppGeneratedUiOwnerSource;
  receipt: McpAppGeneratedUi;
  tools?: ToolHost;
  messages?: McpAppMessages;
  baseUrl: string;
}

// 【補足】GeneratedUiSlot が attach 時に渡すスロット情報。element はカード位置の DOM、
// token はスロット固有の識別オブジェクト、reset はカードを作り直す（「再度開く」と同じ）処理。
export interface InstanceSlot extends InstanceHost {
  key: string;
  resourceKey: string;
  display: McpAppDisplay;
  element: HTMLElement;
  token: object;
  visible: boolean;
  reset(): void;
}

// 【補足】リース（利用許可）。controller.abort() で、このリースの下で発行された要求を一斉に中断できる。
interface Lease {
  generation: number;
  controller: AbortController;
  owner: ReturnType<McpAppGeneratedUiOwnerSource['captureOwner']>;
  host: InstanceHost;
  reset(): void;
}

// 【補足】保持中の 1 インスタンス。主なフィールド:
// - id: 描画キー。変わるとランタイムが再マウント（再読み込み）される
// - container: iframe を含む DOM コンテナ。カード位置と駐車場の間を移動する
// - token: 現在 attach しているスロットの token（undefined なら駐車中/未所有）
// - reloadOnGrant: 次にリースを付与したときに再読み込みすべきかのフラグ
// - parkedAt / timer: 駐車した時刻と TTL 経過で破棄するタイマー
// - tools / messages / runtime: ランタイム（McpAppRuntime）に渡す、リースを検査するラッパー
export interface GeneratedUiInstance {
  id: number;
  key: string;
  scopeId: string;
  sessionId: string;
  resourceKey: string;
  display: McpAppDisplay;
  baseUrl: string;
  container: HTMLDivElement;
  canCallTool: boolean;
  canMessage: boolean;
  token?: object;
  lease?: Lease;
  reloadOnGrant?: boolean;
  leaseGeneration?: number;
  parkedAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  tools: ToolHost;
  messages: McpAppMessages;
  runtime: {
    reopened: boolean;
    getSignal(): AbortSignal;
    isVisible(): boolean;
    reset(clear?: () => Promise<boolean>): void;
  };
}

interface InstanceRecord {
  scopeId: string;
  sessionId: string;
  entry?: GeneratedUiInstance;
  reason?: string;
}

// 【補足】レコード: entry が undefined のときは破棄済みで、reason にその理由（'expired' など）が残る。
// 破棄済みレコードが残っていると、非明示的な attach では再生成されない（ユーザーの「再度開く」が必要）。

// 【補足】インスタンスを識別するキー。スコープ・ワークスペース・セッション・ツール ID・
// MCP サーバー名・リソース URI の組を JSON 文字列化して 1 つの文字列キーにする。
export function instanceKey(
  source: McpAppGeneratedUiOwnerSource,
  toolId: string,
  display: McpAppDisplay,
) {
  return JSON.stringify([
    source.scopeId,
    source.workspaceCwd,
    source.sessionId,
    toolId,
    display.serverName,
    display.resourceUri,
  ]);
}

// 【補足】表示内容（HTML・CSP・権限・ツール引数/結果など）、イベントエポック、利用可能機能をまとめたキー。
// これが変わったら既存インスタンスは使い回せない（attach で 'expired-or-changed' として破棄）。
// JSON.stringify の第 2 引数（replacer）でオブジェクトのキーをソートし、キー順の違いで
// 別キーにならないよう正規化している（配列はそのまま）。
export function resourceKey(
  display: McpAppDisplay,
  eventEpoch?: string,
  capabilities?: { tools: boolean; messages: boolean; viewState?: boolean },
) {
  return JSON.stringify(
    [
      display.requiredFeature,
      display.serverName,
      display.resourceUri,
      display.html,
      display.csp,
      display.permissions,
      display.toolArguments,
      display.toolResult,
      eventEpoch,
      capabilities,
    ],
    (_key, value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        return value;
      return Object.fromEntries(
        Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
      );
    },
  );
}

// 【補足】コンテナを target の子の末尾へ移す。移動できたら true。
// 通常の appendChild で iframe を移動すると iframe が再読み込みされ App の状態が失われるため、
// 状態を保ったまま移動できる新しい DOM API `moveBefore` を使う。使えない環境・両者が同じ
// ルートノード（document や同一 Shadow Root）に無い場合は false を返し、呼び出し側が破棄する。
function move(container: HTMLElement, target: HTMLElement) {
  const parent = target as HTMLElement & {
    moveBefore?: (node: Node, before: Node | null) => void;
  };
  if (
    !container.isConnected ||
    !target.isConnected ||
    container.getRootNode() !== target.getRootNode()
  )
    return false;
  // StrictMode can release a new slot before its portal first renders. Moving
  // that empty container cannot reset a frame; live Runtime DOM always needs
  // the native state-preserving operation below.
  // StrictMode では、新しいスロットがポータルの初回描画より前に release されることがある。
  // その空のコンテナを移動してもフレームがリセットされることはない。中身のあるライブなランタイム DOM は、
  // 常に下のネイティブな状態保持の操作（moveBefore）が必要。
  if (!container.hasChildNodes()) {
    target.appendChild(container);
    return true;
  }
  if (!parent.moveBefore) return false;
  try {
    parent.moveBefore(container, null);
    return true;
  } catch {
    return false;
  }
}

// 【補足】保持インスタンスのストア。React の useSyncExternalStore で購読できるよう、
// subscribe / getVersion / getEntries をアロー関数のプロパティ（this が固定される）として公開する。
// 変更時は changed() でスナップショット配列を作り直し、version を進めてリスナーに通知する。
export class GeneratedUiInstanceStore {
  private records = new Map<string, InstanceRecord>();
  private listeners = new Set<() => void>();
  private version = 0;
  private generation = 0;
  private snapshot: GeneratedUiInstance[] = [];
  // 【補足】リースが無いときに getSignal() が返す「最初から中断済み」のシグナル。
  private revoked = AbortSignal.abort();
  private parkingHosts = new Set<HTMLElement>();
  parking?: HTMLElement;

  // 【補足】追加の駐車場要素（ポータルルート側）を登録する。戻り値の関数で登録解除し、
  // その要素に駐車中だったインスタンスは 'parking-removed' として破棄する。
  registerParking(element: HTMLElement) {
    this.parkingHosts.add(element);
    return () => {
      this.parkingHosts.delete(element);
      for (const [key, { entry }] of this.records) {
        if (
          entry?.parkedAt !== undefined &&
          entry.container.parentElement === element
        )
          this.dispose(key, 'parking-removed');
      }
    };
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getVersion = () => this.version;
  getEntries = () => this.snapshot;
  getRecord = (key: string) => this.records.get(key);

  private changed() {
    this.snapshot = [...this.records.values()].flatMap(({ entry }) =>
      entry ? [entry] : [],
    );
    this.version++;
    for (const listener of this.listeners) listener();
  }

  // 【補足】リースが「今も有効か」を判定する。条件: エントリの現在のリースと同一かつ同世代、
  // ストアに登録中のエントリ、スロットに所有されている（token あり）、中断されていない、
  // 所有者が最新、受領情報のセッションが一致、Generated UI の状態が version 1 かつ有効。
  // 戻り値の型 `lease is Lease` は型ガード（type guard）で、true のとき呼び出し側で lease が Lease 型に絞り込まれる。
  private current(
    entry: GeneratedUiInstance,
    lease = entry.lease,
  ): lease is Lease {
    return (
      !!lease &&
      entry.lease === lease &&
      entry.leaseGeneration === lease.generation &&
      this.records.get(entry.key)?.entry === entry &&
      !!entry.token &&
      !lease.controller.signal.aborted &&
      lease.owner.isCurrent() &&
      lease.host.receipt.sessionId === entry.sessionId &&
      lease.host.receipt.status.version === 1 &&
      lease.host.receipt.status.enabled
    );
  }

  // 【補足】リースを取り消す。世代番号を進めて古いリースを無効化し、進行中の要求を中断（abort）する。
  private revoke(entry: GeneratedUiInstance) {
    const lease = entry.lease;
    entry.lease = undefined;
    entry.leaseGeneration = ++this.generation;
    lease?.controller.abort();
  }

  // 【補足】スロットにリースを付与する。
  // 1. スロットが非表示ならリースを取り消して終わり（見えないカードには操作させない）
  // 2. 既存リースが有効で同じクライアントなら、ホスト情報だけ差し替えて継続
  // 3. それ以外は取り消してから、所有者が最新の場合のみ新しいリースを発行
  // 4. reloadOnGrant が立っていれば id を変えて再読み込みさせる（起動時の状態読込をやり直すため）
  private grant(entry: GeneratedUiInstance, slot: InstanceSlot) {
    if (!slot.visible) {
      this.revoke(entry);
      return;
    }
    const existing = entry.lease;
    if (
      this.current(entry, existing) &&
      existing.host.source.clientId === slot.source.clientId
    ) {
      existing.host = slot;
      existing.reset = slot.reset;
      return;
    }
    this.revoke(entry);
    const owner = slot.source.captureOwner();
    if (!owner.isCurrent()) return;
    entry.lease = {
      generation: ++this.generation,
      controller: new AbortController(),
      owner,
      host: slot,
      reset: slot.reset,
    };
    entry.leaseGeneration = entry.lease.generation;
    if (entry.reloadOnGrant) {
      entry.reloadOnGrant = false;
      entry.id = ++this.generation;
      this.changed();
    }
  }

  // 【補足】スロットにインスタンスを結び付ける。成功時はエントリ、失敗時は undefined を返す。
  // 手順:
  // 1. 別スロットが所有中なら拒否
  // 2. リソースキーが変わった／駐車 TTL を過ぎたエントリは破棄
  // 3. スロットが DOM 未接続・エポック無し・所有者が古い・セッション不一致・機能無効なら破棄して拒否
  // 4. エントリが無ければ新規作成。ただし破棄済みレコードがある場合は explicit（ユーザー操作）時のみ、
  //    レコード数が上限（MAX_INSTANCE_RECORDS）なら作成しない
  // 5. 既存エントリが駐車中ならコンテナをスロット位置へ移す（失敗したら破棄）
  // 6. 駐車状態を解除し、token を設定してリースを付与、必要なら変更を通知
  // explicit: 「再度開く」ボタンからの呼び出しかどうか（runtime.reopened にも反映される）
  attach(
    slot: InstanceSlot,
    explicit = false,
  ): GeneratedUiInstance | undefined {
    let record = this.records.get(slot.key);
    let entry = record?.entry;
    if (entry?.token && entry.token !== slot.token) return undefined;
    if (
      entry &&
      (entry.resourceKey !== slot.resourceKey ||
        (entry.parkedAt !== undefined &&
          Date.now() - entry.parkedAt >= PARKED_INSTANCE_TTL))
    ) {
      this.dispose(slot.key, 'expired-or-changed');
      entry = undefined;
    }
    if (
      !slot.element.isConnected ||
      !slot.source.eventEpoch ||
      !slot.source.captureOwner().isCurrent() ||
      slot.receipt.sessionId !== slot.source.sessionId ||
      slot.receipt.status.version !== 1 ||
      !slot.receipt.status.enabled
    ) {
      if (entry) this.dispose(slot.key, 'unavailable');
      return undefined;
    }
    if (!entry) {
      if (
        (!explicit && record) ||
        (!record && this.records.size >= MAX_INSTANCE_RECORDS)
      )
        return undefined;
      const container = document.createElement('div');
      slot.element.appendChild(container);
      entry = {
        id: ++this.generation,
        key: slot.key,
        scopeId: slot.source.scopeId,
        sessionId: slot.source.sessionId,
        resourceKey: slot.resourceKey,
        display: slot.display,
        baseUrl: slot.baseUrl,
        container,
        canCallTool: slot.tools?.sessionId === slot.source.sessionId,
        canMessage: slot.messages?.sessionId === slot.source.sessionId,
        tools: undefined!,
        messages: undefined!,
        runtime: undefined!,
      };
      // 【補足】tools / messages / runtime は循環参照（クロージャ内で instance を参照）のため、
      // いったん `undefined!` で仮置きしてから下で代入している。
      // ツール呼び出しは、呼び出し時と完了時の両方でリースが有効かを確認し、リース中断シグナルと
      // App 側のシグナルを AbortSignal.any で合成して、どちらが中断しても止まるようにする。
      const instance = entry;
      let viewStateReadFrame: number | undefined;
      entry.tools = {
        sessionId: entry.sessionId,
        callTool: async (request, signal) => {
          const lease = instance.lease;
          if (
            !this.current(instance, lease) ||
            !lease.host.tools ||
            lease.host.tools.sessionId !== instance.sessionId
          )
            throw new Error('Generated UI is inactive');
          const result = await lease.host.tools.callTool(
            request,
            AbortSignal.any([signal, lease.controller.signal]),
          );
          if (!this.current(instance, lease))
            throw new Error('Generated UI owner changed');
          return result;
        },
        ...(slot.tools?.viewState
          ? {
              viewState: {
                get: async (cardId) => {
                  // The App reads only once at startup. Retry with a new frame
                  // if that read happened while the card had no active lease.
                  // App は起動時に 1 回だけ状態を読む。その読み込みがカードに有効なリースが無いときに
                  // 起きた場合は、新しいフレームで再試行する（reloadOnGrant を立て、次のリース付与で再読み込み）。
                  if (this.current(instance)) viewStateReadFrame = instance.id;
                  else if (viewStateReadFrame !== instance.id)
                    instance.reloadOnGrant = true;
                  return this.viewState(instance).get(cardId);
                },
                set: async (cardId, write) =>
                  this.viewState(instance).set(cardId, write),
                captureWrite: () => {
                  const lease = instance.lease;
                  const viewState = this.viewState(instance);
                  const { token, id } = instance;
                  // Folding revokes the lease for new requests. A save the
                  // host already accepted can finish against the same owner.
                  // 折りたたみ（fold）は新しい要求に対してはリースを取り消す。ホストが既に受け付けた保存は、
                  // 同じ所有者に対してなら完了させてよい。
                  // 【補足】そのため captureWrite() の時点でリース・id・token を捕捉しておき、書き込み時には
                  // 「同じインスタンスのまま」かつ「所有者が最新」であることだけを確認する（リースの有効性は問わない）。
                  return async (cardId, write) => {
                    if (
                      this.records.get(instance.key)?.entry !== instance ||
                      instance.id !== id ||
                      instance.token !== token ||
                      !lease?.owner.isCurrent()
                    )
                      throw new Error('Generated UI owner changed');
                    return viewState.set(cardId, write);
                  };
                },
              },
            }
          : {}),
      };
      entry.messages = {
        sessionId: entry.sessionId,
        requestMessage: async (request) => {
          const lease = instance.lease;
          if (
            !this.current(instance, lease) ||
            !lease.host.messages ||
            lease.host.messages.sessionId !== instance.sessionId
          )
            return { isError: true };
          const result = await lease.host.messages.requestMessage({
            ...request,
            signal: AbortSignal.any([request.signal, lease.controller.signal]),
          });
          // A card that lost its lease gets no live result, only the
          // outcome that says whether anything was sent.
          // リースを失ったカードにはライブな結果を返さず、何かが送信されたかどうかを示す結果
          // （_meta）だけを返す。
          return this.current(instance, lease)
            ? result
            : {
                isError: true,
                ...(result._meta ? { _meta: result._meta } : {}),
              };
        },
      };
      // 【補足】McpAppRuntime に渡す制御。getSignal はリース有効時のみ生きたシグナルを返す。
      // reset(clear) は、clear（状態消去）が成功し、かつ同じインスタンスのままなら作り直す。
      // その時点でリースが無ければ次のリース付与時に再読み込みするよう予約する。
      entry.runtime = {
        reopened: explicit,
        getSignal: () =>
          this.current(instance)
            ? instance.lease!.controller.signal
            : this.revoked,
        isVisible: () => this.current(instance),
        reset: (clear) => {
          const lease = instance.lease;
          if (!this.current(instance, lease)) return;
          if (!clear) return lease.reset();
          const id = instance.id;
          void clear().then((cleared) => {
            if (
              !cleared ||
              this.records.get(instance.key)?.entry !== instance ||
              instance.id !== id
            )
              return;
            if (this.current(instance)) instance.lease!.reset();
            else instance.reloadOnGrant = true;
          });
        },
      };
      record = { scopeId: entry.scopeId, sessionId: entry.sessionId, entry };
      this.records.set(slot.key, record);
    } else if (!entry.token && !move(entry.container, slot.element)) {
      this.dispose(slot.key, 'move-failed');
      return undefined;
    }
    const wasParked = entry.parkedAt !== undefined;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.parkedAt = undefined;
    entry.token = slot.token;
    this.grant(entry, slot);
    if (wasParked || !this.snapshot.includes(entry)) this.changed();
    return entry;
  }

  // New state requests require the card's current owner lease.
  // 新しい状態要求（読込・保存）には、カードの現在の所有者のリースが必要。
  private viewState(instance: GeneratedUiInstance) {
    const lease = instance.lease;
    const viewState = lease?.host.tools?.viewState;
    if (
      !this.current(instance, lease) ||
      !viewState ||
      lease.host.tools?.sessionId !== instance.sessionId
    )
      throw new Error('Generated UI is inactive');
    return viewState;
  }

  // 【補足】所有中のスロットから毎レンダリング呼ばれ、可視性やホスト情報の変化をリースに反映する。
  update(slot: InstanceSlot) {
    const entry = this.records.get(slot.key)?.entry;
    if (entry?.token === slot.token) this.grant(entry, slot);
  }

  // 【補足】スロットがインスタンスを手放す（アンマウントや key 変更時）。
  // 1. リースを取り消し、token を外す。コンテナ内にフォーカスがあれば外す
  // 2. 同じルートノードにある駐車場へコンテナを移す（失敗したら破棄）
  // 3. TTL タイマーを設定し、期限内に再 attach されなければ 'expired' で破棄
  // 4. 駐車数が MAX_PARKED_INSTANCES を超えたら古い順に 'evicted' で破棄
  release(key: string, token: object) {
    const entry = this.records.get(key)?.entry;
    if (!entry || entry.token !== token) return;
    this.revoke(entry);
    entry.token = undefined;
    const focused = entry.container.ownerDocument.activeElement;
    if (focused && entry.container.contains(focused))
      (focused as HTMLElement).blur();
    const root = entry.container.getRootNode();
    const parking = [this.parking, ...this.parkingHosts].find(
      (element) => element?.isConnected && element.getRootNode() === root,
    );
    if (!parking || !move(entry.container, parking)) {
      this.dispose(key, 'move-failed');
      return;
    }
    entry.parkedAt = Date.now();
    entry.timer = setTimeout(() => {
      if (this.records.get(key)?.entry === entry && !entry.token)
        this.dispose(key, 'expired');
    }, PARKED_INSTANCE_TTL);
    const parked = [...this.records.values()]
      .flatMap(({ entry }) => (entry?.parkedAt !== undefined ? [entry] : []))
      .sort((a, b) => a.parkedAt! - b.parkedAt!);
    while (parked.length > MAX_PARKED_INSTANCES)
      this.dispose(parked.shift()!.key, 'evicted');
    this.changed();
  }

  // 【補足】インスタンスを破棄する。レコード自体は理由付きで残す（破棄済みの記録として後の attach 判定に使う）。
  // コンテナを DOM から外すと iframe もアンロードされる。
  dispose(key: string, reason: string) {
    const record = this.records.get(key);
    if (!record) return;
    const entry = record.entry;
    record.entry = undefined;
    record.reason = reason;
    if (entry) {
      this.revoke(entry);
      clearTimeout(entry.timer);
      entry.token = undefined;
      entry.container.remove();
    }
    this.changed();
  }

  // 【補足】所有者（McpAppGeneratedUiOwnerContext）からの無効化イベントを処理する。
  // 対象スコープ（とセッション）に一致するレコードについて:
  // - 'cleared'（表示のクリア）: 破棄せず release して駐車する
  // - それ以外（ポリシー変更・エポック変更・削除・巻き戻し・認証失敗など）: 理由付きで破棄
  // - 'scope-changed': 破棄に加えてレコード自体も削除する
  invalidate = (event: McpAppGeneratedUiInvalidation) => {
    for (const [key, record] of this.records) {
      if (
        record.scopeId === event.scopeId &&
        (!event.sessionId || event.sessionId === record.sessionId)
      ) {
        if (event.reason === 'cleared') {
          if (record.entry?.token) this.release(key, record.entry.token);
          continue;
        }
        this.dispose(key, event.reason);
        if (event.reason === 'scope-changed') this.records.delete(key);
      }
    }
    this.changed();
  };

  // 【補足】プロバイダのアンマウント時に、全インスタンスを 'closed' で破棄してレコードも空にする。
  clear() {
    for (const key of this.records.keys()) this.dispose(key, 'closed');
    this.records.clear();
    this.changed();
  }
}
