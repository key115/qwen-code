/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: services/tips/ のバレル（barrel: まとめて再エクスポートする入口）モジュール。
// TipHistory（表示履歴）・selectTip（選択ロジック）・tipRegistry（ヒント候補一覧）を外部へ公開し、
// さらにセッション共有の TipHistory シングルトンを提供する。
// 主な利用元: packages/cli/src/ui/components/Tips.tsx（起動時ヒント）、
// packages/cli/src/ui/hooks/useContextualTips.ts（応答後ヒント）、
// packages/cli/src/ui/AppContainer.tsx、packages/cli/src/ui/commands/btwCommand.ts（/btw 使用回数の記録）。
import { TipHistory } from './tipHistory.js';

export { TipHistory } from './tipHistory.js';
export { selectTip } from './tipScheduler.js';
export {
  tipRegistry,
  type ContextualTip,
  type TipContext,
  type TipTrigger,
} from './tipRegistry.js';

/**
 * Shared TipHistory singleton for the session. Loaded once on first access
 * so both startup tips and post-response tips share the same state.
 *
 * 日本語
 * セッション内で共有する TipHistory のシングルトン。最初のアクセス時に一度だけ読み込むため、
 * 起動時ヒントと応答後ヒントが同じ状態（表示履歴）を共有できる。
 * 【補足】TipHistory.load() はセッション回数をインクリメントしてファイルに書き戻すため、
 * 複数回呼ぶと 1 回の起動でセッション数が二重に数えられてしまう。それを防ぐ意味でも遅延初期化
 * （lazy initialization）のモジュールスコープ変数に保持している（Java の static フィールドに相当）。
 */
let _tipHistory: TipHistory | null = null;
export function getTipHistory(): TipHistory {
  if (!_tipHistory) {
    _tipHistory = TipHistory.load();
  }
  return _tipHistory;
}

/**
 * Counts a /btw use toward the spinner tip. Only counts when tips already
 * loaded the history, so opting out of tips never touches the file.
 *
 * 日本語
 * /btw の使用 1 回をスピナー用ヒントのカウントに加算する。ヒント機能がすでに履歴を読み込んでいる
 * 場合のみ数えるので、ヒントを無効化したユーザーではファイルに一切触れない。
 * 【補足】`_tipHistory?.` はオプショナルチェーン: null なら何もせず undefined を返す
 * （Java の `if (x != null) x.method()` に相当）。呼び出し元は packages/cli/src/ui/commands/btwCommand.ts。
 */
export function recordBtwUse(): void {
  _tipHistory?.recordBtwUse();
}
