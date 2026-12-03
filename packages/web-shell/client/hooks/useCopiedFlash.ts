/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コピーボタン押下後に一定時間だけ「コピーしました」
// 表示を出すための小さなフック。
// 主な利用側: client/components/MessageTimestamp.tsx、
// client/components/messages/AssistantMessage.tsx、
// client/components/messages/tools/ShellToolOutput.tsx など。
import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * The transient "copied" feedback every copy button shows: `flash()` turns
 * the flag on and schedules the reset. The pending reset is cleared on
 * unmount — a leaked timer fires after a test file's environment is torn
 * down and, since the unit suites fail on unhandled errors, turns an
 * all-green run red (`window is not defined` out of the reset callback).
 * A re-flash restarts the window instead of letting the older reset cut
 * the newer feedback short.
 *
 * 日本語
 * すべてのコピーボタンが表示する一時的な「コピー済み」フィードバック。
 * `flash()` はフラグを ON にし、リセット（OFF に戻す処理）を予約する。
 * 予約済みのリセットはアンマウント時に解除する。解除しないとタイマーが漏れ、
 * テストファイルの実行環境が破棄された後に発火してしまう。単体テストスイートは
 * 未処理エラーで失敗する設定なので、全テスト成功の実行が赤になる
 * （リセットのコールバックから `window is not defined` が発生する）。
 * 再度 flash した場合は表示時間を最初からやり直し、古いリセットが新しい
 * フィードバックを途中で打ち切らないようにする。
 * 【補足】戻り値はタプル型 `[copied, flash]`（ラベル付きタプル）。
 * 使用例: `const [copied, flash] = useCopiedFlash();` → クリック時に `flash()`。
 */
export function useCopiedFlash(
  resetMs = 2000,
): [copied: boolean, flash: () => void] {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  // 【補足】クリーンアップ関数だけを返す effect。依存配列 [] なのでアンマウント時に
  // 1 回だけ実行され、保留中のタイマーを解除する。
  useEffect(() => () => window.clearTimeout(timerRef.current), []);
  const flash = useCallback(() => {
    setCopied(true);
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), resetMs);
  }, [resetMs]);
  return [copied, flash];
}
