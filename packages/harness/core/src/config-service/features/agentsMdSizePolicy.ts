/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AGENTS.md などのプロジェクト指示ファイル（project doc）の最大サイズ（バイト）を
// 設定キー 'agents_md_size_policy' から決める機能ゲート。値が無効なら既定 32KiB を使う。
// 利用元: packages/harness/core/src/context/memoryContextManager.ts（起動時に getAgentsMdSizePolicy() で読み、
// onAgentsMdSizePolicyChanged() で変更時にサイズ計測をやり直す）。

import { getConfigValue, subscribeConfigValue } from '../index.js';

export const AGENTS_MD_SIZE_POLICY_KEY = 'agents_md_size_policy';
// 【補足】32_768 の `_` は数値区切り（numeric separator）で、Java の 32_768 と同じく値は 32768。
export const DEFAULT_PROJECT_DOC_MAX_BYTES = 32_768;

// 【補足】解決後のポリシー。source は値の出所（'qcs' = 設定サービス由来、'default' = 既定値）を示す。
// QCS は製品層のリモート設定サービス（QoderConfigService）を指すと思われる【推測】。
export interface AgentsMdSizePolicy {
  projectDocMaxBytes: number;
  source: 'qcs' | 'default';
}

// 【補足】生の値（JSON 文字列またはオブジェクト）から project_doc_max_bytes を取り出す。
// 正の安全な整数（Number.isSafeInteger）のときだけ採用し、それ以外（パース失敗・配列・0 以下・小数）は既定値。
export function parseAgentsMdSizePolicy(value: unknown): AgentsMdSizePolicy {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      value = undefined;
    }
  }
  const bytes =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)['project_doc_max_bytes']
      : undefined;
  return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0
    ? { projectDocMaxBytes: bytes, source: 'qcs' }
    : { projectDocMaxBytes: DEFAULT_PROJECT_DOC_MAX_BYTES, source: 'default' };
}

export function getAgentsMdSizePolicy(): AgentsMdSizePolicy {
  return parseAgentsMdSizePolicy(getConfigValue(AGENTS_MD_SIZE_POLICY_KEY));
}

// 【補足】ポリシー変更の通知先。設定サービスの購読は registerAgentsMdSizePolicyFeature() で 1 回だけ行い、
// ここに登録された複数の利用者へファンアウト（同じ通知を全員に配る）する。
const listeners = new Set<(policy: AgentsMdSizePolicy) => void>();

// 【補足】変更リスナーを登録し、解除関数を返す（memoryContextManager の dispose で解除される）。
export function onAgentsMdSizePolicyChanged(
  listener: (policy: AgentsMdSizePolicy) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// 【補足】features/index.ts から呼ばれる。値が undefined（削除）でも parse で既定値ポリシーに変換して通知する。
export function registerAgentsMdSizePolicyFeature(): void {
  subscribeConfigValue(AGENTS_MD_SIZE_POLICY_KEY, (value) => {
    const policy = parseAgentsMdSizePolicy(value);
    for (const listener of listeners) listener(policy);
  });
}
