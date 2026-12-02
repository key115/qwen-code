/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Cmd+B (macOS) / Ctrl+B toggles the session sidebar (#5074), mirroring the
 * convention editors like VS Code use. Plain modifier+B only: Shift/Alt
 * variants stay available to the browser and other bindings, and
 * Cmd+Ctrl combined presses are rejected as ambiguous.
 *
 * 日本語
 * Cmd+B（macOS）/ Ctrl+B でセッションサイドバーの表示を切り替える（#5074）。VS Code などのエディタの
 * 慣習に合わせている。修飾キー＋B 単体のみを受け付け、Shift/Alt 付きの組み合わせはブラウザや他の
 * キーバインドのために残す。Cmd と Ctrl を同時に押した場合は曖昧なので拒否する。
 *
 * 【補足】client/App.tsx の keydown ハンドラから呼ばれる。最後の `metaKey !== ctrlKey` は
 * 「どちらか一方だけが押されている」（排他的論理和）を表し、両方/どちらもなしの場合は false になる。
 * Caps Lock 時を考慮して 'B' も受け付ける。
 */
export function isSidebarToggleShortcut(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): boolean {
  if (event.key !== 'b' && event.key !== 'B') return false;
  if (event.altKey || event.shiftKey) return false;
  return event.metaKey !== event.ctrlKey;
}
