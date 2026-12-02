// 【補足】このファイルの役割: React のエラーバウンダリ（error boundary）を提供する汎用コンポーネント。
// 子コンポーネントの描画中に例外が投げられても Web Shell 全体（埋め込み先ホストページ）が真っ白にならないよう、
// 代替表示（fallback）に差し替える。MessageItem.tsx（メッセージ単位）、WebShellTranscript.tsx、SplitView.tsx、
// SessionOverviewPanel.tsx、dialogs/DaemonStatusDialog.tsx などで危険なサブツリーを包むのに使われる。
// 【補足】エラーバウンダリは React の仕様上クラスコンポーネントでしか書けない（関数コンポーネント用の
// フック版は存在しない）ため、このファイルだけ class 構文になっている。
import { Component, type ErrorInfo, type ReactNode } from 'react';

// 【補足】fallback を関数で渡す場合のシグネチャ。捕捉したエラーと、エラー状態を解除する reset 関数を受け取る。
type FallbackRender = (error: Error, reset: () => void) => ReactNode;

interface ErrorBoundaryProps {
  children: ReactNode;
  /**
   * Rendered in place of the children once one of them throws. A function form
   * receives the captured error and a `reset` callback that clears the error
   * and re-mounts the children (for an explicit "try again" affordance).
   *
   * 日本語
   * 子のどれかが例外を投げた後、子の代わりに描画されるもの。関数形式の場合は、
   * 捕捉したエラーと、エラーを解除して子を再マウントする `reset` コールバックを受け取る
   * （明示的な「再試行」ボタンなどを用意するため）。
   * 【補足】`ReactNode | FallbackRender` はユニオン型（Java にはない「どちらかの型」）。
   * render() 内で typeof により判別している。
   */
  fallback: ReactNode | FallbackRender;
  /**
   * When any value here changes between renders, the boundary clears its error
   * state and retries. Pass the rendered content's identity (e.g. a message
   * object) so an edited/retried/streamed update recovers on its own instead of
   * staying stuck on the fallback. A stable broken child keeps the fallback and
   * never loops, since unchanged keys never trigger a reset.
   *
   * 日本語
   * ここに渡した値のいずれかが再描画の間で変化すると、バウンダリはエラー状態を解除して再試行する。
   * 描画内容の同一性を表す値（例: message オブジェクト）を渡すと、編集・再試行・ストリーミングによる
   * 更新で自動的に復帰でき、fallback のまま固まらない。壊れたままの子が変化しなければ
   * キーも変わらないのでリセットは起きず、無限ループにはならない。
   */
  resetKeys?: ReadonlyArray<unknown>;
  /** Identifies the boundary in console diagnostics. （コンソールの診断出力でどのバウンダリかを識別するためのラベル） */
  label?: string;
}

// 【補足】error: 捕捉中のエラー（null なら正常描画）。resetKeys: 前回見た resetKeys を保持し、
// getDerivedStateFromProps で変化を検出するために使う。
interface ErrorBoundaryState {
  error: Error | null;
  resetKeys: ReadonlyArray<unknown>;
}

// 【補足】resetKeys 未指定時に毎回新しい [] を作ると参照が変わってしまうため、共有の空配列を使う。
const EMPTY_KEYS: ReadonlyArray<unknown> = [];

// 【補足】resetKeys の前回値と今回値を要素ごとに比較する（浅い比較）。
// Object.is は === とほぼ同じだが NaN 同士を等しいとみなす点が異なる。

function resetKeysChanged(
  prev: ReadonlyArray<unknown>,
  next: ReadonlyArray<unknown>,
): boolean {
  if (prev === next) return false;
  if (prev.length !== next.length) return true;
  return prev.some((value, index) => !Object.is(value, next[index]));
}

/**
 * Generic React error boundary. web-shell ships as an embeddable component, so
 * a throw in any one subtree (Markdown, KaTeX, Mermaid, a tool panel) must not
 * white-screen the host page. Wrap risky subtrees with this and supply a
 * graceful fallback.
 *
 * 日本語
 * 汎用の React エラーバウンダリ。web-shell は埋め込み可能なコンポーネントとして配布されるため、
 * どれか 1 つのサブツリー（Markdown、KaTeX、Mermaid、ツールパネルなど）での例外で
 * ホストページが真っ白になってはならない。危険なサブツリーをこれで包み、穏当な代替表示を渡すこと。
 */
export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {
    error: null,
    resetKeys: this.props.resetKeys ?? EMPTY_KEYS,
  };

  // 【補足】子の描画中に例外が起きると React が呼ぶ静的メソッド。返した値で state を更新し、
  // 次の render() で fallback を表示させる。
  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  // 【補足】毎回の描画前に呼ばれる。resetKeys が変わっていればエラーを解除して子を再描画させる。
  // null を返すと state は変更しない。
  static getDerivedStateFromProps(
    props: ErrorBoundaryProps,
    state: ErrorBoundaryState,
  ): Partial<ErrorBoundaryState> | null {
    const nextKeys = props.resetKeys ?? EMPTY_KEYS;
    if (resetKeysChanged(state.resetKeys, nextKeys)) {
      return { error: null, resetKeys: nextKeys };
    }
    return null;
  }

  // 【補足】例外のログ出力用フック（副作用はここで行う）。componentStack はどのコンポーネント階層で
  // 落ちたかを示す。
  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(
      `[web-shell] ${this.props.label ?? 'render'} failed:`,
      error,
      info.componentStack,
    );
  }

  // 【補足】アロー関数のクラスフィールドにすることで this が束縛され、fallback に渡しても this が失われない。
  private readonly reset = (): void => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    const { error } = this.state;
    if (error === null) return this.props.children;
    const { fallback } = this.props;
    return typeof fallback === 'function'
      ? fallback(error, this.reset)
      : fallback;
  }
}
