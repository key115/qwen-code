/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能モジュールから使うネットワークポリシー関数の再エクスポート。
// 実体は packages/core/src/utils/network-policy.ts の resolveNetworkTarget()。
// ポリシーが 'public' のとき、接続先ホストの名前解決結果を検査して
// プライベート IP（社内ネットワーク等）への接続を防ぐ（SSRF 対策）ための lookup 関数と、
// git 用の接続先固定値（curlResolve）を返す。
// 主な利用箇所: 同ディレクトリの github.ts / npm.ts / marketplace.ts などのダウンロード処理。
// `type ResolvedNetworkTarget` は型だけの再エクスポート（実行時には消える）。
export {
  resolveNetworkTarget,
  type ResolvedNetworkTarget,
} from '../utils/network-policy.js';
