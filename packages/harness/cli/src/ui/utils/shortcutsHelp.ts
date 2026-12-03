/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command } from '../key/keyMatchers.js';
import type { Key } from '../hooks/useKeypress.js';
import { useKeyMatchers } from '../hooks/useKeyMatchers.js';

// 【補足】このファイルの役割: ショートカット一覧（ヘルプ）表示中に押されたキーが
// 「ヘルプを閉じるべきキー」かどうかを判定する関数を返す React フック。
// InputPrompt.tsx から使われる。登録済みのいずれかのコマンド（Command の全値）に一致する
// キーが押されたら、そのキーの本来の操作を優先してヘルプを閉じる、という判断に使う。
// 【補足】名前が use で始まるのは React フック（hook）の規約。内部で useKeyMatchers()
// （現在のキー割り当て設定を読むフック）を呼ぶため、コンポーネントの描画中にしか呼べない。
export function useIsHelpDismissKey(): (key: Key) => boolean {
  const keyMatchers = useKeyMatchers();
  return (key: Key) =>
    Object.values(Command).some((command) => keyMatchers[command](key));
}
