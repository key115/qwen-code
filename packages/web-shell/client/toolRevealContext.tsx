// 【補足】このファイルの役割: 「このツール呼び出しを展開して表示せよ」という一度きりの要求を、
// 仮想化（virtualized）されたメッセージ一覧の中の該当行へ届けるための小さなストア（Store）と Context。
// - App.tsx が createToolRevealStore() で作り ToolRevealProvider で配る。
// - components/MessageList.tsx が対象行までスクロールしつつ store.request() を呼ぶ。
// - components/messages/ToolGroup.tsx が useToolRevealRequest() で要求を受け取り、行を展開する。
import {
  createContext,
  useContext,
  useEffect,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

/**
 * A one-shot "open this tool call" request, keyed by tool call id.
 *
 * The transcript is virtualized, so the tool group a caller wants to open may
 * not be mounted when the request is made: it mounts once the list scrolls to
 * it. The request therefore waits in this store until the group holding the
 * call consumes it, instead of being delivered to a DOM node that does not
 * exist yet.
 *
 * 日本語
 * ツール呼び出し ID をキーにした、一度きりの「このツール呼び出しを開いて」要求。
 *
 * トランスクリプトは仮想化されている（画面外の行は DOM に存在しない）ため、開きたいツールグループは
 * 要求時点ではマウントされていないことがある。一覧がそこまでスクロールして初めてマウントされる。
 * そこで要求はまだ存在しない DOM ノードへ直接送るのではなく、該当呼び出しを持つグループが
 * 消費（consume）するまでこのストアで待機する。
 */
export interface ToolRevealStore {
  /** Ask the row for `callId` to expand. Replaces any earlier request. （`callId` の行に展開を要求する。以前の要求は置き換えられる） */
  request(callId: string, onRevealed?: (target: HTMLElement) => void): void;
  /** Pass the matching group's focus target to the optional callback. （一致したグループのフォーカス対象要素を、任意のコールバックへ渡す） */
  notifyRevealed(callId: string, target: HTMLElement): void;
  /** Drop a request that can no longer be served (e.g. the scroll failed). （応えられなくなった要求を破棄する。例: スクロールに失敗した） */
  cancel(callId: string): void;
  /**
   * The pending call id when `matches` accepts it; undefined otherwise. A
   * request keeps being served for a short grace period after the first
   * match, then clears.
   *
   * 日本語
   * `matches` が受け入れれば待機中の呼び出し ID を返し、そうでなければ undefined。
   * 要求は最初に一致した後も短い猶予期間は返され続け、その後クリアされる。
   */
  consume(matches: (callId: string) => boolean): string | undefined;
  // 【補足】subscribe/getVersion は React の useSyncExternalStore 用。変更のたびに version が増え、
  // 購読中のコンポーネントが再レンダーされる。
  subscribe(listener: () => void): () => void;
  getVersion(): number;
}

/**
 * How long a request waits for its group to mount. The list scrolls to the
 * target right after the request; a group that shows up much later was
 * scrolled to by the user, who did not ask for it to open.
 *
 * 日本語
 * 要求がグループのマウントを待つ時間。一覧は要求直後に対象までスクロールするので、
 * ずっと後で現れたグループはユーザーが自分でスクロールして来たものであり、開くことは求めていない。
 */
const REVEAL_REQUEST_TTL_MS = 5_000;

/**
 * How long a served request keeps being served. Scrolling to a row can
 * unmount and remount it right after it first mounts (the virtualized list
 * re-measures), and the fresh instance must open too. A remount after this
 * is the user scrolling back, which keeps the row's own state.
 *
 * 日本語
 * 一度応えた要求を、引き続き返し続ける時間。行へスクロールすると、最初のマウント直後に
 * アンマウント→再マウントされることがある（仮想リストが高さを測り直すため）。その新しい
 * インスタンスも展開状態にしなければならない。この時間を過ぎた再マウントはユーザーが
 * スクロールで戻ってきたものなので、行自身の状態（開閉）を保つ。
 */
export const REVEAL_REMOUNT_GRACE_MS = 1_000;

// 【補足】ストアの実装。クロージャ内の変数で状態を持つ（Java ならフィールドを持つ匿名クラスに相当）。
// now を引数で差し替えられるのはテストで時間を制御するため。
export function createToolRevealStore(
  now: () => number = Date.now,
): ToolRevealStore {
  let pending: string | undefined;
  let requestedAt = 0;
  let firstServedAt: number | undefined;
  let onRevealed: ((target: HTMLElement) => void) | undefined;
  let version = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    version += 1;
    for (const listener of listeners) listener();
  };
  return {
    request(callId, callback) {
      pending = callId;
      requestedAt = now();
      firstServedAt = undefined;
      onRevealed = callback;
      notify();
    },
    notifyRevealed(callId, target) {
      if (pending !== callId) return;
      const callback = onRevealed;
      onRevealed = undefined;
      callback?.(target);
    },
    cancel(callId) {
      if (pending !== callId) return;
      pending = undefined;
      onRevealed = undefined;
      notify();
    },
    consume(matches) {
      // 【補足】(1) 要求から TTL（5 秒）超過、または初回提供から猶予（1 秒）超過なら要求を破棄。
      // (2) 残っていて matches が受け入れれば ID を返し、初回提供時刻を記録する（`??=` は未設定時のみ代入）。
      const at = now();
      if (
        pending !== undefined &&
        (at - requestedAt > REVEAL_REQUEST_TTL_MS ||
          (firstServedAt !== undefined &&
            at - firstServedAt > REVEAL_REMOUNT_GRACE_MS))
      ) {
        pending = undefined;
        onRevealed = undefined;
      }
      if (pending === undefined || !matches(pending)) return undefined;
      firstServedAt ??= at;
      return pending;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getVersion: () => version,
  };
}

const ToolRevealContext = createContext<ToolRevealStore | undefined>(undefined);

export function useToolRevealStore() {
  return useContext(ToolRevealContext);
}

export function ToolRevealProvider({
  store,
  children,
}: {
  store: ToolRevealStore;
  children: ReactNode;
}) {
  return (
    <ToolRevealContext.Provider value={store}>
      {children}
    </ToolRevealContext.Provider>
  );
}

// 【補足】Provider が無い場合（ストア未提供）でも Hook の呼び出し順を変えないためのダミー実装。
const noopSubscribe = () => () => {};
const zeroVersion = () => 0;

/**
 * Calls `onReveal` with the requested call id when a reveal request names a
 * call `matches` accepts — right away when the consumer is already mounted,
 * or on mount when the request arrived first.
 *
 * 日本語
 * 展開要求が `matches` の受け入れる呼び出しを指していれば、その ID で `onReveal` を呼ぶ。
 * 利用側が既にマウント済みなら即座に、要求の方が先に来ていればマウント時に呼ばれる。
 */
export function useToolRevealRequest(
  matches: (callId: string) => boolean,
  onReveal: (callId: string) => void,
): void {
  const store = useToolRevealStore();
  const version = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.getVersion ?? zeroVersion,
  );
  useEffect(() => {
    const callId = store?.consume(matches);
    if (callId !== undefined) onReveal(callId);
    // The callbacks are fresh closures every render; only a new request (or
    // a new store) is a reason to look again.
    // （コールバックは毎レンダー新しいクロージャになる。見直す理由になるのは新しい要求か新しいストアだけ）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, version]);
}
