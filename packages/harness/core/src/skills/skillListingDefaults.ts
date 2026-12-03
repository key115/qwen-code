/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルに提示する「利用可能な skill 一覧」の大きさを抑える既定値。
// config/config.ts（設定値が無いときの既定）と attachments/generators/skill-generators.ts
// （一覧の生成）で使われる。
//  - MAX_DESC_CHARS: 1 つの skill の説明文の最大文字数（超えた分は切り詰め）
//  - BUDGET_FRACTION: 一覧全体に使ってよいコンテキストウィンドウの割合（0.05 = 5%）

/** Skill 发现阶段的默认预算；正文加载不受这些限制。 （Skill 発見（一覧提示）段階の既定の予算。skill 本文の読み込みはこれらの制限を受けない） */
export const DEFAULT_SKILL_LISTING_MAX_DESC_CHARS = 300;
export const DEFAULT_SKILL_LISTING_BUDGET_FRACTION = 0.05;
