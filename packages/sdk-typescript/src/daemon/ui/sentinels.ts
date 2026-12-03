/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon UI 層で共有する「センチネル（sentinel）」文字列定数を置く。
// センチネルとは、普通のテキストメッセージの先頭に付けて「これは特別な意味を持つ
// メッセージだ」と識別するための目印の文字列のこと。
// - DAEMON_GOAL_STATUS_SENTINEL_PREFIX は「ゴール状態（goal status）」メッセージの接頭辞。
//   形式は "web-shell:goal-status:v1:" + JSON で、末尾の v1 はフォーマットのバージョン。
// - index.ts（packages/sdk-typescript/src/daemon/ui/index.ts）から再エクスポートされ、
//   packages/web-shell/client/components/messages/GoalStatusMessage.tsx 側の同名定数と
//   値が一致することを GoalStatusMessage.test.tsx が検証している。
//   値を変えると Web Shell がゴール状態メッセージを認識できなくなるため注意。
export const DAEMON_GOAL_STATUS_SENTINEL_PREFIX = 'web-shell:goal-status:v1:';
