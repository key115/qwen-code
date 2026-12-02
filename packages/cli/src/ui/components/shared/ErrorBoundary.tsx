/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Ink（React ベースの端末 UI ライブラリ）のコンポーネントツリー用の
// エラーバウンダリー（Error Boundary）を提供する。子孫コンポーネントの描画中に例外が起きても
// CLI 全体をクラッシュさせず、代替表示（fallback）に置き換える。
// 主な利用元: ui/startInteractiveUI.tsx（最上位の致命的バウンダリー、recordForExitEcho 付き）、
// messages/ConversationMessages.tsx、agent-view/AgentChatView.tsx、ModBand.tsx。
// 終了時に consumeLastRenderError() で最後のエラーを取り出し、メイン画面へ表示し直す仕組みも持つ。
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { sanitizeTerminalText } from '../../utils/textUtils.js';

// 【補足】JavaScript では Error 以外の値（文字列など）も throw できるため、
// unknown 型で受け取って必ず Error オブジェクトにそろえる。
function normalizeError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  return new Error(String(error));
}

/**
 * Module-level store for the last rendering error. The cleanup chain in
 * startInteractiveUI.tsx reads this after `instance.unmount()` leaves the
 * alternate screen, so the message can be echoed to the *main* screen buffer
 * where it survives after the process exits. Without this, VP / alternate-
 * screen mode discards the fallback UI on teardown and the user sees nothing.
 *
 * 日本語
 * 最後に発生した描画エラーを保持するモジュールレベルの保存場所。startInteractiveUI.tsx の
 * 後始末処理が `instance.unmount()` で代替画面（alternate screen）を抜けた後にこれを読み、
 * プロセス終了後も残る *メイン* 画面バッファにメッセージを出し直す。これが無いと、
 * VP（仮想ビューポート）/ 代替画面モードでは終了時にフォールバック UI ごと破棄され、
 * ユーザーには何も見えない。
 */
let lastRenderError: Error | undefined;

// 【補足】保存済みエラーを取り出して同時にクリアする（1 回だけ消費される）。
// ui/startInteractiveUI.tsx の終了処理から呼ばれる。
export function consumeLastRenderError(): Error | undefined {
  const err = lastRenderError;
  lastRenderError = undefined;
  return err;
}

interface ErrorBoundaryProps {
  children: ReactNode;
  /**
   * Custom fallback renderer. Receives the caught error and a `reset` callback
   * that clears the boundary's error state (e.g. to retry after the offending
   * data has changed). When omitted, a minimal default message is shown.
   *
   * 日本語
   * 独自のフォールバック描画関数。捕捉したエラーと、バウンダリーのエラー状態をクリアする
   * `reset` コールバックを受け取る（例: 原因となったデータが変わった後で再試行するため）。
   * 省略時は最小限の既定メッセージを表示する。
   */
  fallback?: (error: Error, reset: () => void) => ReactNode;
  /** Optional side-effecting hook for logging the error. （エラーをログ出力するための任意の副作用フック） */
  onError?: (error: Error, info: ErrorInfo) => void;
  /**
   * When true, the caught error is stored in the module-level
   * `lastRenderError` so the cleanup chain in startInteractiveUI.tsx can
   * echo it to stderr after leaving the alternate screen. Only the fatal
   * top-level boundary should set this; non-fatal boundaries (e.g. the
   * transcript view) recover and the app continues.
   *
   * 日本語
   * true のとき、捕捉したエラーをモジュールレベルの `lastRenderError` に保存し、
   * startInteractiveUI.tsx の後始末処理が代替画面を抜けた後に stderr へ出し直せるようにする。
   * これを設定すべきなのは致命的な最上位バウンダリーだけ。致命的でないバウンダリー
   * （例: トランスクリプト表示）は回復してアプリが継続する。
   */
  recordForExitEcho?: boolean;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * React error boundary for the Ink tree. Catches render-time errors in its
 * subtree and shows a fallback instead of letting the exception propagate and
 * crash the whole CLI. The CLI UI otherwise has no error boundary, so any
 * unexpected history-item shape in a full-detail render path (transcript) would
 * take the process down.
 *
 * 日本語
 * Ink ツリー用の React エラーバウンダリー。サブツリーで描画時に発生したエラーを捕捉し、
 * 例外が伝播して CLI 全体がクラッシュする代わりにフォールバックを表示する。
 * CLI の UI には他にエラーバウンダリーが無いため、詳細表示の描画経路（トランスクリプト）で
 * 想定外の形の履歴アイテムが来るとプロセスごと落ちてしまう。
 *
 * 【補足】React のエラーバウンダリーは現在もクラスコンポーネントでしか書けない
 * （関数コンポーネント＋フックには相当する API が無い）。そのため Component を継承している。
 * 処理の流れ:
 *   1. 子の描画で例外 → static getDerivedStateFromError() が state.error を設定
 *      （次の render でフォールバックを表示させる）
 *   2. componentDidCatch() で副作用（lastRenderError への記録、onError 呼び出し）を実行
 *   3. reset() が呼ばれると state.error を null に戻し、再び children を描画する
 */
export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  // 【補足】`override` は TypeScript の修飾子で、親クラスのメンバーを上書きしていることを明示する
  // （Java の @Override に相当。noImplicitOverride 設定で必須になる）。
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: normalizeError(error) };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    const normalized = normalizeError(error);
    if (this.props.recordForExitEcho) {
      lastRenderError = normalized;
    }
    this.props.onError?.(normalized, info);
  }

  // 【補足】アロー関数のクラスフィールドにすることで this がインスタンスに束縛され、
  // fallback にそのままコールバックとして渡せる（Java のメソッド参照に近い感覚）。
  private readonly reset = () => {
    this.setState({ error: null });
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (error) {
      if (this.props.fallback) {
        return this.props.fallback(error, this.reset);
      }
      // Intentionally un-translated: this is a generic last-resort message for
      // callers that pass no `fallback` (the transcript passes its own,
      // localized one). It renders while the subtree is already crashing —
      // pulling in the i18n layer here risks a second failure inside the
      // boundary — so keep it a plain, dependency-free English string.
      //
      // 日本語
      // あえて翻訳していない: これは `fallback` を渡さない呼び出し元向けの汎用的な最終手段の
      // メッセージ（トランスクリプトは自前のローカライズ済みフォールバックを渡す）。
      // サブツリーがすでにクラッシュしている最中に描画されるため、ここで i18n 層を読み込むと
      // バウンダリー内で 2 度目の失敗を起こす危険がある。だから依存のない素の英語文字列にしている。
      // 【補足】sanitizeTerminalText はエラーメッセージ内の制御文字（エスケープシーケンス等）を
      // 除去し、端末表示を壊したり不正な制御をされたりするのを防ぐ。
      return (
        <Box flexDirection="column">
          <Text color={theme.status.error} bold>
            Something went wrong while rendering.
          </Text>
          <Text color={theme.text.secondary}>
            {sanitizeTerminalText(error.message)}
          </Text>
        </Box>
      );
    }
    return this.props.children;
  }
}
