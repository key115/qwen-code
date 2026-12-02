/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: アプリ初期化中に発生した認証エラー（API キー不足や OAuth 失敗など）を、
// 起動後に一度だけユーザーへ通知するためのフック。通常は onAuthError で認証ダイアログを開くなどの処理が行われる。
// 主な呼び出し元: ui/AppContainer.tsx（OpenTUI 版の ui/opentui/opentui-app-shell.tsx は同等の処理を独自に行う）。
import { useEffect, useRef } from 'react';

/**
 * Hook that handles initialization authentication error only once.
 * This ensures that if an auth error occurred during app initialization,
 * it is reported to the user exactly once, even if the component re-renders.
 *
 * 日本語
 * 初期化時の認証エラーを一度だけ処理するフック。
 * アプリ初期化中に認証エラーが起きていた場合、コンポーネントが再レンダリングされても
 * ユーザーへの通知がちょうど 1 回だけ行われることを保証する。
 *
 * @param authError - The authentication error from initialization, or null if no error.（初期化時の認証エラー。エラーがなければ null）
 * @param onAuthError - Callback function to handle the authentication error.（認証エラーを処理するコールバック関数）
 *
 * @example
 * ```tsx
 * useInitializationAuthError(
 *   initializationResult.authError,
 *   onAuthError
 * );
 * ```
 */
export const useInitializationAuthError = (
  authError: string | null,
  onAuthError: (error: string) => void,
): void => {
  const hasHandled = useRef(false);
  const authErrorRef = useRef(authError);
  const onAuthErrorRef = useRef(onAuthError);

  // Update refs to always use latest values
  // 常に最新の値を使えるよう ref を更新する。
  // 【補足】hasHandled は一度処理したら true のままなので、以後 authError が変わっても再通知しない。
  authErrorRef.current = authError;
  onAuthErrorRef.current = onAuthError;

  useEffect(() => {
    if (hasHandled.current) {
      return;
    }

    if (authErrorRef.current) {
      hasHandled.current = true;
      onAuthErrorRef.current(authErrorRef.current);
    }
  }, [authError, onAuthError]);
};
