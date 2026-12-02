import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  WebShellModelPickerContext,
  WebShellModelPickerMount,
} from '../model-picker';
import { useWebShellPortalRoot } from '../portalRoot';

// 【補足】このファイルの役割: Web Shell を埋め込むホストアプリが、モデル選択ポップオーバーに
// 独自 UI（ヘッダーやモデルごとの表示）を差し込むための「マウント関数」（WebShellModelPickerMount,
// client/model-picker.ts で定義）を実行・更新・破棄する仕組み。
// - useModelPickerOverlays(): ホスト UI がポップアップ等を出すためのオーバーレイ用ルート要素を作る
// - isModelPickerOverlayEvent(): あるイベントがそのオーバーレイ内で起きたかを判定する
//   （ポップオーバーの「外側クリックで閉じる」処理が、オーバーレイ内の操作で誤って閉じないようにする）
// - ModelPickerContent: マウント関数を呼んで DOM を差し込み、context 変化時に update、不要時に dispose
// 主な呼び出し元: components/ChatEditor.tsx（ToolbarPopover / モデル選択メニュー）。

// 【補足】オーバーレイ要素ごとに「その要素内で発生したと記録したイベント」を保持する。
// WeakMap / WeakSet はキーへの参照を弱く持つので、要素やイベントが不要になれば GC される
// （Java の WeakHashMap に相当）。
const overlayEvents = new WeakMap<HTMLElement, WeakSet<Event>>();

// 【補足】event が root（オーバーレイ）内で起きたかを 3 通りで判定する:
// 1. キャプチャ段階で記録済みのイベントか（後述の remember で記録）
// 2. event.target が root の子孫か
// 3. composedPath()（Shadow DOM 境界をまたいだ伝播経路）のどこかが root の子孫か
// root が null なら常に false。
export function isModelPickerOverlayEvent(
  root: HTMLElement | null,
  event: Event,
) {
  return Boolean(
    root &&
      (overlayEvents.get(root)?.has(event) ||
        (event.target instanceof Node && root.contains(event.target)) ||
        event
          .composedPath()
          .some((target) => target instanceof Node && root.contains(target))),
  );
}

// 【補足】open の間だけ、ポータルルート（無ければ document.body）の下にオーバーレイ用の
// <div data-web-shell-model-picker-overlays> を作って返すカスタムフック。閉じると null を返し、
// クリーンアップで要素とイベントリスナーを取り除く。display: contents によりこの div 自体は
// レイアウトに影響しない。useLayoutEffect は描画前に同期実行されるため、ちらつきなく要素を用意できる。
export function useModelPickerOverlays(open: boolean) {
  const portalRoot = useWebShellPortalRoot();
  const [root, setRoot] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!open) {
      setRoot(null);
      return;
    }
    const parent = portalRoot ?? document.body;
    const element = parent.ownerDocument.createElement('div');
    element.dataset.webShellModelPickerOverlays = '';
    element.style.display = 'contents';
    // Modal surfaces (the bottom sheet) disable pointer events outside their
    // content; host overlays live beside it and must stay interactive. Their
    // keyboard and assistive-technology focus remains trapped in the sheet;
    // full support is intentionally left to a follow-up.
    //
    // 日本語
    // モーダルな表示面（ボトムシート）はコンテンツ外のポインタイベントを無効化するが、
    // ホスト側のオーバーレイはその横に存在するため操作可能なままにする必要がある。
    // ただしキーボードや支援技術（assistive technology）のフォーカスはシート内に閉じ込められたまま。
    // 完全な対応は意図的に後続の対応へ回している。
    element.style.pointerEvents = 'auto';
    const events = new WeakSet<Event>();
    overlayEvents.set(element, events);
    // Outside-interaction callbacks can run after dispatch, losing the shadow path.
    // 外側操作のコールバックはイベント配信（dispatch）の後に実行されることがあり、その時点では
    // Shadow DOM を含む伝播経路（composedPath）が失われている。
    // 【補足】そのためキャプチャ段階（addEventListener の第 3 引数 true）でイベント自体を記録しておき、
    // 後から isModelPickerOverlayEvent() で「このオーバーレイ内のイベントだった」と判定できるようにする。
    const remember = (event: Event) => events.add(event);
    const eventTypes = ['pointerdown', 'focusin', 'keydown'];
    for (const type of eventTypes)
      element.addEventListener(type, remember, true);
    parent.append(element);
    setRoot(element);
    return () => {
      for (const type of eventTypes)
        element.removeEventListener(type, remember, true);
      overlayEvents.delete(element);
      element.remove();
    };
  }, [open, portalRoot]);
  return root;
}

// 【補足】ホスト提供のマウント関数を <span> コンテナに差し込むコンポーネント。
// ジェネリクス <T extends WebShellModelPickerContext> は Java の <T extends X> と同じ上限境界付き型引数で、
// ヘッダー用（WebShellModelPickerContext）とモデル行用（WebShellModelPickerItemContext）の両方に使える。
// Props:
// - mount: ホストのマウント関数。(container, context) => { update, dispose } | null を返す
// - context: マウント関数に渡す情報。overlayContainer はここで生成して付与するので Omit で除外している
// - overlayRoot: useModelPickerOverlays() の戻り値。null の間はマウントしない
// - revision: 値が変わるたびに update を再実行させるためだけの依存値
// - fallback: カスタム表示が有効でない間に出す既定表示
// - onActiveChange: カスタム表示が有効になったか（true）/ 無効か（false）を親に通知
export function ModelPickerContent<T extends WebShellModelPickerContext>({
  mount,
  context,
  overlayRoot,
  revision,
  fallback,
  className,
  onActiveChange,
}: {
  mount?: WebShellModelPickerMount<T>;
  context: Omit<T, 'overlayContainer'>;
  overlayRoot: HTMLElement | null;
  revision?: object;
  fallback?: ReactNode;
  className?: string;
  onActiveChange?: (active: boolean) => void;
}) {
  const container = useRef<HTMLSpanElement>(null);
  const [active, setActive] = useState(false);
  // 【補足】現在マウント中のビュー情報（どの mount 関数で、どのハンドル・オーバーレイ要素・ルートか）。
  // 再描画を起こさずに保持したいので state ではなく ref に置く。
  const view = useRef<{
    mount: WebShellModelPickerMount<T>;
    handle: NonNullable<ReturnType<WebShellModelPickerMount<T>>>;
    overlay: HTMLElement;
    root: HTMLElement;
  } | null>(null);
  // 【補足】現在のビューを破棄する。ホストの dispose() が例外を投げてもログに残すだけで、
  // finally でオーバーレイ要素とコンテナの子要素を必ず片付ける（ホストの不具合で Web Shell 全体を壊さないため）。
  const dispose = useCallback(() => {
    const previous = view.current;
    view.current = null;
    if (!previous) return;
    try {
      previous.handle.dispose();
    } catch (error) {
      console.error('[web-shell] model picker cleanup failed:', error);
    } finally {
      previous.overlay.remove();
      container.current?.replaceChildren();
    }
  }, []);

  // 【補足】マウント/更新のメイン処理。依存値が変わるたびに描画前に同期実行される:
  // 1. mount 関数または overlayRoot が前回と変わっていれば、古いビューを破棄する
  // 2. 既存ビューがあれば handle.update(context) で更新のみ行う
  // 3. 無ければオーバーレイ用 div を作り、mount(target, context) で新規マウントする。
  //    戻り値が update/dispose を備えていなければ契約違反としてエラーにする
  // 4. 例外時は破棄してログ出力。マウントできなかった場合はコンテナを空にして非表示にする
  // 5. 最後に active 状態を更新し、onActiveChange で親へ通知する
  // `container.current!` の `!` は非 null アサーション（null でないことを型チェッカーに保証する）。
  // `as T` は Omit した context に overlayContainer を足して T として扱うための型アサーション。
  useLayoutEffect(() => {
    const target = container.current!;
    let pendingOverlay: HTMLElement | undefined;
    let mounted = false;
    try {
      if (view.current?.mount !== mount || view.current?.root !== overlayRoot)
        dispose();
      if (mount && overlayRoot) {
        const existing = view.current;
        if (existing) {
          existing.handle.update({
            ...context,
            overlayContainer: existing.overlay,
          } as T);
          mounted = true;
        } else {
          target.style.display = 'flex';
          pendingOverlay = target.ownerDocument.createElement('div');
          pendingOverlay.style.display = 'contents';
          overlayRoot.append(pendingOverlay);
          const handle = mount(target, {
            ...context,
            overlayContainer: pendingOverlay,
          } as T);
          if (handle) {
            if (
              typeof handle.update !== 'function' ||
              typeof handle.dispose !== 'function'
            ) {
              if (typeof handle.dispose === 'function') handle.dispose();
              throw new Error('Model picker mount requires update and dispose');
            }
            view.current = {
              mount,
              handle,
              overlay: pendingOverlay,
              root: overlayRoot,
            };
            mounted = true;
          }
        }
      }
    } catch (error) {
      dispose();
      console.error('[web-shell] model picker content failed:', error);
    }
    if (!mounted) {
      pendingOverlay?.remove();
      target.replaceChildren();
      target.style.display = 'none';
    }
    setActive(mounted);
    onActiveChange?.(mounted);
  }, [context, mount, overlayRoot, revision, dispose, onActiveChange]);
  // 【補足】アンマウント時にのみ dispose を実行する（effect 本体は何もせず、クリーンアップとして dispose を返す）。
  useLayoutEffect(() => dispose, [dispose]);

  // 【補足】カスタム表示が無効の間は fallback を出し、コンテナ <span> は display: none で隠す。
  // span 自体は常に描画しておくことで、ref（container）が常に有効な DOM 要素を指すようにしている。
  return (
    <>
      {!active && fallback}
      <span
        ref={container}
        className={className}
        style={{ display: active ? 'flex' : 'none' }}
        data-web-shell-model-picker-content=""
      />
    </>
  );
}
