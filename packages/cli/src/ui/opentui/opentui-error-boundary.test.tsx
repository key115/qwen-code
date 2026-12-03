/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: opentui-error-boundary.tsx（OpenTUI 版 React エラーバウンダリ）の単体テスト。
// React を実際に描画せず、クラスのインスタンスを直接 new して静的メソッド
// getDerivedStateFromError / componentDidCatch / render を個別に呼び出して検証する。
// 検証対象は (1) throw された値の Error への正規化、(2) 終了時再出力用ストア
// （consumeLastRenderError、start-opentui-ui.tsx の終了処理が読む）への記録条件、
// (3) onError コールバック、(4) 通常時/エラー時の render の切り替え。
import { describe, expect, it, vi } from 'vitest';

// The module under test emits a top-level `@opentui/react/jsx-runtime` import
// (via its `@jsxImportSource` pragma); stub it with a plain factory so loading
// it does not initialize the native OpenTUI FFI, which is unavailable in the
// node test env. These tests never exercise the built-in box/text fallback.
//
// 日本語
// テスト対象モジュールは `@jsxImportSource` プラグマにより、トップレベルで
// `@opentui/react/jsx-runtime` を import する。これを単純なファクトリでスタブ化し、
// 読み込み時にネイティブの OpenTUI FFI（Node のテスト環境では使えない）が初期化されないようにする。
// このテストでは組み込みの box/text フォールバック表示は実行しない。
// 【補足】jsx() は { type, props } のただのオブジェクトを返すだけ。vi.mock は import より先に
// 巻き上げ（hoist）られるので、下の import 時点でスタブが有効になっている。
vi.mock('@opentui/react/jsx-runtime', () => {
  const jsx = (type: unknown, props: unknown) => ({ type, props });
  return { jsx, jsxs: jsx, Fragment: Symbol.for('fragment') };
});
vi.mock('@opentui/react/jsx-dev-runtime', () => {
  const jsxDEV = (type: unknown, props: unknown) => ({ type, props });
  return { jsx: jsxDEV, jsxs: jsxDEV, Fragment: Symbol.for('fragment') };
});
// theme.ts pulls in @opentui/core (native FFI) to build its syntax theme; stub
// C so the module under test imports cleanly in the node test env.
// theme.ts は構文ハイライト用テーマを作るために @opentui/core（ネイティブ FFI）を読み込む。
// テスト対象が Node のテスト環境で問題なく import できるよう、色定数 C をスタブ化する。
// 【補足】Proxy により C.どんなキー でも '#ffffff' が返るので、個々の色名を列挙しなくて済む。
vi.mock('./theme.js', () => ({
  C: new Proxy(
    {},
    {
      get: () => '#ffffff',
    },
  ),
}));

import {
  OpenTuiErrorBoundary,
  consumeLastRenderError,
} from './opentui-error-boundary.js';

// 【補足】React に描画させず、エラーバウンダリのインスタンスを直接生成するヘルパー。
// Partial<...> で必要な props だけ上書きできる（children は必須なので null を既定値にする）。
function makeInstance(
  props: Partial<React.ComponentProps<typeof OpenTuiErrorBoundary>> = {},
) {
  return new OpenTuiErrorBoundary({
    children: null,
    ...props,
  } as React.ComponentProps<typeof OpenTuiErrorBoundary>);
}

const info = { componentStack: '' };

describe('OpenTuiErrorBoundary', () => {
  // 【補足】JS は文字列なども throw できるため、Error 以外の値も Error に包んで state に入ることを確認する。
  it('normalizes the thrown value and stores it in derived state', () => {
    const thrown = new Error('boom');
    expect(OpenTuiErrorBoundary.getDerivedStateFromError(thrown)).toEqual({
      error: thrown,
    });
    expect(OpenTuiErrorBoundary.getDerivedStateFromError('string')).toEqual({
      error: new Error('string'),
    });
  });

  // 【補足】recordForExitEcho は最上位の致命的バウンダリ（opentui-app-shell.tsx）だけが true にする。
  // true のときだけ終了時に stderr へ再出力するエラーとして記録され、個別の履歴アイテム用
  // （回復可能な）バウンダリのエラーは記録されないことを確認する。記録されてしまうと、
  // 一部の描画失敗だけで終了時に致命的エラーのように表示されてしまう。
  it('records the error for exit echo only when the flag is set', () => {
    consumeLastRenderError(); // drain any prior value （以前のテストで残った値を捨てておく）

    const fatal = makeInstance({ recordForExitEcho: true });
    fatal.componentDidCatch(new Error('fatal-boom'), info);
    expect(consumeLastRenderError()?.message).toBe('fatal-boom');
    // consume clears the store.
    // consume を呼ぶとストアはクリアされる（2 回目は undefined）。
    expect(consumeLastRenderError()).toBeUndefined();

    const recoverable = makeInstance({ recordForExitEcho: false });
    recoverable.componentDidCatch(new Error('soft-boom'), info);
    expect(consumeLastRenderError()).toBeUndefined();
  });

  it('invokes onError with the normalized error and info', () => {
    const onError = vi.fn();
    const instance = makeInstance({ onError });
    const err = new Error('logged');
    instance.componentDidCatch(err, info);
    expect(onError).toHaveBeenCalledWith(err, info);
  });

  // 【補足】エラーが無ければ children（ここでは null）をそのまま返す。
  it('renders children while there is no error', () => {
    const instance = makeInstance();
    instance.state = { error: null };
    expect(instance.render()).toBeNull();
  });

  // 【補足】エラー時は独自 fallback が (error, reset) で呼ばれ、その戻り値が描画結果になることを確認。
  // fallback は reset.name を返すので、out が 'reset'（関数名）なら reset 関数が渡されたと分かる。
  it('calls a custom fallback with the error and a reset callback', () => {
    const fallback = vi.fn((_error: Error, reset: () => void) => reset.name);
    const instance = makeInstance({ fallback });
    instance.state = { error: new Error('shown') };
    const out = instance.render();
    expect(fallback).toHaveBeenCalledTimes(1);
    const [arg0, arg1] = fallback.mock.calls[0];
    expect((arg0 as Error).message).toBe('shown');
    expect(typeof arg1).toBe('function');
    expect(out).toBe('reset');
  });
});
