/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能（extension）のネットワークポリシーに従って、
// 接続先 URL を検証・解決する薄いラッパー。ポリシーが 'public' のときだけ
// `@qwen-code/network-policy` パッケージ（packages/network-policy/src/network-policy.ts）を動的 import し、
// DNS 解決結果がプライベート/ブロック対象のアドレスでないかを確認する（SSRF 対策）。
// 主な呼び出し元: packages/core/src/utils/fetch.ts、extension/github.ts・npm.ts・marketplace.ts、
// services/image-generation-service.ts、omni/download.ts（extension/network-policy.ts は再 export）。

import type { LookupFunction } from 'node:net';

import type { ExtensionNetworkPolicy } from '../config/config.js';

// 【補足】解決結果。
//   url: 接続先 URL
//   lookup: 検証済み IP に固定する DNS lookup 関数（http.request 等の `lookup` オプションに渡す）。
//           検証後に DNS が別 IP を返す「DNS リバインディング」攻撃を防ぐため、解決済みアドレスを使い回す。
//   curlResolve: curl の `--resolve host:port:addr` 用の文字列（外部 curl でも同じ IP に固定するため）
// ポリシー未指定時は lookup / curlResolve は undefined（通常の DNS 解決をそのまま使う）。
export interface ResolvedNetworkTarget {
  url: URL;
  lookup?: LookupFunction;
  curlResolve?: string;
}

export async function resolveNetworkTarget(
  value: string | URL,
  policy?: ExtensionNetworkPolicy,
  signal?: AbortSignal,
): Promise<ResolvedNetworkTarget> {
  // 【補足】既に中断（AbortSignal）されていれば即座に例外を投げる。
  signal?.throwIfAborted();
  const url = value instanceof URL ? value : new URL(value);
  // 【補足】ポリシー無しなら検証しない。重いパッケージの読み込みも 'public' のときだけ行う（遅延 import）。
  if (policy !== 'public') return { url };
  const { resolveNetworkTarget: resolveCheckedTarget } = await import(
    '@qwen-code/network-policy'
  );
  const { lookup, curlResolve } = await resolveCheckedTarget(
    url,
    'public',
    signal,
  );
  return { url, lookup, curlResolve };
}
