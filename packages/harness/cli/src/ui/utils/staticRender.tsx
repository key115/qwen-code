/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useLayoutEffect } from 'react';
import { PassThrough } from 'node:stream';
import { renderSync, useApp } from '../../ink/index.js';

/**
 * Wrapper component that exits Ink after a single render frame.
 * Uses useLayoutEffect to ensure React's commit phase completes before exiting.
 */
// 1 フレームの描画後に Ink を終了するラッパー。
// useLayoutEffect を使い、React のコミット段階が完了してから終了する。
function RenderOnceAndExit({ children }: { children: React.ReactNode }) {
  const { exit } = useApp();
  useLayoutEffect(() => {
    const timer = setTimeout(exit, 0);
    return () => clearTimeout(timer);
  }, [exit]);
  return <>{children}</>;
}

/**
 * Renders a React node to a string with ANSI escape codes (for terminal output).
 * Uses Ink's rendering engine with a PassThrough stream for headless operation.
 */
// React ノードを端末に出力できる ANSI エスケープコード付きの文字列に描画する。
// ヘッドレスでも動くよう、PassThrough ストリームを介して Ink の描画エンジンを使う。
export async function renderToAnsiString(
  node: React.ReactNode,
  columns?: number,
): Promise<string> {
  let pendingOutput = '';
  let lastFrame = '';

  // Capture all writes. Set .columns so Ink picks up a chosen width
  // instead of PassThrough's undefined -> 80 fallback.
  // すべての書き込みを記録する。
  // .columns を設定し、PassThrough の幅が undefined のときに使われる既定値 80 の代わりに、指定した幅を Ink が取得できるようにする。
  const stream = new PassThrough();
  if (columns !== undefined) {
    (stream as unknown as { columns: number }).columns = columns;
  }
  stream.on('data', (chunk: Buffer) => {
    pendingOutput += chunk.toString();
  });

  const instance = renderSync(<RenderOnceAndExit>{node}</RenderOnceAndExit>, {
    stdout: stream as unknown as NodeJS.WriteStream,
    patchConsole: false,
    onFrame: () => {
      // Non-TTY frames contain the whole tree. Keep the latest complete frame
      // after layout settles, regardless of terminal synchronization support.
      // 非 TTY の各フレームにはツリー全体が含まれる。
      // 端末の同期機能の有無を問わず、レイアウトが落ち着いた後の最後の完全なフレームを保つ。
      lastFrame = pendingOutput;
      pendingOutput = '';
    },
  });

  try {
    await instance.waitUntilExit();
    // Ignore unmount's terminal cleanup writes and end each exported chunk
    // with a newline so adjacent chunks stay on separate lines.
    // アンマウントに伴う端末の後始末の書き込みは無視する。
    // エクスポートする各チャンクの末尾に改行を付け、連続するチャンクが別々の行になるようにする。
    return lastFrame ? `${lastFrame}\n` : '';
  } finally {
    instance.cleanup();
    stream.destroy();
  }
}
