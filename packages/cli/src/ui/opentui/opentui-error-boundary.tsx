/* eslint-disable react/no-unknown-property */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
/** @jsxImportSource @opentui/react */

/**
 * OpenTUI error boundary — the renderer-neutral counterpart of the ink
 * `components/shared/ErrorBoundary.tsx`. It catches render-time errors in its
 * subtree so an unexpected history-item shape cannot take the whole CLI down,
 * and mirrors the ink behavior the exit chain relies on: the fatal top-level
 * boundary records the error in a module store so the (Batch 6) teardown can
 * echo it to stderr after the screen is restored.
 *
 * 日本語
 * OpenTUI 用のエラーバウンダリ。ink の `components/shared/ErrorBoundary.tsx` に対応する、
 * レンダラー非依存の対応物である。子孫ツリーで描画中に発生したエラーを捕捉し、
 * 想定外の形の履歴アイテムが CLI 全体を落とさないようにする。また、終了処理の連鎖が
 * 依存している ink の挙動も再現する。つまり最上位の致命的エラー用バウンダリは、
 * エラーをモジュールレベルのストアに記録し、（Batch 6 の）後始末処理が画面を復元した後に
 * それを stderr へ出力し直せるようにする。
 *
 * 【補足】このファイルの役割: React のエラーバウンダリ（クラスコンポーネントでのみ実装可能な
 * 仕組み）。主な利用箇所は packages/cli/src/ui/opentui/transcript-view.tsx（履歴アイテムを
 * 個別に包む）。consumeLastRenderError() は packages/cli/src/ui/opentui/start-opentui-ui.tsx
 * の終了処理から呼ばれる。Java の try-catch と違い、React の描画（render）中の例外だけを
 * 捕捉し、イベントハンドラや非同期処理の例外は捕捉しない点に注意。
 */

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { C } from './theme.js';
import { sanitizeTerminalText } from '../utils/textUtils.js';

// 【補足】JS では Error 以外の値（文字列など）も throw できるため、unknown を必ず Error に揃える。
function normalizeError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  return new Error(String(error));
}

/**
 * Module-level store for the last rendering error. The exit chain reads this
 * after the React tree is torn down, so the message survives even when the
 * fallback was drawn on an alternate screen and discarded on teardown.
 *
 * 日本語
 * 最後に発生した描画エラーを保持するモジュールレベルのストア。終了処理の連鎖は React ツリーの
 * 破棄後にこれを読むので、フォールバック表示が代替画面（alternate screen）に描かれて
 * 後始末で消えてしまった場合でも、メッセージは失われない。
 */
let lastRenderError: Error | undefined;

// 【補足】取り出すと同時にクリアする（1 回だけ消費できる）。同じエラーを二重に出力しないため。
export function consumeLastRenderError(): Error | undefined {
  const err = lastRenderError;
  lastRenderError = undefined;
  return err;
}

interface OpenTuiErrorBoundaryProps {
  children: ReactNode;
  /**
   * Custom fallback renderer. Receives the caught error and a `reset` callback
   * that clears the boundary's error state. When omitted, a minimal
   * dependency-free message is shown.
   *
   * 日本語
   * 独自のフォールバック描画関数。捕捉したエラーと、バウンダリのエラー状態をクリアする
   * `reset` コールバックを受け取る。省略時は依存の無い最小限のメッセージを表示する。
   */
  fallback?: (error: Error, reset: () => void) => ReactNode;
  /** Optional side-effecting hook for logging the error. （エラーをログ出力するための任意の副作用フック） */
  onError?: (error: Error, info: ErrorInfo) => void;
  /**
   * When true, the caught error is stored so the exit chain can echo it after
   * teardown. Only the fatal top-level boundary should set this.
   *
   * 日本語
   * true のとき、捕捉したエラーを保存して、終了処理の連鎖が後始末の後にそれを出力できる
   * ようにする。これを設定すべきなのは最上位の致命的エラー用バウンダリだけである。
   */
  recordForExitEcho?: boolean;
}

interface OpenTuiErrorBoundaryState {
  error: Error | null;
}

export class OpenTuiErrorBoundary extends Component<
  OpenTuiErrorBoundaryProps,
  OpenTuiErrorBoundaryState
> {
  override state: OpenTuiErrorBoundaryState = { error: null };

  // 【補足】React のエラーバウンダリの 2 つのライフサイクル:
  //   - getDerivedStateFromError: 描画フェーズで呼ばれ、次の描画用の state を返す（副作用禁止）
  //   - componentDidCatch: コミットフェーズで呼ばれ、ログ記録などの副作用を行う
  // `override` は TypeScript の noImplicitOverride に対応する修飾子（Java の @Override 相当）。
  static getDerivedStateFromError(error: unknown): OpenTuiErrorBoundaryState {
    return { error: normalizeError(error) };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    const normalized = normalizeError(error);
    if (this.props.recordForExitEcho) {
      lastRenderError = normalized;
    }
    this.props.onError?.(normalized, info);
  }

  private readonly reset = () => {
    this.setState({ error: null });
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (error) {
      if (this.props.fallback) {
        return this.props.fallback(error, this.reset);
      }
      // Intentionally un-translated: a generic last-resort message shown while
      // the subtree is already crashing — pulling in i18n here risks a second
      // failure inside the boundary.
      // 意図的に翻訳していない。これは子孫ツリーが既にクラッシュしている最中に表示する
      // 汎用的な最終手段のメッセージであり、ここで i18n を持ち込むとバウンダリ内で
      // 二次障害を起こす危険がある。
      // 【補足】attributes={1} は OpenTUI のテキスト属性ビットで太字（BOLD）。
      // エラーメッセージは sanitizeTerminalText で端末制御文字を無害化してから表示する。
      return (
        <box flexDirection="column">
          <text fg={C.red} attributes={1}>
            {'Something went wrong while rendering.'}
          </text>
          <text fg={C.dim}>{sanitizeTerminalText(error.message)}</text>
        </box>
      );
    }
    return this.props.children;
  }
}
