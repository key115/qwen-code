/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentResourceDefinition,
  AgentResourceLoadError,
} from '../kinds/agents/types.js';
import type {
  OutputStyleConfig,
  OutputStyleLoadError,
} from '../kinds/outputStyles/types.js';
import type {
  SkillDefinition,
  SkillLoadError,
} from '../kinds/skills/types.js';
import type { ResourceChangeEvent } from './types.js';

export interface SkillResourceSnapshot {
  discoveredSkills: readonly SkillDefinition[];
  loadErrors: readonly SkillLoadError[];
}

export interface AgentResourceSnapshot {
  discoveredAgents: readonly AgentResourceDefinition[];
  loadErrors: readonly AgentResourceLoadError[];
}

export interface OutputStyleResourceSnapshot {
  discoveredOutputStyles: readonly OutputStyleConfig[];
  loadErrors: readonly OutputStyleLoadError[];
}

/**
 * Per-scope Skill candidates: one load order (compat directories first,
 * selected directories after), canonical-path dedup, and load errors. The
 * cross-scope winner and shadow bookkeeping belong to the host.
 */
// 各スコープのスキル候補を、互換ディレクトリ、選択ディレクトリの順に読み込む。
// 正規パスで重複を除き、読み込みエラーも保持する。スコープをまたいで
// 採用する候補や、他の候補に隠された定義の記録はホストが管理する。
export interface SkillResourceView {
  getAllDiscoveredSkills(): SkillDefinition[];
  getLoadErrors(): readonly SkillLoadError[];
  onDidChange(listener: SkillResourceChangeListener): () => void;
}

/**
 * Receives subscriber-local events and the candidate snapshot of that
 * refresh. Treat them as read-only; querying the resource during an await
 * may return a newer snapshot. Notifications can overlap and finish out of
 * order, so consumers must guard stale application. Explicit reload
 * notifications omit file events.
 */
// 購読者向けのイベントと、その再読み込みで得た候補スナップショットを受け取る。
// どちらも読み取り専用として扱う。await 後にリソースを
// 問い合わせると新しいスナップショットが返ることがある。通知が重なり、完了順が
// 前後するため、利用側で古い結果の適用を防ぐ。明示的な再読み込みの通知に
// はファイルイベントを含めない。
export type SkillResourceChangeListener = (
  events: readonly ResourceChangeEvent[] | undefined,
  snapshot: SkillResourceSnapshot,
) => void | Promise<void>;

/** Per-scope Agent candidates in discovery order; precedence is host-owned. */
// スコープ内のエージェント候補を検出順に並べる。優先順位はホストが決める。
export interface AgentResourceView {
  getAllDiscoveredAgents(): AgentResourceDefinition[];
  getLoadErrors(): readonly AgentResourceLoadError[];
}

/**
 * Per-scope Output Style candidates in discovery order; selection remains
 * host-owned.
 */
// スコープ内の出力スタイル候補を検出順に並べる。採用するスタイルは
// ホストが選ぶ。
export interface OutputStyleResourceView {
  getAllDiscoveredOutputStyles(): OutputStyleConfig[];
  getLoadErrors(): readonly OutputStyleLoadError[];
}
