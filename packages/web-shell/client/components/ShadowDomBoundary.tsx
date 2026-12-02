import {
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { installWebShellShadowStyles } from '../shadowDom';

// 【補足】このファイルの役割: 子要素を Shadow DOM（ブラウザ標準の DOM カプセル化機構）の中に
// 描画し、Web Shell を埋め込んだホストページの CSS が中身に干渉しないよう隔離する境界コンポーネント。
// App.tsx のサイドパネル（plugins / extensions / mcp / skills / agents / channels パネル）描画部から
// 呼ばれ、enabled は shadowDom.ts の resolveWebShellShadowDom() と isPluginShadowPanel() で決まる。
// スタイルの注入は shadowDom.ts の installWebShellShadowStyles() に委譲している。

// 【補足】props の意味:
// - enabled: false のときは Shadow DOM を作らず children をそのまま返す（通常描画）。
// - language / themeClassName: Shadow 内のマウント要素に lang 属性とテーマ用クラスを付ける
//   （Shadow 境界の外のクラスは中に継承されないため、ここで付け直す必要がある）。
// - styles: ホストが追加で注入したい CSS 文字列（WebShellShadowDomOptions.styles）。
// - initialFocusRef: マウント完了後にフォーカスを当てたい要素（例: プラグインタブ）。
interface ShadowDomBoundaryProps {
  children: ReactNode;
  enabled: boolean;
  language: string;
  themeClassName: string;
  styles?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
}

export function ShadowDomBoundary({
  children,
  enabled,
  language,
  themeClassName,
  styles,
  initialFocusRef,
}: ShadowDomBoundaryProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [mount, setMount] = useState<HTMLDivElement | null>(null);

  // 【補足】Shadow DOM の構築処理。useLayoutEffect は DOM 反映直後・ブラウザ描画前に同期実行される
  // ため、隔離前の中身が一瞬ホスト CSS で描画される「ちらつき」を防げる。手順:
  // 1. ホスト div に `all: initial !important` 等を付け、ホストページの CSS の継承・上書きを断つ。
  // 2. 既存の shadowRoot があれば再利用し、無ければ attachShadow({ mode: 'open' }) で作る。
  // 3. Shadow 内にマウント用 div を作り、data-web-shell-* 属性（CSS のスコープ指定に使われる）を付ける。
  // 4. Web Shell のスタイルシートを Shadow に注入し、マウント div を state に保存して再レンダーさせる。
  // クリーンアップ（enabled/styles 変更時やアンマウント時）ではマウント div とスタイルを取り除く。
  useLayoutEffect(() => {
    if (!enabled || !hostRef.current) return;
    hostRef.current.style.setProperty('all', 'initial', 'important');
    hostRef.current.style.setProperty('display', 'block', 'important');
    hostRef.current.style.setProperty('min-width', '0', 'important');
    hostRef.current.style.setProperty('width', '100%', 'important');
    const root =
      hostRef.current.shadowRoot ??
      hostRef.current.attachShadow({ mode: 'open' });
    const nextMount = root.ownerDocument.createElement('div');
    nextMount.dataset.webShellRoot = '';
    nextMount.dataset.webShellShadcn = '';
    nextMount.dataset.webShellShadowRoot = 'plugins';
    const removeStyles = installWebShellShadowStyles(root, styles);
    root.appendChild(nextMount);
    setMount(nextMount);
    return () => {
      nextMount.remove();
      removeStyles();
      setMount(null);
    };
  }, [enabled, styles]);

  // 【補足】テーマ・言語の変更は Shadow を作り直さず、マウント要素の属性だけ更新する。
  useLayoutEffect(() => {
    if (!mount) return;
    mount.className = themeClassName;
    mount.lang = language;
  }, [language, mount, themeClassName]);

  useLayoutEffect(() => {
    if (mount) initialFocusRef?.current?.focus();
  }, [initialFocusRef, mount]);

  if (!enabled) return children;

  // 【補足】createPortal で children を Shadow 内のマウント要素へ描画する。React ツリー上は
  // この位置の子のままなので、Context やイベント伝播は通常どおり働く。mount が用意される
  // 最初のレイアウトエフェクト完了前は何も描画しない。
  return (
    <div ref={hostRef} data-web-shell-shadow-host="plugins">
      {mount ? createPortal(children, mount) : null}
    </div>
  );
}
