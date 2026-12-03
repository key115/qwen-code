// @vitest-environment jsdom
// 【補足】このファイルの役割: ErrorBoundary.tsx（子の描画中の例外を捕捉して fallback を表示する
// React エラーバウンダリ）の単体テスト。正常時の描画、例外時の fallback、render-prop 形式の fallback、
// コンソールへのログ出力、resetKeys による復帰、壊れた子が変化しない場合に無限ループしないことを検証する。
// 【補足】react-dom/client の createRoot で実際に DOM へ描画し、act() で React の更新を同期的に完了させてから検査する。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ErrorBoundary } from './ErrorBoundary';

// 【補足】React に「テスト環境（act を使う環境）で動いている」と伝えるフラグ。
// これを立てないと act() 使用時に警告が出る。globalThis はブラウザの window / Node の global を共通に指す。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】テスト中に作ったルートとコンテナを記録しておき、afterEach でまとめてアンマウント・削除する。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】React 要素を新しい div に描画し、そのコンテナ要素を返すヘルパー。
function render(node: React.ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

// 【補足】各テスト後の後片付け。splice(0) で配列を空にしつつ中身を取り出し、DOM を元に戻す。
// vi.restoreAllMocks() で console.error のスパイ（spyOn）も元に戻す。
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

// 【補足】テスト用の子コンポーネント。explode が true なら描画中に例外を投げ、false なら正常な div を返す。
function Boom({ explode }: { explode: boolean }): React.ReactElement {
  if (explode) throw new Error('kaboom');
  return <div data-testid="ok">healthy</div>;
}

describe('ErrorBoundary', () => {
  // 【補足】例外が無ければ子がそのまま表示され、fallback は出ないことを確認する。
  it('renders children when nothing throws', () => {
    const container = render(
      <ErrorBoundary fallback={<div data-testid="fallback" />}>
        <Boom explode={false} />
      </ErrorBoundary>,
    );
    expect(container.querySelector('[data-testid="ok"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="fallback"]')).toBeNull();
  });

  // 【補足】子が例外を投げたら fallback に差し替わることを確認する。
  // console.error をモックで黙らせているのは、React が捕捉したエラーをコンソールに出力し、テストログが汚れるのを防ぐため。
  it('renders the fallback when a child throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const container = render(
      <ErrorBoundary fallback={<div data-testid="fallback">down</div>}>
        <Boom explode={true} />
      </ErrorBoundary>,
    );
    expect(container.querySelector('[data-testid="fallback"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="ok"]')).toBeNull();
  });

  // 【補足】fallback を関数で渡した場合、捕捉したエラーオブジェクトが引数で渡されることを確認する（message が表示される）。
  it('passes the captured error to a render-prop fallback', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const container = render(
      <ErrorBoundary
        fallback={(error) => <div data-testid="fallback">{error.message}</div>}
      >
        <Boom explode={true} />
      </ErrorBoundary>,
    );
    expect(
      container.querySelector('[data-testid="fallback"]')?.textContent,
    ).toBe('kaboom');
  });

  // 【補足】label を指定すると「[web-shell] <label> failed:」という接頭辞付きで console.error に記録されることを確認する。
  // どの部分（例: アシスタントのメッセージ）で壊れたかをログから特定できるようにするための仕様。
  it('logs the error with the configured label prefix', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <ErrorBoundary label="message:assistant" fallback={<div />}>
        <Boom explode={true} />
      </ErrorBoundary>,
    );
    expect(
      spy.mock.calls.some(
        ([first]) =>
          typeof first === 'string' &&
          first.includes('[web-shell] message:assistant failed:'),
      ),
    ).toBe(true);
  });

  // 【補足】resetKeys の挙動を 3 段階で確認する:
  // 1. resetKeys=[1] で子が例外 → fallback 表示
  // 2. 同じキー [1] のまま子が正常に戻っても、エラー状態は保持されたまま → fallback のまま
  // 3. キーを [2] に変える → エラー状態が解除され、子が再マウントされて正常表示
  // ストリーミング中のメッセージ更新などで自動復帰できることを保証するためのテスト。
  it('recovers when resetKeys change after an error', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        <ErrorBoundary
          resetKeys={[1]}
          fallback={<div data-testid="fallback" />}
        >
          <Boom explode={true} />
        </ErrorBoundary>,
      ),
    );
    expect(container.querySelector('[data-testid="fallback"]')).not.toBeNull();

    // Same key + now-healthy child: the boundary is still latched on the error,
    // so the fallback persists until a reset key actually changes.
    // 日本語
    // キーは同じ・子は正常に戻った状態: バウンダリはまだエラーを保持しているので、
    // リセットキーが実際に変化するまで fallback が表示され続ける。
    act(() =>
      root.render(
        <ErrorBoundary
          resetKeys={[1]}
          fallback={<div data-testid="fallback" />}
        >
          <Boom explode={false} />
        </ErrorBoundary>,
      ),
    );
    expect(container.querySelector('[data-testid="fallback"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="ok"]')).toBeNull();

    // Changed key clears the error and re-mounts the (now healthy) child.
    // 日本語
    // キーが変わるとエラーが解除され、（正常に戻った）子が再マウントされる。
    act(() =>
      root.render(
        <ErrorBoundary
          resetKeys={[2]}
          fallback={<div data-testid="fallback" />}
        >
          <Boom explode={false} />
        </ErrorBoundary>,
      ),
    );
    expect(container.querySelector('[data-testid="ok"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="fallback"]')).toBeNull();
  });

  // 【補足】同じ要素ツリー（キーも子も不変）で再描画しても fallback のままであることを確認する。
  // 壊れた子に対してリセット → 再び例外 → リセット…という無限ループが起きないことの保証。
  it('keeps showing the fallback when a stable broken child never changes', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    const tree = (
      <ErrorBoundary resetKeys={[1]} fallback={<div data-testid="fallback" />}>
        <Boom explode={true} />
      </ErrorBoundary>
    );
    act(() => root.render(tree));
    act(() => root.render(tree));
    expect(container.querySelector('[data-testid="fallback"]')).not.toBeNull();
  });
});
