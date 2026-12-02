// 【補足】このファイルの役割: Web Shell のトースト通知（画面隅に一時表示される小さな通知）を担う。
// - requestToast(): 深くネストしたコンポーネントからでも、window/シェルルート要素に
//   CustomEvent を投げるだけでトーストを要求できる（props のバケツリレー不要）。
//   主な呼び出し元: client/hooks/useExternalLinkOpener.ts、client/components/LocalFilesControl.tsx 等。
// - createWebShellToast()/appendToastDeduped(): キュー操作の共通ロジック。client/App.tsx のリスナーと
//   本ファイルの WindowToastHost の両方が使う。
// - ToastHost: トースト一覧の描画。WindowToastHost: App の状態を持たないシェル
//   （client/ManagedAgentWebShell.tsx のマネージド専用起動経路）向けの自己完結ホスト。
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';
import { useWebShellPortalRoot } from '../portalRoot';
import styles from './ToastHost.module.css';

// 【補足】ToastTone は文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で、
// CSS Modules のクラス名（styles.info 等）にもそのまま使われる。
export type ToastTone = 'info' | 'warning' | 'error' | 'success';

// 【補足】同時に表示するトーストの上限数と、自動で消えるまでの時間（ミリ秒）。
export const MAX_TOASTS = 4;
export const TOAST_AUTO_DISMISS_MS = 5000;

/** Window event that asks the app-level toast host to show a toast. Lets
 * deeply nested components (markdown links, artifact actions) report failures
 * without prop-drilling the toast callback.
 *
 * 日本語
 * アプリ全体のトーストホストにトースト表示を依頼する window イベント名。
 * 深くネストしたコンポーネント（Markdown のリンク、アーティファクト操作など）が、
 * トースト用コールバックを props で受け渡し（prop-drilling）せずに失敗を通知できる。 */
export const TOAST_REQUEST_EVENT = 'qwen:toast-request';

export interface ToastRequestDetail {
  tone: ToastTone;
  message: string;
}

/**
 * Resolve the dispatch target for a toast request. An explicit scope (the
 * calling control's shell root) wins — ownership must not be inferred from
 * focus, which can sit in a co-mounted shell or nowhere at all. Without one,
 * walk the focused element through shadow roots (document.activeElement is
 * the shadow host, not the focused control) and use its shell root; failing
 * that, a single mounted shell root still receives the notice so an
 * unfocused or effect-driven call is not dropped. Only a document with no
 * unique shell falls back to window, where App's document-wide host listens.
 *
 * 日本語
 * トースト要求イベントの送信先（dispatch target）を決める。明示的なスコープ（呼び出し元
 * コントロールが属するシェルのルート要素）があればそれを最優先する。所有シェルをフォーカスから
 * 推測してはならない（フォーカスは同時にマウントされた別シェルにあるかもしれないし、どこにも
 * ないかもしれない）。スコープが無い場合は、フォーカス中の要素を shadow root を辿って探し
 * （document.activeElement は shadow host を指し、実際にフォーカスされたコントロールではないため）、
 * そのシェルルートを使う。それも無ければ、マウントされたシェルルートが 1 つだけならそこに通知し、
 * フォーカスの無い呼び出しや effect 起点の呼び出しが取りこぼされないようにする。
 * シェルが一意に定まらない文書の場合のみ window にフォールバックし、App の文書全体用ホストが受け取る。
 *
 * 【補足】判定順: (1) scope 引数 → (2) フォーカス要素の最寄り [data-web-shell-root]
 * → (3) 唯一の [data-web-shell-root] → (4) window。
 */
function resolveToastTarget(scope?: Element | null): Element | Window {
  if (scope) return scope;
  if (typeof document === 'undefined') return window;
  // 【補足】shadow DOM の中にフォーカスがある場合、activeElement は shadow host を返すので、
  // shadowRoot.activeElement を繰り返し辿って本当にフォーカスされた要素まで降りる。
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  const focusedRoot =
    active instanceof Element ? active.closest('[data-web-shell-root]') : null;
  if (focusedRoot) return focusedRoot;
  const roots = document.querySelectorAll('[data-web-shell-root]');
  if (roots.length === 1) return roots[0]!;
  return window;
}

// 【補足】トースト表示を要求する公開 API。戻り値は無く、CustomEvent を発火するだけ（fire-and-forget）。
// 受け手は client/App.tsx の window リスナー、または WindowToastHost（scope 付き）。
export function requestToast(
  tone: ToastTone,
  message: string,
  scope?: Element | null,
): void {
  // bubbles keeps the event reaching App's window listener from a shell
  // root; composed lets it cross a shadow boundary when the shell is
  // embedded in one.
  //
  // 日本語
  // bubbles: true により、シェルルートで発火したイベントも App の window リスナーまで届く。
  // composed: true により、シェルが shadow DOM 内に埋め込まれていても shadow 境界を越えて伝播する。
  resolveToastTarget(scope).dispatchEvent(
    new CustomEvent<ToastRequestDetail>(TOAST_REQUEST_EVENT, {
      detail: { tone, message },
      bubbles: true,
      composed: true,
    }),
  );
}

export interface WebShellToast {
  id: string;
  tone: ToastTone;
  message: string;
  /** Epoch ms when the toast auto-dismisses; survives host remounts. （自動で消える時刻のエポックミリ秒。ホストが再マウントされても保持される） */
  dismissAt: number;
}

/**
 * The toast queue contract shared by App's listener and WindowToastHost, in
 * one place so the two hosts cannot drift: deadline-based auto-dismiss and
 * tone+message de-duplication with a capped stack (a repeat moves to the top
 * instead of stacking twice; the oldest overflow drops).
 *
 * 日本語
 * App のリスナーと WindowToastHost が共有するトーストキューの約束事を 1 か所にまとめ、
 * 2 つのホストの挙動がずれないようにしている: 期限（deadline）ベースの自動消去と、
 * tone+message による重複排除付きの上限ありスタック（同じものが来たら二重に積まず先頭へ移動し、
 * 上限を超えた分は古いものから捨てる）。
 */
export function createWebShellToast(
  tone: ToastTone,
  message: string,
  sequence: number,
): WebShellToast {
  return {
    id: `web-shell-toast-${Date.now()}-${sequence}`,
    tone,
    message,
    // Deadline instead of duration: the host remounts its items when the
    // elevated portal moves, and a fresh timer per remount would keep a
    // toast on screen indefinitely across repeated fullscreen toggles.
    //
    // 日本語
    // 「表示時間」ではなく「期限時刻」を持たせる: elevated なポータルが移動するとホストが
    // 項目を再マウントするため、再マウントのたびにタイマーを新規に張ると、全画面表示の
    // 切り替えを繰り返したときにトーストがいつまでも消えなくなる。
    dismissAt: Date.now() + TOAST_AUTO_DISMISS_MS,
  };
}

// 【補足】重複排除しつつ末尾に追加する純粋関数（元配列は変更しない）。
// 同じ tone+message の既存要素を除いてから末尾に追加し、slice(-MAX_TOASTS) で最新 4 件だけ残す。
// 表示上は末尾が「最新」で、ここでいう「先頭へ移動」は最新位置への移動を指す。
export function appendToastDeduped(
  current: readonly WebShellToast[],
  toast: WebShellToast,
): WebShellToast[] {
  const withoutDuplicate = current.filter(
    (item) => item.tone !== toast.tone || item.message !== toast.message,
  );
  return [...withoutDuplicate, toast].slice(-MAX_TOASTS);
}

interface ToastHostProps {
  toasts: readonly WebShellToast[];
  onDismiss: (id: string) => void;
  /** Paint above dialog-backdrop-tier surfaces (fullscreen artifact panel). （ダイアログ背景レベルの面〔全画面のアーティファクトパネル〕より上に描画する） */
  elevated?: boolean;
}

// 【補足】トースト一覧を描画するだけの表示用コンポーネント。状態（toasts）は親が持つ。
// role="status" + aria-live="polite" で、スクリーンリーダーに控えめに読み上げさせる。
export function ToastHost({
  toasts,
  onDismiss,
  elevated = false,
}: ToastHostProps) {
  const portalRoot = useWebShellPortalRoot();
  if (toasts.length === 0) return null;
  const host = (
    <div
      className={`${styles.host} ${elevated ? styles.hostElevated : ''}`}
      role="status"
      aria-live="polite"
      data-web-shell-toast-host
    >
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onDismiss={onDismiss} />
      ))}
    </div>
  );
  // While elevated the host must share the portal root's stacking context:
  // in shadow-DOM portal mode the fullscreen drawer surface is sealed inside
  // the portal host (z = --web-shell-portal-root-z-index), so a toast left in
  // the app tree paints beneath it for its whole auto-dismiss lifetime.
  //
  // 日本語
  // elevated の間は、ホストをポータルルートと同じ重ね合わせコンテキスト（stacking context）に
  // 置く必要がある: shadow DOM のポータルモードでは、全画面ドロワーの面がポータルホスト内に
  // 閉じ込められる（z = --web-shell-portal-root-z-index）ため、アプリのツリーに残ったトーストは
  // 自動消去されるまでずっとその下に描画されてしまう。
  // 【補足】createPortal は子要素を別の DOM ノード（ここでは portalRoot）に描画する React の API。
  if (elevated && portalRoot) return createPortal(host, portalRoot);
  return host;
}

function ToastItem({
  toast,
  onDismiss,
}: {
  toast: WebShellToast;
  onDismiss: (id: string) => void;
}) {
  const { t } = useI18n();
  useEffect(() => {
    // Schedule against the deadline, not a fresh duration: toggling
    // `elevated` moves the host between the app tree and the portal root,
    // remounting this item, and a full new timer per remount would keep a
    // toast on screen indefinitely across repeated toggles.
    //
    // 日本語
    // 新しい表示時間ではなく期限時刻に合わせてタイマーを張る: `elevated` を切り替えると
    // ホストがアプリツリーとポータルルートの間を移動してこの項目が再マウントされるため、
    // 再マウントごとに満額のタイマーを張り直すと、切り替えを繰り返したときにトーストが消えなくなる。
    // 【補足】useEffect の戻り値はクリーンアップ関数。アンマウント時や依存値変更時に
    // clearTimeout してタイマーのリークや二重発火を防ぐ。
    const delay = Math.max(0, toast.dismissAt - Date.now());
    const timer = window.setTimeout(() => onDismiss(toast.id), delay);
    return () => window.clearTimeout(timer);
  }, [onDismiss, toast.id, toast.dismissAt]);

  return (
    <div
      className={`${styles.toast} ${styles[toast.tone]}`}
      data-web-shell-toast
      data-tone={toast.tone}
    >
      <div className={styles.message}>{toast.message}</div>
      <button
        type="button"
        className={styles.close}
        onClick={() => onDismiss(toast.id)}
        aria-label={t('toast.dismiss')}
        title={t('toast.dismissShort')}
      >
        x
      </button>
    </div>
  );
}

/**
 * Self-contained host for the window toast channel, for shells that do not
 * carry App's toast state (the managed-only boot path). Same contract as
 * App's listener: non-empty message guard, tone+message de-duplication, a
 * capped stack, and deadline-based auto-dismiss. Without it, requestToast
 * from a nested control dispatches into a document with no listener and the
 * notice is silently dropped.
 *
 * `scope` narrows the listener to one shell's root element: requestToast
 * dispatches on the acting shell's root (bubbling to window), so co-mounted
 * shells do not show each other's notices. Omit it only for a single-shell
 * document.
 *
 * 日本語
 * window のトーストチャネル用の自己完結型ホスト。App のトースト状態を持たないシェル
 * （マネージド専用の起動経路）向け。App のリスナーと同じ約束事に従う: 空メッセージの除外、
 * tone+message の重複排除、上限ありスタック、期限ベースの自動消去。これが無いと、ネストした
 * コントロールからの requestToast がリスナーの無い文書に送られ、通知が黙って失われる。
 *
 * `scope` はリスナーを 1 つのシェルのルート要素に限定する: requestToast は操作したシェルの
 * ルートで発火し（window までバブリングする）ため、同時マウントされた複数シェルが互いの通知を
 * 表示しなくなる。scope を省略するのはシェルが 1 つだけの文書の場合に限ること。
 *
 * 【補足】client/ManagedAgentWebShell.tsx で `<WindowToastHost scope={portalRoot} />` として使われる。
 */
export function WindowToastHost({ scope }: { scope?: HTMLElement | null }) {
  const [toasts, setToasts] = useState<WebShellToast[]>([]);
  // 【補足】useRef は再レンダーをまたいで値を保持する箱（再代入しても再描画は起きない）。
  // トースト ID の連番に使う。
  const toastIdRef = useRef(0);
  const dismissToast = useCallback((id: string) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);
  useEffect(() => {
    // 【補足】イベントの detail は外部から任意に投げられ得るため、message が空でない文字列か
    // 実行時に検証してから受け付ける（型アサーション `as` は実行時チェックをしない）。
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<ToastRequestDetail>).detail;
      if (!detail || typeof detail.message !== 'string' || !detail.message) {
        return;
      }
      const toast = createWebShellToast(
        detail.tone,
        detail.message,
        ++toastIdRef.current,
      );
      setToasts((current) => appendToastDeduped(current, toast));
    };
    const target: HTMLElement | Window = scope ?? window;
    target.addEventListener(TOAST_REQUEST_EVENT, handler);
    return () => target.removeEventListener(TOAST_REQUEST_EVENT, handler);
  }, [scope]);
  return <ToastHost toasts={toasts} onDismiss={dismissToast} />;
}
