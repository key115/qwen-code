/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話履歴中のツール結果を自動的に消去（マイクロコンパクション）する
// 機能の既定しきい値を定義する。依存の無い独立ファイルにしているのは、microcompact.ts が値を得るために
// 巨大な config.ts を import せずに済むようにするため【推測】。
// 利用元: packages/core/src/services/microcompaction/microcompact.ts、packages/core/src/config/config.ts
// （再エクスポート）。CLI の packages/cli/src/config/settingsSchema.ts もパッケージルート経由で既定値に使う。
// 【補足】履歴に残る圧縮対象ツール結果の合計文字数がこの値（50 万文字）を超えると、古い結果から
// （しきい値の半分程度まで）消去される。設定 toolResultsTotalCharsThreshold で上書きでき、-1 で無効化。
export const DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD = 500_000;
