/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AssistantMessageRow.tsx のトランスクリプト用ビルド向け差し替え版。
// vite.lib.config.ts の TRANSCRIPT_STUBS で `--mode transcript` ビルド時にこちらが使われる。
// 本体版は React Context（AssistantMessageComponentContext）経由で Mod による描画差し替えを許すが、
// 読み取り専用トランスクリプト（`/export html`）では Mod 機能が無いので、AssistantMessage を
// AssistantMessageRow という名前で再エクスポートするだけにしている（Mod 関連コードをバンドルから外すため）。
// `export { A as B } from '...'` は ESM の再エクスポート構文で、別名を付けてそのまま公開する。
export { AssistantMessage as AssistantMessageRow } from './AssistantMessage';
