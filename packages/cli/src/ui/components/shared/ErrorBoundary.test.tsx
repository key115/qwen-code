/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ErrorBoundary（React の描画中に子コンポーネントが投げた例外を捕まえ、
// 画面全体をクラッシュさせずに代替表示（fallback）を出すコンポーネント）のテスト。
// Java で言えば描画ツリーに対する try/catch に相当する。検証内容は、既定/独自 fallback、onError 通知、
// reset() による復帰、Error 以外の throw 値の正規化、そして終了時再表示用の記録
// （consumeLastRenderError。ui/startInteractiveUI.tsx が終了処理で読み出す）の有無。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from 'ink-testing-library';
import { act } from 'react';
import { Text } from 'ink';
import { ErrorBoundary, consumeLastRenderError } from './ErrorBoundary.js';

// A child that throws during render to trip the boundary.
// 描画中に例外を投げてバウンダリーを発動させる子コンポーネント。
const Thrower = ({ message }: { message: string }) => {
  throw new Error(message);
};

// A child that throws a non-Error value (string).
// Error 以外の値（文字列）を throw する子コンポーネント。JavaScript では任意の値を throw できる。
const StringThrower = ({ message }: { message: string }) => {
  throw message;
};

describe('ErrorBoundary', () => {
  // React logs caught render errors to console.error; silence it so the test
  // output stays clean (the boundary catching the error is the point).
  //
  // 日本語
  // React は捕捉した描画エラーを console.error に出力するので、テスト出力が汚れないよう黙らせる
  // （バウンダリーがエラーを捕まえること自体が検証対象なので、ログは不要）。
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('renders children when no error is thrown', () => {
    const { lastFrame } = render(
      <ErrorBoundary>
        <Text>healthy child</Text>
      </ErrorBoundary>,
    );
    expect(lastFrame()).toContain('healthy child');
  });

  it('catches a render error and shows the default fallback with the message', () => {
    const { lastFrame } = render(
      <ErrorBoundary>
        <Thrower message="kaboom" />
      </ErrorBoundary>,
    );
    const output = lastFrame() ?? '';
    expect(output).toContain('Something went wrong while rendering.');
    expect(output).toContain('kaboom');
  });

  it('renders a custom fallback with the caught error', () => {
    const { lastFrame } = render(
      <ErrorBoundary fallback={(error) => <Text>custom: {error.message}</Text>}>
        <Thrower message="boom" />
      </ErrorBoundary>,
    );
    expect(lastFrame()).toContain('custom: boom');
  });

  it('calls onError with the error and component stack', () => {
    const onError = vi.fn();
    render(
      <ErrorBoundary onError={onError}>
        <Thrower message="logged" />
      </ErrorBoundary>,
    );
    expect(onError).toHaveBeenCalledTimes(1);
    const [error, info] = onError.mock.calls[0];
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('logged');
    // React passes an ErrorInfo with a componentStack string.
    // React は componentStack（どのコンポーネント階層で起きたかを示す文字列）を含む ErrorInfo を渡す。
    expect(typeof (info as { componentStack?: unknown }).componentStack).toBe(
      'string',
    );
  });

  // 【補足】fallback に渡される reset() を呼ぶとエラー状態が解除され、原因が解消していれば
  // 子ツリーが正常に再描画されることを確認する。act() は React の状態更新を同期的に反映させるためのラッパー。
  it('reset clears the error state so children can recover', () => {
    let shouldThrow = true;
    let capturedReset: (() => void) | undefined;
    const Maybe = () => {
      if (shouldThrow) {
        throw new Error('transient');
      }
      return <Text>recovered</Text>;
    };
    const tree = (
      <ErrorBoundary
        fallback={(error, reset) => {
          capturedReset = reset;
          return <Text>err: {error.message}</Text>;
        }}
      >
        <Maybe />
      </ErrorBoundary>
    );
    const { lastFrame, rerender } = render(tree);
    expect(lastFrame()).toContain('err: transient');

    // The offending condition clears, then reset() drops the boundary's error
    // state and the subtree re-renders successfully.
    //
    // 日本語
    // 例外の原因が解消された後に reset() を呼ぶと、バウンダリーのエラー状態が破棄され、
    // 子ツリーが正常に再描画される。
    shouldThrow = false;
    act(() => {
      capturedReset?.();
    });
    rerender(tree);
    expect(lastFrame()).toContain('recovered');
  });

  it('normalizes a non-Error thrown value to an Error instance', () => {
    const onError = vi.fn();
    const { lastFrame } = render(
      <ErrorBoundary onError={onError}>
        <StringThrower message="string error" />
      </ErrorBoundary>,
    );
    // The fallback renders the stringified value.
    // fallback には文字列化した値が表示される。
    expect(lastFrame()).toContain('string error');
    // onError receives a proper Error instance, not the raw string.
    // onError には生の文字列ではなく、正しい Error インスタンスが渡される（受け手が .message 等を安全に使えるように）。
    expect(onError).toHaveBeenCalledTimes(1);
    const [error] = onError.mock.calls[0];
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('string error');
  });

  // 【補足】recordForExitEcho 付きのバウンダリーは、エラーをモジュール内に保存する。
  // VP（代替画面）モードでは終了時に代替画面が消えてエラー表示も見えなくなるため、
  // 終了後のメイン画面へ再表示（echo）するのに使う。consumeLastRenderError() は 1 回読むと消える。
  it('stores the error for consumeLastRenderError (VP main-screen echo)', () => {
    // Drain any leftover state from prior tests.
    // 以前のテストで残った状態を読み捨てて空にする（モジュールレベルの変数はテスト間で共有されるため）。
    consumeLastRenderError();

    const onError = vi.fn();
    render(
      <ErrorBoundary recordForExitEcho onError={onError}>
        <Thrower message="vp crash" />
      </ErrorBoundary>,
    );

    expect(onError).toHaveBeenCalledTimes(1);
    const err = consumeLastRenderError();
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toBe('vp crash');
    // Second call returns undefined (consumed).
    // 2 回目の呼び出しは undefined を返す（すでに取り出し済み）。
    expect(consumeLastRenderError()).toBeUndefined();
  });

  it('does not store the error without recordForExitEcho (non-fatal boundary)', () => {
    // A boundary that handles the error itself (e.g. the transcript view)
    // must not feed the exit-time echo: the app continues normally, so a
    // later /quit should not print a spurious "Rendering error".
    //
    // 日本語
    // エラーを自分で処理するバウンダリー（例: トランスクリプト表示）は、終了時の再表示に
    // エラーを渡してはならない。アプリは通常どおり動き続けるので、後で /quit したときに
    // 紛らわしい「Rendering error」が出力されないようにするため。
    consumeLastRenderError();

    const onError = vi.fn();
    render(
      <ErrorBoundary onError={onError}>
        <Thrower message="handled inline" />
      </ErrorBoundary>,
    );

    expect(onError).toHaveBeenCalledTimes(1);
    expect(consumeLastRenderError()).toBeUndefined();
  });
});
