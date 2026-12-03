/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 階層化メモリ（hierarchical memory）の型と、それを 1 つの
// 文字列に平坦化するユーティリティ。ここでの「メモリ」は LLM へのシステム指示に足す
// ユーザー/プロジェクト固有の指示テキスト（QWEN.md などの内容）のこと。
// 各フィールドは出どころ別の層:
// - global: ユーザーのホーム設定ディレクトリ配下（全プロジェクト共通）
// - plugin: プラグインが提供する指示
// - project: プロジェクトのリポジトリ内
// - local: 個人用（共有しないローカル指示）
// - jit: 作業中に動的（Just-In-Time）に読み込まれた指示
// 【推測】各層の具体的な読み込み元は memoryDiscovery 系の実装で決まる。

export interface HierarchicalMemory {
  global?: string;
  plugin?: string;
  project?: string;
  local?: string;
  jit?: string;
}

/**
 * Flattens hierarchical memory into a single string for display or legacy use.
 *
 * 日本語
 * 階層化メモリを、表示用または旧来の（文字列前提の）処理向けに 1 つの文字列へまとめる。
 *
 * 【補足】引数は `string | HierarchicalMemory`（ユニオン型）。旧形式の文字列ならそのまま返し、
 * オブジェクトなら空でない層だけを次の形式で連結する:
 * ```
 * --- Global ---
 * （global の内容）
 *
 * --- Project ---
 * （project の内容）
 * ```
 * `?.trim()` はオプショナルチェーンで、値が undefined なら trim を呼ばず undefined になる
 * （Java の Optional.map に近い）。
 */
export function flattenMemory(memory?: string | HierarchicalMemory): string {
  if (!memory) return '';
  if (typeof memory === 'string') return memory;

  const sections: Array<{ name: string; content: string }> = [];
  if (memory.global?.trim()) {
    sections.push({ name: 'Global', content: memory.global.trim() });
  }
  const pluginMemory = memory.plugin;
  if (pluginMemory?.trim()) {
    sections.push({ name: 'Plugin', content: pluginMemory.trim() });
  }
  if (memory.project?.trim()) {
    sections.push({ name: 'Project', content: memory.project.trim() });
  }
  if (memory.local?.trim()) {
    sections.push({ name: 'Local', content: memory.local.trim() });
  }
  if (memory.jit?.trim()) {
    sections.push({ name: 'JIT (Dynamic)', content: memory.jit.trim() });
  }

  if (sections.length === 0) return '';

  return sections.map((s) => `--- ${s.name} ---\n${s.content}`).join('\n\n');
}
