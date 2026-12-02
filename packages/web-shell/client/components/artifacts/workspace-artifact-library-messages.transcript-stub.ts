/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-artifact-library-messages.ts の「空」差し替え版（スタブ）。
// packages/web-shell/vite.lib.config.ts の TRANSCRIPT_STUBS で、transcript（読み取り専用の会話ログ表示）用
// ビルドのときだけ workspace-artifact-library-messages.ts がこのファイルに置き換えられる。transcript レンダラーは
// `/export html` の出力に埋め込まれてバイト数上限があるため、transcript で使われない
// ワークスペースの成果物（artifact）ライブラリの文言を空オブジェクトにして容量を削る。export 名は本体と揃える必要がある。
export const WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_EN = {};
export const WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_ZH = {};
export const WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_RU = {};
