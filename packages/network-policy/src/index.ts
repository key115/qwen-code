/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: @qwen-code/network-policy パッケージの公開入口（package.json の exports "."）。
// network-policy.ts の URL 検証・DNS 解決結果の固定（DNS pinning）の API だけを再エクスポートする。
// 主な利用者: packages/core/src/utils/network-policy.ts（拡張機能のダウンロード等）、
// packages/channels/generic-webhook/src/config.ts と generic-webhook-channel.ts（Webhook 送信先の制限）。
// `type NetworkPolicy` のように export 内で type 修飾子を付けると、型だけの再エクスポートになり
// 実行時の JavaScript には出力されない（Java には無い TypeScript 固有の区別）。
export {
  NetworkPolicyError,
  parseNetworkTargetUrl,
  resolveNetworkTarget,
  type NetworkPolicy,
  type ResolvedNetworkTarget,
} from './network-policy.js';
