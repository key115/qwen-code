/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: システムプロンプトに含める「振る舞い系セクション」
// （応答スタイル・自律性・作業の引き渡し方など）をどう切り替えるかを決めるポリシー解決。
// 入力は 3 種類で、おおむね「環境変数による上書き > リモート設定のセクションゲート > モデル別設定 > 全体フラグ」
// の優先度で決まる（項目ごとに細部は異なる。下の resolvePromptBehavior() を参照）。
// - readPromptBehaviorOverrides(): prompts/turn-prompt-resolver.ts から呼ばれ、環境変数を読む。
// - resolvePromptBehavior(): prompts/bundle-resolver.ts の resolvePromptPolicy() から呼ばれる。
// 結果はプロンプトのセクション選択（どの文面をモデルに渡すか）に影響する。
import { BRAND_FIXED_ENV_PREFIX } from '../config/brand.js';

import { parseBoolean } from '../config-service/features/gateParseUtils.js';
import type {
  PromptPolicySnapshot,
  RemoteSectionMode,
} from '../config-service/features/promptPolicy.js';
import type { PromptBundle } from './types.js';

// 【補足】モデルへの「進捗報告・回答の書き方」指示の種類。
// - turn_updates: ターン中に途中経過をこまめに伝える
// - outcome_first: 結論（成果）を先に述べる
// - code_style: 軽量版（lean バンドル）向けの簡潔なスタイル
// - standard: 標準
export type CommunicationVariant =
  | 'turn_updates'
  | 'outcome_first'
  | 'code_style'
  | 'standard';

// 【補足】finalMessageRequired: 最後に必ずまとめのメッセージを出すよう指示するか。
// readonly は Java の final フィールドに近い（再代入不可）。
export interface ResolvedCommunication {
  readonly variant: CommunicationVariant;
  readonly finalMessageRequired: boolean;
}

// 【補足】環境変数による強制上書き。undefined は「未指定（他の設定に従う）」を意味する。
export interface PromptBehaviorOverrides {
  readonly turnUpdates?: boolean;
  readonly outcomeFirst?: boolean;
  readonly autonomy?: boolean;
  readonly actDontRederive?: boolean;
  readonly deliveringWork?: boolean;
  readonly frontendGuidance?: boolean;
}

// 【補足】`<ブランド接頭辞>TURN_UPDATES` などの環境変数（既定の接頭辞は `QWEN_`、例: QWEN_TURN_UPDATES=true）を
// 読み、上書き設定を作る。parseBoolean は未設定・解釈不能な値を undefined にする。
// 引数 env はテストで差し替えられるよう既定値付きにしている。Object.freeze で結果を不変にする。
export function readPromptBehaviorOverrides(
  env: NodeJS.ProcessEnv = process.env,
): PromptBehaviorOverrides {
  return Object.freeze({
    turnUpdates: parseBoolean(env[`${BRAND_FIXED_ENV_PREFIX}TURN_UPDATES`]),
    outcomeFirst: parseBoolean(env[`${BRAND_FIXED_ENV_PREFIX}OUTCOME_FIRST`]),
    autonomy: parseBoolean(env[`${BRAND_FIXED_ENV_PREFIX}AUTONOMY`]),
    actDontRederive: parseBoolean(
      env[`${BRAND_FIXED_ENV_PREFIX}ACT_DONT_REDERIVE`],
    ),
    deliveringWork: parseBoolean(
      env[`${BRAND_FIXED_ENV_PREFIX}DELIVERING_WORK`],
    ),
    frontendGuidance: parseBoolean(
      env[`${BRAND_FIXED_ENV_PREFIX}FRONTEND_GUIDANCE`],
    ),
  });
}

// 【補足】リモート設定のセクションゲート値（'enable' / それ以外）を真偽値に変換する。
// 未設定（undefined）は undefined のまま返し、`??` で次の候補へフォールバックさせる。
function explicitMode(
  mode: RemoteSectionMode | undefined,
): boolean | undefined {
  return mode === undefined ? undefined : mode === 'enable';
}

/** Resolve model policy separately from prompt length and execution surface. （プロンプトの長さ（バンドル）や実行環境（surface）とは切り離して、モデルごとのポリシーを解決する） */
// 【補足】各項目の決め方:
// - model: policy.behaviorByModel から現在のモデル名の設定を引く（Object.hasOwn で
//   プロトタイプ由来のキー（'constructor' 等）を誤って拾わないようにしている）。
// - turnUpdates: 環境変数 → セクションゲート → モデル設定 → (modernDefaults か全体フラグ) の順に最初に決まった値。
//   `??` は左辺が null/undefined のときだけ右辺を使う演算子（false は採用される点が `||` と異なる）。
// - outcomeFirst: mitigations（モデル別の対策モード）や各設定のどれかが true なら true。
// - variant: turnUpdates > outcomeFirst > lean バンドルなら code_style > standard の優先順。
// - autonomy: 全体フラグで明示的に無効化されていなければ、いずれかの有効化条件で true。
// - actDontRederive / deliveringWork: 環境変数 → セクションゲート →（deliveringWork のみ）既定値。
export function resolvePromptBehavior(options: {
  readonly effectiveModel: string;
  readonly bundle: PromptBundle;
  readonly policy: PromptPolicySnapshot;
  readonly overrides?: PromptBehaviorOverrides;
}): {
  readonly communication: ResolvedCommunication;
  readonly autonomy: boolean;
  readonly actDontRederive: boolean;
  readonly deliveringWork: boolean;
} {
  const { effectiveModel, bundle, policy, overrides = {} } = options;
  const behaviorByModel = policy.behaviorByModel;
  const model =
    behaviorByModel && Object.hasOwn(behaviorByModel, effectiveModel)
      ? behaviorByModel[effectiveModel]
      : undefined;
  const flags = policy.behaviorFlags;
  const mitigations = model?.mitigations === true;
  const modernDefaults = model?.modernDefaults === true;
  const extendedDefaults =
    model?.extendedDefaults === true &&
    flags?.extendedDefaultsDisabled !== true;

  const turnUpdates =
    overrides.turnUpdates ??
    explicitMode(policy.sectionGates['communication.turn_updates']) ??
    model?.turnUpdates ??
    (modernDefaults || flags?.turnUpdates === true);
  const outcomeFirst =
    mitigations ||
    overrides.outcomeFirst === true ||
    model?.outcomeFirst === true ||
    flags?.outcomeFirst === true;
  const variant: CommunicationVariant = turnUpdates
    ? 'turn_updates'
    : outcomeFirst
      ? 'outcome_first'
      : bundle === 'lean'
        ? 'code_style'
        : 'standard';

  return Object.freeze({
    communication: Object.freeze({
      variant,
      finalMessageRequired:
        variant === 'outcome_first' && mitigations && flags?.brief !== true,
    }),
    autonomy:
      flags?.autonomyEnabled !== false &&
      (mitigations ||
        overrides.autonomy === true ||
        policy.sectionGates['behavior.autonomy'] === 'enable' ||
        flags?.autonomy === true),
    actDontRederive:
      overrides.actDontRederive ??
      policy.sectionGates['behavior.act_dont_rederive'] === 'enable',
    deliveringWork:
      overrides.deliveringWork ??
      explicitMode(policy.sectionGates['behavior.delivering_work']) ??
      (modernDefaults || extendedDefaults || flags?.deliveringWork === true),
  });
}
