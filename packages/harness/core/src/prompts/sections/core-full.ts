/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as snippets from '../snippets.js';
import type { PromptSectionDescriptor } from '../types.js';
import { inputSection } from './input-section.js';

// 【補足】このファイルの役割: bundle='full'（標準の完全版 system prompt）専用の中核節を定義する。
// 本文はすべて ../snippets.ts の render* 関数が生成する。出力順（order）は次のとおり:
//   50 System（出力の扱い・権限・system-reminder 等） → 60 Doing tasks（作業の進め方）
//   → 70 Executing actions（慎重な操作） → 80 Using tools（ツールの使い方）→ 90 Tone and style
// lean 版の同等節は ./core-lean.ts。./index.ts で一覧に登録される。
const FULL_ONLY = ['full'] as const;
// 【補足】リモート設定（promptPolicy）で ON にされたときだけ「検証済みと推測を区別して報告する」
// 追加指示を Doing tasks 節に入れるためのゲートキー。
const VERIFIED_VS_ASSUMED_GATE = 'behavior.verified_vs_assumed' as const;

export const CORE_FULL_SECTIONS: readonly PromptSectionDescriptor[] = [
  {
    id: 'core.system.full',
    version: 1,
    systemBlock: 'stable',
    order: 50,
    eligibleBundles: FULL_ONLY,
    render: snippets.renderSystemSection,
  },
  {
    id: 'core.doing_tasks.full',
    version: 3,
    systemBlock: 'stable',
    order: 60,
    eligibleBundles: FULL_ONLY,
    // 【補足】Doing tasks 節は 3 つの入力で内容が変わるので、それをすべて cacheVariant に反映する:
    // 1. 出力スタイルが keepCodingInstructions=false → コーディング向け指示自体を出さない（本文 null）
    // 2. verified_vs_assumed ゲートの ON/OFF
    // 3. frontendGuidance（フロントエンド向け指示）の有無 — ありの場合は汎用の UI 指示を省く
    //    （renderDoingTasksSection の第 2 引数 = !frontendGuidance）
    cacheVariant: ({ enabledSectionGates, renderInputs, frontendGuidance }) => {
      if (renderInputs.outputStyle?.keepCodingInstructions === false) {
        return 'omit-coding';
      }
      const verified = enabledSectionGates.includes(VERIFIED_VS_ASSUMED_GATE);
      return `verified=${verified}:frontend=${frontendGuidance !== undefined}`;
    },
    render: (context) =>
      context.renderInputs.outputStyle?.keepCodingInstructions === false
        ? null
        : snippets.renderDoingTasksSection(
            context.enabledSectionGates.includes(VERIFIED_VS_ASSUMED_GATE),
            !context.frontendGuidance,
          ),
  },
  {
    id: 'core.executing_actions.full',
    version: 2,
    systemBlock: 'stable',
    order: 70,
    eligibleBundles: FULL_ONLY,
    render: snippets.renderExecutingActionsSection,
  },
  inputSection(
    {
      id: 'core.using_tools.full',
      version: 1,
      systemBlock: 'stable',
      order: 80,
      eligibleBundles: FULL_ONLY,
    },
    (inputs) => inputs.usingTools,
  ),
  {
    id: 'core.tone_style.full',
    version: 1,
    systemBlock: 'stable',
    order: 90,
    eligibleBundles: FULL_ONLY,
    render: snippets.renderToneAndStyleSection,
  },
];
