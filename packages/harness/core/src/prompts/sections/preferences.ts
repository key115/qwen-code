/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PromptSectionDescriptor } from '../types.js';
import { PROMPT_SECTION_ID } from '../section-ids.js';
import { inputSection } from './input-section.js';

// 【補足】このファイルの役割: ユーザー設定やセッション状態に依存する節（dynamic ブロック）を定義する。
// 出力順（order）:
//   120 session.guidance（セッション固有の案内。../render-inputs.ts の renderSessionGuidance）
//   130 memory.auto（自動メモリの指示。ホストが 'memory' 機能を持つ時のみ）
//   150 preference.language（応答言語の指定）
//   160 preference.output_style（出力スタイル）
//   170 session.context_management（会話が長くなると要約されることの説明。'compression' 機能が必要）
// dynamic ブロックは stable ブロックの後ろに置かれ、内容が変わりやすいものをまとめることで
// stable 部分の prompt cache を守る。./index.ts で一覧に登録される。
const CONTEXT_MANAGEMENT = `# Context management
When the conversation grows long, some or all of the current context is summarized; the summary, along with any remaining unsummarized context, is provided in the next context window so work can continue — you don't need to wrap up early or hand off mid-task.`;

export const PREFERENCE_SECTIONS: readonly PromptSectionDescriptor[] = [
  inputSection(
    {
      id: 'preference.language',
      version: 2,
      systemBlock: 'dynamic',
      order: 150,
    },
    (inputs) => inputs.language,
  ),
  inputSection(
    {
      id: 'preference.output_style',
      version: 1,
      systemBlock: 'dynamic',
      order: 160,
    },
    (inputs) => inputs.outputStyle,
  ),
  {
    id: 'session.context_management',
    version: 1,
    systemBlock: 'dynamic',
    order: 170,
    requiredCapabilities: ['compression'],
    render: () => CONTEXT_MANAGEMENT,
  },
  {
    // memory 输入自己决定 lean 下渲染什么。SDK 明确提供的 prompt
    // 两种 bundle 返回同一份；CLI fallback 则提供两版。
    // lean のときに何を描画するかは memory 入力自身が決める。SDK が明示的に渡したプロンプトは
    // 2 つの bundle で同じものを返し、CLI 側のフォールバックは 2 種類の版を用意する。
    // 【補足】id は ../section-ids.ts の定数を使う。メモリ更新時に外部から
    // clearCache('memory.auto') でこの節だけ無効化されるため、文字列のずれを防いでいる。
    id: PROMPT_SECTION_ID.memoryAuto,
    version: 2,
    systemBlock: 'dynamic',
    order: 130,
    requiredCapabilities: ['memory'],
    cacheVariant: (context) =>
      `${context.bundle}:${context.renderInputs.memory?.cacheVariant ?? 'none'}`,
    render: (context) =>
      context.renderInputs.memory?.computeForBundle(context.bundle) ?? null,
  },
  {
    id: 'session.guidance',
    version: 5,
    systemBlock: 'dynamic',
    order: 120,
    // 【補足】キャッシュキー = bundle + ツール構成の形（createToolCapabilityShape）+ スキル適用判断指示の有無。
    // どれかが変われば本文を再生成する。
    cacheVariant: (context) =>
      `${context.bundle}:${context.renderInputs.sessionGuidance?.cacheVariant ?? 'none'}:skill-applicability=${context.skillApplicabilityGuidance === true}`,
    render: (context) =>
      context.renderInputs.sessionGuidance?.computeForBundle(
        context.bundle,
        context.skillApplicabilityGuidance,
      ) ??
      null,
  },
];
