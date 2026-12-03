/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Shared progress tracking utility for agent-like executions.
 *
 * Extracted from `subagent-tool.ts` so that both the SubAgent tool and the
 * fork skill execution path (`activate-skill.ts`) can report progress via
 * the same `SubagentProgress` mechanism without duplicating event handling.
 *
 * 日本語
 * @fileoverview エージェント的な実行（サブエージェント等）向けの共通進捗トラッキングユーティリティ。
 *
 * `subagent-tool.ts` から切り出したもので、SubAgent ツールと fork 型スキル実行経路
 * （`activate-skill.ts`）の両方が、イベント処理を重複させずに同じ `SubagentProgress`
 * の仕組みで進捗を報告できるようにしている。
 */

// 【補足】このファイルの役割:
// サブエージェントのクエリイベント（QueryEvent: assistant の tool_use、user の tool_result、
// system の compact_boundary）を受け取り、UI 表示用の「最近のアクティビティ一覧」を組み立てて
// updateOutput コールバックで親ツールのライブ出力（ToolLiveOutput）として流す。
// 主な生成箇所:
// - packages/harness/core/src/agents/subagent-tool.ts（SubAgent ツール）
// - packages/harness/core/src/tools/activate-skill.ts（fork 型スキル実行）
// - packages/harness/core/src/agents/local-agent-runner.ts
// 保持するアクティビティ数は SUBAGENT_PROGRESS_ACTIVITY_LIMIT で上限が決まり、
// 全履歴は別途永続化されるサブエージェントのトランスクリプトから読む設計。

import { randomUUID } from 'node:crypto';
import type { QueryEvent } from '../core/query-event.js';
import { SUBAGENT_PROGRESS_ACTIVITY_LIMIT } from './types.js';
import type {
  SubagentActivityItem,
  SubagentProgress,
  AgentColor,
} from './types.js';
import type { ToolLiveOutput } from '../tools/tools.js';
import {
  getToolUseDisplayMetadata,
  normalizeToolInput,
} from '../tools/tool-use-display.js';
import { normalizeSpace } from '../utils/fastAckHelper.js';

// 【補足】UI に出すツール呼び出し説明文の最大文字数。超えた分は "..." で切り詰める
// （truncateActivityDescription を参照）。
const TOOL_ACTIVITY_DESCRIPTION_MAX_LENGTH = 120;

// 【補足】ProgressTracker のコンストラクタ引数。`?` 付きは省略可能なプロパティ
// （Java の Optional フィールドに近いが、値は undefined になる）。
export interface ProgressTrackerOptions {
  /** Display name for the progress UI. （進捗 UI に表示する名前） */
  agentName: string;
  /** Stable identity for lazy loading the full subagent transcript. （サブエージェントの全トランスクリプトを遅延読み込みするための安定 ID） */
  agentId?: string;
  /** Original prompt used to invoke this agent. （このエージェントを起動したときの元のプロンプト） */
  prompt?: string;
  /** Optional UI color. （UI の表示色。省略可） */
  color?: AgentColor;
  /** Root used to render file path arguments as relative display paths. （ファイルパス引数を相対パスで表示するための基準ディレクトリ） */
  targetDir?: string;
  /** Callback invoked whenever the progress state changes. （進捗状態が変わるたびに呼ばれるコールバック） */
  updateOutput: (output: ToolLiveOutput) => void;
  /** Optional callback for side effects derived from individual activity items. （個々のアクティビティ項目から副作用を起こすための任意コールバック） */
  publishActivity?: (activity: SubagentActivityItem) => void;
  /** Optional resolver for tool display names (API name → UI name). （ツール表示名の解決関数。API 名 → UI 名。省略可） */
  resolveToolDisplayName?: (apiName: string) => string | undefined;
}

/**
 * Tracks query-event–based progress and pushes `SubagentProgress` updates
 * via the provided `updateOutput` callback.
 *
 * 日本語
 * クエリイベント（QueryEvent）に基づく進捗を追跡し、渡された `updateOutput`
 * コールバック経由で `SubagentProgress` の更新を送り出す。
 *
 * 【補足】状態は 3 つのコレクションで管理する:
 * 1. recentActivity: UI に出す直近アクティビティ（上限付きの配列）
 * 2. toolActivitiesById: 実行中ツール呼び出しを tool_use_id で引くための Map
 *    （tool_result が来たら完了/エラーに更新して削除）
 * 3. pendingToolDisplays: tool_use イベントより先に表示名・説明の更新が届いた場合の一時保管
 */
export class ProgressTracker {
  readonly recentActivity: SubagentActivityItem[] = [];
  private observedToolUseCount = 0;
  private readonly pendingToolDisplays = new Map<
    string,
    {
      status: SubagentActivityItem['status'];
      displayName?: string;
      description?: string;
    }
  >();
  private readonly toolActivitiesById = new Map<string, SubagentActivityItem>();
  private readonly opts: ProgressTrackerOptions;

  constructor(opts: ProgressTrackerOptions) {
    this.opts = opts;
  }

  get toolUseCount(): number {
    return this.observedToolUseCount;
  }

  // 【補足】上限（SUBAGENT_PROGRESS_ACTIVITY_LIMIT）を超えた古い項目を先頭から捨てる。
  // 親セッションへ送る進捗データが無制限に膨らまないようにするため。
  private trimRecentActivity(): void {
    const overflow =
      this.recentActivity.length - SUBAGENT_PROGRESS_ACTIVITY_LIMIT;
    if (overflow > 0) {
      this.recentActivity.splice(0, overflow);
    }
  }

  private appendActivity(activity: SubagentActivityItem): void {
    this.recentActivity.push(activity);
    this.trimRecentActivity();
  }

  /** If the last activity item is a running thought, mark it completed. （最後のアクティビティ項目が実行中の思考（thought）なら完了にする） */
  private completeRunningThought(): void {
    const last = this.recentActivity[this.recentActivity.length - 1];
    if (last && last.type === 'thought' && last.status === 'running') {
      last.status = 'completed';
    }
  }

  /** Mark all running activity items with the given status. （実行中のアクティビティ項目すべてを指定ステータスにする） */
  // 【補足】サブエージェントの終了時（中断・エラー・完了）に呼び出し側から使われ、
  // 実行中のまま残ったツール呼び出し/思考を確定状態にする。ツール項目は publishActivity で
  // 個別に通知し、追跡用 Map はクリアする。
  // `SubagentActivityItem['status']` はインデックスアクセス型で、その型の status プロパティの型を取り出す。
  markRunningAs(status: SubagentActivityItem['status']): void {
    const running = new Set(this.toolActivitiesById.values());
    for (const item of running) {
      if (item.status === 'running') {
        item.status = status;
        this.opts.publishActivity?.(item);
      }
    }
    this.toolActivitiesById.clear();
    for (const item of this.recentActivity) {
      if (item.type === 'thought' && item.status === 'running') {
        item.status = status;
      }
    }
  }

  /** Append an error activity item unless the last item is already an error. （最後の項目がすでにエラーでなければ、エラーのアクティビティ項目を追加する） */
  // 【補足】同じエラーを連続表示しないための重複抑止。エラーは type='thought' として表示される。
  addErrorActivity(message: string): void {
    const last = this.recentActivity[this.recentActivity.length - 1];
    if (last?.status === 'error') return;
    const activity: SubagentActivityItem = {
      id: randomUUID(),
      type: 'thought',
      content: message,
      status: 'error',
    };
    this.appendActivity(activity);
    this.opts.publishActivity?.(activity);
  }

  // 【補足】ツールの表示名・説明を後から更新する。
  // - 対応する tool_use がすでに届いていれば、その項目を直接更新して UI へ即通知する。
  // - まだ届いていなければ pendingToolDisplays に保存し、handleQueryEvent で tool_use を
  //   処理するときに適用する（イベントの到着順が前後しても表示が崩れないようにするため）。
  updateToolDisplay(update: {
    toolUseId: string;
    status: SubagentActivityItem['status'];
    displayName?: string;
    description?: string;
  }): void {
    if (update.displayName === undefined && update.description === undefined) {
      return;
    }

    this.pendingToolDisplays.set(update.toolUseId, {
      status: update.status,
      displayName: update.displayName,
      description:
        update.description === undefined
          ? undefined
          : truncateActivityDescription(update.description),
    });

    const item = this.toolActivitiesById.get(update.toolUseId);
    if (item) {
      item.status = update.status;
      item.displayName = update.displayName ?? item.displayName;
      item.description =
        update.description === undefined
          ? item.description
          : truncateActivityDescription(update.description);
      this.pendingToolDisplays.delete(update.toolUseId);
      this.opts.publishActivity?.(item);
      this.opts.updateOutput(this.makeProgress('running'));
      return;
    }
  }

  /** Build a `SubagentProgress` snapshot from the current activity state. （現在のアクティビティ状態から `SubagentProgress` のスナップショットを作る） */
  // 【補足】`Partial<T>` は T の全プロパティを省略可能にした型。extra で任意の項目を上書きできる
  // （スプレッド `...extra` が最後なので extra が優先）。
  makeProgress(
    state: SubagentProgress['state'],
    extra?: Partial<SubagentProgress>,
  ): SubagentProgress {
    return {
      isSubagentProgress: true,
      agentName: this.opts.agentName,
      agentId: this.opts.agentId,
      prompt: this.opts.prompt,
      color: this.opts.color,
      toolUseCount: this.observedToolUseCount,
      // Parent progress is always bounded. Full history is loaded from the
      // independently persisted subagent transcript only while a detail view
      // is mounted.
      // 親側の進捗は常に件数が制限されている。全履歴は、詳細ビューが表示されている間だけ、
      // 独立して永続化されたサブエージェントのトランスクリプトから読み込まれる。
      // 【補足】配列をコピー（[...arr]）して渡すのは、後続の変更がスナップショットに波及しないようにするため。
      recentActivity: [...this.recentActivity],
      state,
      ...extra,
    };
  }

  /** Process a single `QueryEvent` and push an update if state changed. （1 つの `QueryEvent` を処理し、状態が変わったら更新を送る） */
  // 【補足】処理の流れ:
  // 1. user イベント内の tool_result → 対応するツール項目を completed / error に更新
  // 2. assistant イベント → 実行中の思考を完了にし、tool_use ごとに新しいツール項目を追加
  // 3. system の compact_boundary → 会話圧縮（compaction）の項目を追加
  // いずれかで変更があれば最後に updateOutput を 1 回だけ呼ぶ。
  // event.type による分岐は判別可能ユニオン（discriminated union）の型の絞り込みになっている。
  handleQueryEvent(event: QueryEvent): void {
    let updated = false;

    if (event.type === 'user') {
      const msg = event;
      if (msg.message?.content && Array.isArray(msg.message.content)) {
        for (const block of msg.message.content) {
          if (
            block &&
            typeof block === 'object' &&
            'type' in block &&
            block.type === 'tool_result'
          ) {
            const toolResult = block as {
              content?: unknown;
              is_error?: boolean;
              tool_use_id?: unknown;
              toolUseResult?: unknown;
            };
            const toolUseId =
              typeof toolResult.tool_use_id === 'string'
                ? toolResult.tool_use_id
                : undefined;
            const activity = this.findToolResultActivity(toolUseId);
            if (activity) {
              activity.status = toolResult.is_error ? 'error' : 'completed';
              this.opts.publishActivity?.(activity);
              if (toolUseId) {
                this.toolActivitiesById.delete(toolUseId);
              }
              updated = true;
            }
          }
        }
      }
    }

    if (event.type === 'assistant') {
      const msg = event;
      this.completeRunningThought();

      for (const block of msg.message.content) {
        if (
          block &&
          typeof block === 'object' &&
          'type' in block &&
          block.type === 'tool_use'
        ) {
          // 【補足】ツール ID が無い場合は randomUUID() で仮 ID を振る。その場合 tool_result と
          // 突き合わせできないため、その項目は markRunningAs で終了時に確定される。
          this.observedToolUseCount++;
          const toolUse = block as {
            id?: unknown;
            name?: string;
            input?: unknown;
          };
          const name = toolUse.name ?? 'unknown';
          const input = normalizeToolInput(toolUse.input);
          const metadata = getToolUseDisplayMetadata(name, input, {
            targetDir: this.opts.targetDir,
          });
          const description = truncateActivityDescription(metadata.description);
          const displayName =
            this.opts.resolveToolDisplayName?.(name) ?? metadata.displayName;
          const args = getToolArgsDisplayString(description);
          const id = typeof toolUse.id === 'string' ? toolUse.id : randomUUID();
          const pendingDisplay = this.pendingToolDisplays.get(id);
          const activity: SubagentActivityItem = {
            id,
            type: 'tool_call',
            content: name,
            displayName: pendingDisplay?.displayName ?? displayName,
            description: pendingDisplay?.description ?? description,
            args,
            status: pendingDisplay?.status ?? 'running',
          };
          this.appendActivity(activity);
          this.toolActivitiesById.set(id, activity);
          if (pendingDisplay) {
            this.pendingToolDisplays.delete(id);
          }
          this.opts.publishActivity?.(activity);
          updated = true;
        }
      }
    }

    // Compact boundary: agent-loop yields the marker as a Message QueryEvent
    // after compression so the subagent's ctrl+o expand view can show the
    // "✻ Compressed N → M" note inline with other activity.
    // 圧縮境界: agent-loop は圧縮後にこのマーカーを Message 型の QueryEvent として yield する。
    // これにより、サブエージェントの ctrl+o 展開ビューで「✻ Compressed N → M」の注記を
    // 他のアクティビティと並べて表示できる。
    if (event.type === 'system' && event.subtype === 'compact_boundary') {
      const meta = event.compactMetadata;
      this.completeRunningThought();
      const activity: SubagentActivityItem = {
        id: event.uuid,
        type: 'compact',
        content: 'Conversation compacted',
        status: 'completed',
        preTokens: meta?.preTokens,
        postTokens: meta?.postTokens,
      };
      this.appendActivity(activity);
      this.opts.publishActivity?.(activity);
      updated = true;
    }

    if (updated) {
      this.opts.updateOutput(this.makeProgress('running'));
    }
  }

  private findToolResultActivity(
    toolUseId: string | undefined,
  ): SubagentActivityItem | undefined {
    return toolUseId ? this.toolActivitiesById.get(toolUseId) : undefined;
  }
}

// 【補足】説明文を `{"description": ...}` 形式の JSON 文字列にして args として表示用に渡す。
// 空文字なら undefined（args 無し）。
function getToolArgsDisplayString(description: string): string | undefined {
  return description ? JSON.stringify({ description }) : undefined;
}

function truncateActivityDescription(description: string): string {
  const normalized = normalizeSpace(description);
  return normalized.length > TOOL_ACTIVITY_DESCRIPTION_MAX_LENGTH
    ? `${normalized.slice(0, TOOL_ACTIVITY_DESCRIPTION_MAX_LENGTH)}...`
    : normalized;
}
