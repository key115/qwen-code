/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Contextual tip registry — defines tips, their conditions, and display rules.
 *
 * 日本語
 * 状況に応じたヒント（contextual tip）の登録簿 — ヒント本文、表示条件、表示ルールを定義する。
 */

// 【補足】このファイルの役割: CLI に表示するヒントの候補一覧（tipRegistry 配列）と、その型を定義する。
// 選択ロジックは tips/tipScheduler.ts の selectTip()、表示履歴は tips/tipHistory.ts が担当する。
// 利用元: packages/cli/src/ui/components/Tips.tsx（trigger='startup'）、
// packages/cli/src/ui/hooks/useContextualTips.ts（trigger='post-response'）。
// ヒントを追加したい場合はこの配列に 1 要素足すだけでよい（データ駆動の設計）。

import { type CompactionThresholds } from '@qwen-code/qwen-code-core';

// 【補足】文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
// 'startup' = CLI 起動時のヒント、'post-response' = モデル応答の後に出すヒント。
export type TipTrigger = 'startup' | 'post-response';

// 【補足】isRelevant() 判定に渡される現在の状況。lastPromptTokenCount = 直近プロンプトのトークン数、
// contextWindowSize = モデルのコンテキストウィンドウ長、sessionPromptCount = このセッションでの
// プロンプト送信回数（クールダウン計算にも使用）、sessionCount = 累計起動回数（TipHistory 由来）、
// platform = process.platform の値（'win32' など）。
export interface TipContext {
  lastPromptTokenCount: number;
  contextWindowSize: number;
  sessionPromptCount: number;
  sessionCount: number;
  platform: string;
  /**
   * Three-tier auto-compaction thresholds, computed by callers via
   * `computeThresholds(contextWindowSize)`. Optional for backward compat;
   * context-* tip checks return false when missing.
   *
   * 日本語
   * 3 段階の自動圧縮（auto-compaction）しきい値。呼び出し側が
   * `computeThresholds(contextWindowSize)` で計算して渡す。後方互換のため省略可能で、
   * 省略時は context-* 系ヒントの判定は false を返す。
   * 【補足】warn < auto < hard の 3 段階（packages/core/src/services/chatCompressionService.ts で定義）。
   */
  thresholds?: CompactionThresholds;
}

// 【補足】1 件のヒント定義。isRelevant は関数型のプロパティ（Java の Predicate<TipContext> に相当）、
// cooldownPrompts = 一度表示した後、再表示まで空けるプロンプト回数（0 ならセッション内クールダウンなし）、
// priority = 大きいほど優先して選ばれる。
export interface ContextualTip {
  id: string;
  content: string;
  trigger: TipTrigger;
  isRelevant: (ctx: TipContext) => boolean;
  cooldownPrompts: number;
  priority: number;
}

export const tipRegistry: ContextualTip[] = [
  // --- Post-response contextual tips (priority: higher = more urgent) ---
  // --- 応答後の状況依存ヒント（priority: 大きいほど緊急度が高い） ---
  // 【補足】以下 3 件はトークン使用量に応じて互いに排他的になるよう範囲を区切っている:
  // warn 以上 auto 未満 → compress-intro、auto 以上 hard 未満 → context-high、hard 以上 → context-critical。
  {
    id: 'context-critical',
    content:
      'Context near hard limit — auto-compact will force on next send. Consider /clear if you want to start fresh.',
    trigger: 'post-response',
    isRelevant: (ctx) =>
      ctx.thresholds !== undefined &&
      ctx.lastPromptTokenCount >= ctx.thresholds.hard,
    cooldownPrompts: 3,
    priority: 100,
  },
  {
    id: 'context-high',
    content: 'Context is getting full. Use /compress to free up space.',
    trigger: 'post-response',
    isRelevant: (ctx) =>
      ctx.thresholds !== undefined &&
      ctx.lastPromptTokenCount >= ctx.thresholds.auto &&
      ctx.lastPromptTokenCount < ctx.thresholds.hard,
    cooldownPrompts: 5,
    priority: 90,
  },
  {
    id: 'compress-intro',
    content: 'Long conversation? /compress summarizes history to free context.',
    trigger: 'post-response',
    isRelevant: (ctx) =>
      ctx.thresholds !== undefined &&
      ctx.lastPromptTokenCount >= ctx.thresholds.warn &&
      ctx.lastPromptTokenCount < ctx.thresholds.auto &&
      ctx.sessionPromptCount > 5,
    cooldownPrompts: 10,
    priority: 50,
  },

  // --- Startup tips ---
  // --- 起動時ヒント ---
  // 【補足】sessionCount の上限/下限で「新規ユーザー向け」「慣れたユーザー向け」を出し分けている。
  // 同じ priority 同士は tipScheduler.ts の LRU ソートでローテーションされる。
  {
    id: 'new-user-slash',
    content:
      'Type / to open the command popup; Tab autocompletes slash commands and saved prompts.',
    trigger: 'startup',
    isRelevant: (ctx) => ctx.sessionCount < 5,
    cooldownPrompts: 0,
    priority: 70,
  },
  {
    id: 'new-user-qwenmd',
    content: 'Add a QWEN.md file to give Qwen Code persistent project context.',
    trigger: 'startup',
    isRelevant: (ctx) => ctx.sessionCount < 10,
    cooldownPrompts: 0,
    priority: 70,
  },
  {
    id: 'new-user-resume',
    content:
      'You can resume a previous conversation by running qwen --continue or qwen --resume.',
    trigger: 'startup',
    isRelevant: (ctx) => ctx.sessionCount < 10,
    cooldownPrompts: 0,
    priority: 70,
  },
  {
    id: 'shell-commands',
    content:
      'You can run any shell commands from Qwen Code using ! (e.g. !ls).',
    trigger: 'startup',
    isRelevant: (ctx) => ctx.sessionCount < 15,
    cooldownPrompts: 0,
    priority: 70,
  },
  {
    id: 'compress-startup',
    content:
      'Use /compress when the conversation gets long to summarize history and free up context.',
    trigger: 'startup',
    isRelevant: () => true,
    cooldownPrompts: 0,
    priority: 50,
  },
  {
    id: 'approval-mode-win32',
    content:
      'You can switch permission mode quickly with Tab or /approval-mode.',
    trigger: 'startup',
    isRelevant: (ctx) => ctx.platform === 'win32',
    cooldownPrompts: 0,
    priority: 50,
  },
  {
    id: 'approval-mode',
    content:
      'You can switch permission mode quickly with Shift+Tab or /approval-mode.',
    trigger: 'startup',
    isRelevant: (ctx) => ctx.platform !== 'win32',
    cooldownPrompts: 0,
    priority: 50,
  },
  {
    id: 'insight-command',
    content:
      'Try /insight to generate personalized insights from your chat history.',
    trigger: 'startup',
    isRelevant: (ctx) => ctx.sessionCount > 20,
    cooldownPrompts: 0,
    priority: 70,
  },
  {
    id: 'btw-command',
    content:
      'Use /btw to ask a quick side question without disrupting the conversation.',
    trigger: 'startup',
    isRelevant: () => true,
    cooldownPrompts: 0,
    priority: 50,
  },
  {
    id: 'clear-new',
    content:
      'Start a fresh idea with /clear or /new; the previous session stays available in history.',
    trigger: 'startup',
    isRelevant: () => true,
    cooldownPrompts: 0,
    priority: 50,
  },
  {
    id: 'bug-report',
    content:
      'Use /bug to submit issues to the maintainers when something goes off.',
    trigger: 'startup',
    isRelevant: () => true,
    cooldownPrompts: 0,
    priority: 50,
  },
  {
    id: 'auth-switch',
    content: 'Switch auth type quickly with /auth.',
    trigger: 'startup',
    isRelevant: () => true,
    cooldownPrompts: 0,
    priority: 50,
  },
];
