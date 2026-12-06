// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { SessionLimitBanner } from './SessionLimitBanner';

// 【補足】このファイルの役割: SessionLimitBanner（同時に保持できるライブセッション数が
// デーモンの上限に達したときに入力欄付近へ出す警告バナー）の単体テスト。
// 上限到達メッセージが表示されること、「解放（release）」ボタンと「閉じる（×）」ボタンが
// それぞれ onRelease / onDismiss コールバックを 1 回ずつ呼ぶことを確認する。
// 本番での呼び出し元は client/App.tsx（onRelease で解放ダイアログを開く）。
// 【補足】テスト環境は先頭の `@vitest-environment jsdom` 指定により、Node.js 上で
// ブラウザ DOM を模擬する jsdom を使う（Java でいう Selenium なしの擬似 DOM のようなもの）。

describe('SessionLimitBanner', () => {
  let container: HTMLDivElement;
  let root: Root;

  // 【補足】各テストの前に空の <div> を document.body に追加し、React 18+ の
  // createRoot() でそこを描画先（ルート）にする。afterEach でアンマウントして DOM から外し、
  // テスト間で描画結果が残らないようにする。
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】英語ロケール（I18nProvider language="en"）でバナーを描画するヘルパー。
  // 引数を省略すると vi.fn()（呼び出し記録付きのモック関数。Mockito の mock() に近い）が
  // 既定値として使われ、戻り値で返すのでテスト側から呼び出し回数を検証できる。
  // act() は React の状態更新・描画を同期的に完了させるためのラッパー。
  function render(onRelease = vi.fn(), onDismiss = vi.fn()) {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionLimitBanner onRelease={onRelease} onDismiss={onDismiss} />
        </I18nProvider>,
      );
    });
    return { onRelease, onDismiss };
  }

  // 上限到達メッセージを表示し、解放ボタンと閉じるボタンがそれぞれ対応するコールバックを
  // ちょうど 1 回呼ぶことを確認する（ボタンの取り違えや二重呼び出しの回帰を防ぐ）。
  it('offers the release action and dismiss control', () => {
    const handlers = render();
    expect(container.textContent).toContain(
      'The live-session limit has been reached',
    );

    // 【補足】ボタンは DOM 上の並び順で [解放ボタン, 閉じるボタン] の 2 つ。
    // 配列の分割代入（destructuring）で先頭から順に取り出している。
    // `release?.click()` の `?.` はオプショナルチェーン（要素が無ければ何もしない）。
    const [release, dismiss] = container.querySelectorAll('button');
    act(() => release?.click());
    act(() => dismiss?.click());

    expect(handlers.onRelease).toHaveBeenCalledOnce();
    expect(handlers.onDismiss).toHaveBeenCalledOnce();
  });
});
