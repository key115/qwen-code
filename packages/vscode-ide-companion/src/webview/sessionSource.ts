/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: VS Code 拡張（IDE companion）が新しく開始するセッションに付ける
// 「作成元（source type）」の定数だけを定義する。
// webview/EmbeddedApp.tsx が web shell に sessionSourceType として渡す（既存セッションを再開する場合は渡さない）。
// これによりデーモン側・セッション一覧で「VS Code から作られたセッション」を区別できる【推測】。

/**
 * Creator attribution the companion stamps on every session it starts.
 *
 * 日本語
 * companion（この VS Code 拡張）が開始するすべてのセッションに刻印する「作成元」の識別子。
 */
export const VSCODE_SESSION_SOURCE_TYPE = 'vscode';
