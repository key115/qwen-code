/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  PromptAssemblyContext,
  PromptSectionDescriptor,
} from '../types.js';
import { BEHAVIOR_SECTIONS } from './behavior.js';
import {
  COMMUNICATION_VARIANT_DESCRIPTORS,
  PRONOUNS_DESCRIPTOR,
  selectCommunicationVariant,
} from './communication.js';
import { CORE_FULL_SECTIONS } from './core-full.js';
import { CORE_LEAN_SECTIONS } from './core-lean.js';
import { MANDATORY_SECTIONS } from './mandatory.js';
import { PREFERENCE_SECTIONS } from './preferences.js';
import { SECURITY_SECTIONS } from './security.js';

// 【補足】このファイルの役割: sections/ 配下の各ファイルが定義する section descriptor
// （system prompt の 1 節ごとの「何を・どの順で・どの条件で出すか」の定義）を 1 つの一覧にまとめる。
// - definePromptSectionDescriptors(): ../system-prompt-assembler.ts の SystemPromptAssembler.build()
//   が毎ターン呼び、その時の context に合う communication 変体を 1 つ選んだ一覧を得る。
// - ALL_PROMPT_SECTION_DESCRIPTORS: 同ファイルのモジュール読み込み時の検証
//   （validatePromptSectionDescriptors）に使う全件リスト。
// 配列中の並び順は最終的な出力順ではない。出力順は各 descriptor の order と systemBlock で決まる。

/**
 * 静态部分只在模块加载时拼一次；只有 communication 需要按 context 选变体。
 * （静的な部分はモジュール読み込み時に 1 回だけ連結する。context に応じて変体を選ぶ必要があるのは communication だけ。）
 */
const SECTIONS_BEFORE_COMMUNICATION: readonly PromptSectionDescriptor[] =
  Object.freeze([
    ...MANDATORY_SECTIONS,
    ...SECURITY_SECTIONS,
    ...CORE_FULL_SECTIONS,
    ...CORE_LEAN_SECTIONS,
  ]);

const SECTIONS_AFTER_COMMUNICATION: readonly PromptSectionDescriptor[] =
  Object.freeze([
    PRONOUNS_DESCRIPTOR,
    ...BEHAVIOR_SECTIONS,
    ...PREFERENCE_SECTIONS,
  ]);

/**
 * 每个 descriptor 各出现一次（communication 的四个变体全在内），供模块加载时
 * 一次性校验。descriptor 的约束都是编译期常量，没必要每个 turn 重跑校验。
 *
 * 日本語
 * 各 descriptor を 1 回ずつ含む一覧（communication の 4 つの変体もすべて含む）。モジュール読み込み時に
 * まとめて 1 回検証するためのもの。descriptor の制約はすべてコンパイル時に決まる定数なので、
 * 毎ターン検証し直す必要はない。
 */
export const ALL_PROMPT_SECTION_DESCRIPTORS: readonly PromptSectionDescriptor[] =
  Object.freeze([
    ...SECTIONS_BEFORE_COMMUNICATION,
    ...COMMUNICATION_VARIANT_DESCRIPTORS,
    ...SECTIONS_AFTER_COMMUNICATION,
  ]);

// 【補足】ターンごとに使う descriptor 一覧を返す。communication 節だけは context
// （モデルごとのコミュニケーション方針など）に応じて 1 つの変体を選んで差し込む。
// 絞り込み（bundle/surface/gate による除外）はこの後 assembler 側の isEligible() で行う。
export function definePromptSectionDescriptors(
  context: PromptAssemblyContext,
): readonly PromptSectionDescriptor[] {
  return [
    ...SECTIONS_BEFORE_COMMUNICATION,
    selectCommunicationVariant(context),
    ...SECTIONS_AFTER_COMMUNICATION,
  ];
}
