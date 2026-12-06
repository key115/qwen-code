// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ErrorBoundary } from './ErrorBoundary';
import { RootErrorFallback } from './RootErrorFallback';
import type { WebShellLanguage } from '../i18n';

// 【補足】このファイルの役割: RootErrorFallback（最上位のエラーバウンダリ（error boundary）が
// 描画失敗時に出す代替エラー画面）の単体テスト。
// 検証内容: 既定の英語文言 / 開発時だけ生のエラーメッセージを出すこと / zh-CN・zh-TW の文言 /
// retryMode（'reset' と 'reload'）によるボタンラベルの違い / ErrorBoundary と組み合わせたときに
// App の描画クラッシュを捕まえて白画面を防ぎ、「再試行」で回復できること。
// 本番での利用箇所: client/index.tsx（埋め込み用エントリ）、client/main.tsx（スタンドアロン）、
// components/WebShellTranscript.tsx など。

// 【補足】React に「act() 対応のテスト環境で動いている」と知らせるグローバルフラグ。
// これを立てないと act() 使用時に React が警告を出す。globalThis を型アサーション（as）で
// 一時的に拡張してプロパティを書き込んでいる（Java のようにクラス定義を変えずに済む TS の書き方）。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】ノードを新しい <div> に描画するヘルパー。描画先を mounted に記録しておき、
// afterEach でまとめてアンマウント・DOM から除去する（1 テスト内で複数回 mount してもよい）。
// afterEach では console.error のスパイ（vi.spyOn）と vi.stubEnv による環境変数の差し替えも元に戻す。
function mount(node: React.ReactNode): { container: HTMLElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  const entry = { container, root };
  mounted.push(entry);
  return entry;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Mirror the embeddable wiring in index.tsx: the boundary wraps the whole App
// and renders RootErrorFallback with an in-place retry. (The standalone entry
// main.tsx instead reloads when the daemon token survives a reload; that path
// is covered in main.test.tsx.)
//
// 日本語
// index.tsx の埋め込み用の配線をそのまま再現する: バウンダリが App 全体を包み、その場で
// 再試行（in-place retry）できる RootErrorFallback を描画する。（スタンドアロン用エントリの
// main.tsx は、デーモンのトークンが再読み込み後も残る場合にページを再読み込みする。その経路は
// main.test.tsx でテストしている。）
// 【補足】ErrorBoundary の fallback は (error, reset) を受け取る関数。reset を onRetry に渡すことで、
// 「再試行」ボタンでバウンダリのエラー状態をクリアし、子をもう一度描画させる。
function RootBoundary({
  children,
  language,
}: {
  children: React.ReactNode;
  language?: WebShellLanguage;
}) {
  return (
    <ErrorBoundary
      label="web-shell-root"
      fallback={(error, reset) => (
        <RootErrorFallback error={error} onRetry={reset} language={language} />
      )}
    >
      {children}
    </ErrorBoundary>
  );
}

describe('RootErrorFallback', () => {
  // language を省略したとき英語の文言（タイトルとボタン）が role="alert" 内に出ることを確認する。
  it('renders English copy by default', () => {
    const { container } = mount(
      <RootErrorFallback error={new Error('boom detail')} onRetry={() => {}} />,
    );
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Something went wrong');
    expect(alert?.textContent).toContain('Try again');
  });

  // 生のエラーメッセージは開発時（import.meta.env.DEV が true）だけ表示し、本番では出さない
  // ことを確認する。本番で内部情報（スタックやパスなど）を利用者に見せないためのセキュリティ上の配慮。
  // 【補足】vi.stubEnv は Vite の環境変数を一時的に差し替えるモック。afterEach の unstubAllEnvs で戻す。
  it('shows the raw error message only in dev, never in production', () => {
    vi.stubEnv('DEV', true);
    const dev = mount(
      <RootErrorFallback error={new Error('boom detail')} onRetry={() => {}} />,
    );
    expect(dev.container.textContent).toContain('boom detail');

    vi.stubEnv('DEV', false);
    const prod = mount(
      <RootErrorFallback error={new Error('boom detail')} onRetry={() => {}} />,
    );
    expect(prod.container.textContent).not.toContain('boom detail');
    // The user-facing copy still renders in production.
    // 利用者向けの文言は本番でも表示される。
    expect(prod.container.textContent).toContain('Something went wrong');
    expect(prod.container.textContent).toContain('Try again');
  });

  // 簡体字中国語（zh-CN）指定時のタイトルと、retryMode="reload" 時の「重新加载（再読み込み）」ラベル。
  it('renders zh-CN copy when language is zh-CN', () => {
    const { container } = mount(
      <RootErrorFallback
        error={new Error('x')}
        onRetry={() => {}}
        language="zh-CN"
        retryMode="reload"
      />,
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      '出了点问题',
    );
    expect(container.querySelector('button')?.textContent).toBe('重新加载');
  });

  // 繁体字中国語（zh-TW）でも同様に専用の文言が使われることを確認する。
  it('renders zh-TW copy when language is zh-TW', () => {
    const { container } = mount(
      <RootErrorFallback
        error={new Error('x')}
        onRetry={() => {}}
        language="zh-TW"
        retryMode="reload"
      />,
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      '出了點問題',
    );
    expect(container.querySelector('button')?.textContent).toBe('重新載入');
  });

  // App の描画中に例外が投げられても、画面が真っ白になる（white-screen）のではなく
  // バウンダリが捕まえてエラー画面を出すことを確認する。
  // 【補足】console.error をモックで黙らせているのは、React がバウンダリで捕まえた例外も
  // console.error に出力するため（テストログが汚れるのを防ぐだけで、検証には影響しない）。
  // この it は DEV を差し替えていないので、Vitest の既定（DEV=true）で生メッセージも表示される。
  it('catches an App-level render crash instead of white-screening', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    function BrokenApp(): React.ReactElement {
      throw new Error('app render exploded');
    }
    const { container } = mount(
      <RootBoundary>
        <BrokenApp />
      </RootBoundary>,
    );
    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('Something went wrong');
    expect(alert?.textContent).toContain('app render exploded');
  });

  // retryMode="reload" ではボタンが「Reload page」になる（ボタンの動作とラベルを一致させる）。
  it('labels the retry button as a reload when retryMode is reload', () => {
    const { container } = mount(
      <RootErrorFallback
        error={new Error('boom')}
        onRetry={() => {}}
        retryMode="reload"
      />,
    );
    expect(container.querySelector('button')?.textContent).toBe('Reload page');
  });

  it('renders the zh-CN retry label in the default reset mode', () => {
    // No retryMode: the embeddable call sites (index.tsx, WebShellTranscript)
    // rely on the 'reset' default this cell pins.
    // retryMode を指定しない: 埋め込み用の呼び出し箇所（index.tsx、WebShellTranscript）は
    // 既定値 'reset' に依存しており、このテストがその既定値を固定している（ラベルは「重试」）。
    const { container } = mount(
      <RootErrorFallback
        error={new Error('boom')}
        onRetry={() => {}}
        language="zh-CN"
      />,
    );
    expect(container.querySelector('button')?.textContent).toBe('重试');
  });

  // 原因が解消した後に「Try again」を押すと、エラー画面が消えて App が正常に描画されることを確認する。
  // 手順: (1) shouldThrow=true で描画 → エラー画面 (2) shouldThrow=false に切り替え
  // (3) 再試行ボタンをクリック → reset() で子を再描画 → 'recovered' が表示される。
  it('recovers when the user clicks "Try again" after the cause is gone', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // External switch the child reads at render time. The boundary's reset()
    // re-renders the children; flipping this before the click lets the now-
    // healthy App mount.
    // 子が描画時に読む外部スイッチ。バウンダリの reset() は子を再描画するので、クリック前に
    // これを切り替えておくと、正常になった App がマウントされる。
    let shouldThrow = true;
    function FlakyApp(): React.ReactElement {
      if (shouldThrow) throw new Error('transient');
      return <div data-testid="app">recovered</div>;
    }

    const { container } = mount(
      <RootBoundary>
        <FlakyApp />
      </RootBoundary>,
    );
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="app"]')).toBeNull();

    shouldThrow = false;
    const retryButton = container.querySelector('button');
    expect(retryButton).not.toBeNull();
    act(() => {
      retryButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(container.querySelector('[data-testid="app"]')?.textContent).toBe(
      'recovered',
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
