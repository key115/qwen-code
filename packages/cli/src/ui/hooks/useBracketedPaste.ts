/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect } from 'react';

// 【補足】このファイルの役割: 端末の「ブラケットペーストモード（bracketed paste mode）」を有効化する。
// このモードでは貼り付けたテキストが ESC[200~ … ESC[201~ で囲まれて届くため、
// 入力処理側（キー入力パーサ）が「手入力」と「貼り付け」を区別でき、貼り付け内の改行で
// 誤って送信されるのを防げる。呼び出し元: packages/cli/src/ui/AppContainer.tsx。

// 【補足】DEC プライベートモード 2004 を ON（h）/ OFF（l）にする ANSI エスケープシーケンス。
const ENABLE_BRACKETED_PASTE = '\x1b[?2004h';
const DISABLE_BRACKETED_PASTE = '\x1b[?2004l';

/**
 * Enables and disables bracketed paste mode in the terminal.
 *
 * This hook ensures that bracketed paste mode is enabled when the component
 * mounts and disabled when it unmounts or when the process exits.
 *
 * 日本語
 * 端末のブラケットペーストモードを有効化・無効化する。
 *
 * このフックは、コンポーネントのマウント時にブラケットペーストモードを有効にし、
 * アンマウント時またはプロセス終了時に無効にすることを保証する。
 *
 * 【補足】exit / SIGINT / SIGTERM にも cleanup を登録するのは、異常終了時にモードが残ると
 * CLI 終了後のシェルで貼り付けに余計な制御文字が混ざってしまうため。
 */
export const useBracketedPaste = () => {
  const cleanup = () => {
    process.stdout.write(DISABLE_BRACKETED_PASTE);
  };

  useEffect(() => {
    process.stdout.write(ENABLE_BRACKETED_PASTE);

    process.on('exit', cleanup);
    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);

    return () => {
      cleanup();
      process.removeListener('exit', cleanup);
      process.removeListener('SIGINT', cleanup);
      process.removeListener('SIGTERM', cleanup);
    };
  }, []);
};
