/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 使用モデルごとに、システムプロンプトの「バンドル」
// （full=完全版 / lean=軽量版）と、有効にするセクションゲート（どのセクションを含めるか）を決める。
// - resolvePromptPolicy(): prompts/turn-prompt-resolver.ts からターンごとに呼ばれる。
// - resolvePromptBundleForModel(): ツール説明やサブエージェント説明をモデル別に描画するときに
//   agents/subagent-tool.ts や agents/registry/agentRegistry.ts から呼ばれる。
// 決定要素: ローカル環境変数（`<接頭辞>SIMPLE_SYSTEM_PROMPT`）＞ リモートのプロンプトポリシー ＞ 既定値 full。
import { BRAND_FIXED_ENV_PREFIX } from '../config/brand.js';

import process from 'node:process';
import { parseBoolean } from '../config-service/features/gateParseUtils.js';
import {
  getPromptPolicySnapshot,
  PROMPT_SECTION_GATE_KEYS,
  type PromptPolicySnapshot,
  type PromptSectionGateKey,
} from '../config-service/features/promptPolicy.js';
import type { PromptBundle } from './types.js';
import {
  resolvePromptBehavior,
  type PromptBehaviorOverrides,
  type ResolvedCommunication,
} from './behavior-policy.js';

// 【補足】例: QWEN_SIMPLE_SYSTEM_PROMPT=true で lean、false で full を強制する。
export const SIMPLE_SYSTEM_PROMPT_ENV = `${BRAND_FIXED_ENV_PREFIX}SIMPLE_SYSTEM_PROMPT`;

/** `undefined` 表示本地未覆盖，交由远端策略或默认值决定。 （`undefined` はローカルで上書きされていないことを表し、その場合はリモートのポリシーか既定値で決まる） */
export type LocalPromptMode = PromptBundle | undefined;

// 【補足】環境変数の文字列を解釈する。true 系 → 'lean'、false 系 → 'full'、未設定・不正値 → undefined。
export function resolveLocalPromptMode(
  raw: string | undefined,
): LocalPromptMode {
  const parsed = parseBoolean(raw);
  if (parsed === undefined) return undefined;
  return parsed ? 'lean' : 'full';
}

function resolveBundle(
  effectiveModel: string,
  localMode: LocalPromptMode,
  policy: PromptPolicySnapshot,
): PromptBundle {
  // 本地环境变量是开发/应急覆盖，显式值优先于远端策略。
  // ローカルの環境変数は開発・緊急時の上書き用で、明示値はリモートのポリシーより優先する。
  if (localMode !== undefined) return localMode;

  // Lean 是显式开启的新路径；未配置时回退到安全的 Full。
  // Lean は明示的に有効化する新しい経路。モデルの設定がなければ安全な Full に戻す。
  return policy.bundleByModel[effectiveModel] ?? 'full';
}

/** Keep resolved behavior decisions alongside ordinary section gates. （解決済みの振る舞い判定を、通常のセクションゲートと同じ一覧にまとめる） */
// 【補足】振る舞い系の 4 つのゲートは behavior-policy.ts の判定結果で、それ以外のゲートは
// リモートポリシーで 'enable' と指定されたものだけを有効にする。
// `ReturnType<typeof f>` は関数 f の戻り値の型を取り出す TypeScript のユーティリティ型。
function resolveEnabledGates(
  policy: PromptPolicySnapshot,
  behavior: ReturnType<typeof resolvePromptBehavior>,
): readonly PromptSectionGateKey[] {
  // 保持 PROMPT_SECTION_GATE_KEYS 的声明顺序。
  // PROMPT_SECTION_GATE_KEYS の宣言順を保つ（filter なので順序は元の配列どおり）。
  return Object.freeze(
    PROMPT_SECTION_GATE_KEYS.filter((gate) => {
      if (gate === 'communication.turn_updates') {
        return behavior.communication.variant === 'turn_updates';
      }
      if (gate === 'behavior.autonomy') return behavior.autonomy;
      if (gate === 'behavior.act_dont_rederive') return behavior.actDontRederive;
      if (gate === 'behavior.delivering_work') return behavior.deliveringWork;
      return policy.sectionGates[gate] === 'enable';
    }),
  );
}

// 【補足】解決結果: 使うバンドル、有効なセクションゲート一覧、応答スタイルの設定。
export interface ResolvedPromptPolicy {
  readonly bundle: PromptBundle;
  readonly enabledSectionGates: readonly PromptSectionGateKey[];
  readonly communication: ResolvedCommunication;
}

// 【補足】バンドルを先に決め、それを behavior-policy.ts の resolvePromptBehavior() に渡して
// 振る舞いを決め、最後に有効なゲート一覧を作る。
export function resolvePromptPolicy(options: {
  readonly effectiveModel: string;
  readonly localMode: LocalPromptMode;
  readonly policy: PromptPolicySnapshot;
  readonly behaviorOverrides?: PromptBehaviorOverrides;
}): ResolvedPromptPolicy {
  const bundle = resolveBundle(
    options.effectiveModel,
    options.localMode,
    options.policy,
  );
  const behavior = resolvePromptBehavior({
    effectiveModel: options.effectiveModel,
    bundle,
    policy: options.policy,
    overrides: options.behaviorOverrides,
  });
  return Object.freeze({
    bundle,
    communication: behavior.communication,
    enabledSectionGates: resolveEnabledGates(options.policy, behavior),
  });
}

/**
 * Resolves the bundle used by model-specific tool and Agent descriptions.
 *
 * Tool schemas are rendered later than the main system prompt, after model
 * routing has selected the effective model. Keep that path on the same local
 * override + remote policy contract instead of maintaining a second model
 * allowlist in the tool layer.
 *
 * 日本語
 * モデル別のツール説明やエージェント説明で使うバンドルを解決する。
 *
 * ツールのスキーマはメインのシステムプロンプトより後、モデルルーティングで実際のモデルが
 * 決まった後に描画される。その経路でも「ローカル上書き＋リモートポリシー」という同じ取り決めを
 * 使い、ツール層に 2 つ目のモデル許可リストを持たないようにする。
 * 【補足】モデルが未確定（undefined）なら安全側の 'full'。
 */
export function resolvePromptBundleForModel(
  effectiveModel: string | undefined,
): PromptBundle {
  if (!effectiveModel) return 'full';

  return resolvePromptPolicy({
    effectiveModel,
    localMode: resolveLocalPromptMode(process.env[SIMPLE_SYSTEM_PROMPT_ENV]),
    policy: getPromptPolicySnapshot(),
  }).bundle;
}
