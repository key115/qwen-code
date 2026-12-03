/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Model } from '../provider/model/model.js';

// 【補足】このファイルの役割: モデル名・モデル定義（Model）に関する定数と判定ヘルパーの寄せ集め。
// - 表示用: getDisplayString / customProviderDisplaySuffix（TUI のヘッダーやステータス行、/model 一覧）
// - 能力判定: isVisionSupportedModel（画像入力の可否。packages/harness/cli/src/ui/components/InputPrompt.tsx
//   などで画像貼り付けを許可するかの判断に使う）
// - スキル一覧のトークン見積もり: getSkillListingColumnsPerToken
//   （packages/harness/core/src/attachments/generators/skill-generators.ts から呼ばれる）
// Gemini CLI からのフォーク由来で、Gemini 向けの古い判定関数（isGen3Model など）も残っている。

// 【補足】モデル自動選択を表す特別なモデル名。
export const MODEL_ALIAS_AUTO = 'auto';

export const DEFAULT_EMBEDDING_MODEL = 'gemini-embedding-001';

// Cap the thinking at 8192 to prevent run-away thinking loops.
// 思考（thinking）トークンを 8192 で頭打ちにし、思考が止まらなくなるループを防ぐ。
export const DEFAULT_THINKING_MODE = 8192;

// 【補足】旧世代の Claude モデル ID 一覧。これらは 1 トークンあたりの表示桁数を 4 と見積もる
// （新しいモデルは 3）。トークナイザーの違いによる見積もり差を吸収するためと思われる【推測】。

const LEGACY_SKILL_LISTING_MODELS = [
  'claude-3-opus',
  'claude-3-sonnet',
  'claude-3-haiku',
  'claude-3-5-sonnet',
  'claude-3-5-haiku',
  'claude-3-7-sonnet',
  'claude-opus-4-0',
  'claude-opus-4-1',
  'claude-opus-4-5',
  'claude-opus-4-6',
  'claude-sonnet-4-0',
  'claude-sonnet-4-5',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
];

/** Display-column estimate used only for the interactive Skill listing budget. （対話モードのスキル一覧の予算計算にだけ使う、1 トークンあたりの表示桁数の見積もり） */
// 【補足】戻り値型 `3 | 4` はリテラル型のユニオンで、3 か 4 以外は返せないことを型で保証している。
// スキル一覧をプロンプトに載せるとき、文字数をトークン数に換算して上限内に収めるのに使う。
// モデルもキーも無いときは安全側（保守的な見積もり）の 4 を返す。
export function getSkillListingColumnsPerToken(
  model: Model | undefined,
  key?: string,
): 3 | 4 {
  if (!model && !key) return 4;

  // Resolve listed keys to the upstream model id: direct-connection entries carry it on
  // their connection, everything else is identified by its key.
  // 一覧上のキーを上流（プロバイダー側）のモデル ID に解決する: 直接接続のエントリは connection に
  // それを持ち、それ以外はキーそのもので識別される。
  // 【補足】正規化で `.` と `_` を `-` に揃える（例: 'claude-3.5-sonnet' → 'claude-3-5-sonnet'）。
  const entry = model as
    | (Model & { connection?: { model?: string } })
    | undefined;
  const modelId = entry?.connection?.model || entry?.key || key || '';
  const normalized = modelId.trim().toLowerCase().replace(/[._]/g, '-');

  // Known IDs may carry a provider prefix or dated suffix. The unversioned
  // Opus/Sonnet 4 aliases mean 4.0; an explicit minor version must not match.
  // 既知の ID にはプロバイダー接頭辞や日付の接尾辞が付くことがある（だから includes で部分一致）。
  // バージョン無しの Opus/Sonnet 4 エイリアスは 4.0 を意味する。明示的なマイナーバージョン付きは一致させない。
  // 【補足】正規表現 `claude-(opus|sonnet)-4(?!-\d(?!\d))` は否定先読みで、
  // 'claude-sonnet-4' や 'claude-sonnet-4-20250514'（日付＝2 桁以上の数字）には一致し、
  // 'claude-sonnet-4-7'（1 桁のマイナー版）には一致しない。
  return LEGACY_SKILL_LISTING_MODELS.some((id) => normalized.includes(id)) ||
    /claude-(opus|sonnet)-4(?!-\d(?!\d))/.test(normalized)
    ? 4
    : 3;
}

function capitalizeFirst(s: string): string {
  if (!s) return s;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// 【補足】UI に表示するモデル名を決める。優先順位は 1) モデル定義の displayName、
// 2) 'auto' なら 'Auto'、3) モデル名の先頭を大文字化したもの。
// 引数 model の既定値 `entry?.key ?? ''` のように、TS では既定値に前の引数を使える。
// 呼び出し元: packages/harness/cli/src/ui/components/QwenCodeWelcomeHeader.tsx など。
export function getDisplayString(
  entry: Model | undefined,
  model: string = entry?.key ?? '',
) {
  // Listed models first — model keys like 'qwen-max' have a display name.
  // 一覧に載っているモデルを優先する — 'qwen-max' のようなモデルキーには表示名がある。
  if (entry?.displayName) {
    return capitalizeFirst(entry.displayName);
  }

  if (model === MODEL_ALIAS_AUTO) {
    return 'Auto';
  }

  return capitalizeFirst(model);
}

/**
 * The disambiguation suffix appended to custom-provider model labels: two
 * providers can expose the same display name, so the provider name is shown
 * alongside it unless the model is first-party-branded. Single source for the rule
 * shared by the `/model` list and the status line; system and direct-connection models
 * carry no suffix.
 *
 * 日本語
 * カスタムプロバイダーのモデル表示名に付ける識別用の接尾辞。2 つのプロバイダーが同じ表示名の
 * モデルを公開していることがあるため、自社ブランドのモデルでない限りプロバイダー名を併記する。
 * `/model` 一覧とステータス行で共有されるルールの唯一の実装箇所。システムモデルと
 * 直接接続モデルには接尾辞を付けない。
 *
 * 【補足】例: { source: 'custom', provider: 'openrouter' } → ' (openrouter)'。
 * provider が 'qoder'（自社ブランド）や、source が 'custom' 以外なら ''。
 */
export function customProviderDisplaySuffix(model: {
  source?: string;
  provider?: string;
}): string {
  return model.source === 'custom' &&
    model.provider &&
    model.provider !== 'qoder'
    ? ` (${model.provider})`
    : '';
}

/**
 * Checks if the model is a Pro model.
 *
 * 日本語
 * Pro モデルかを判定する（モデル名に 'pro' を含むかの単純な部分一致）。
 */
export function isProModel(model: string): boolean {
  return model.toLowerCase().includes('pro');
}

/**
 * Checks if the model is a Gen 3 model.
 *
 * 日本語
 * 第 3 世代（Gemini 3 系）のモデルかを判定する（'gemini-3'、'gemini-3.x'、'gemini-3-xxx' に一致）。
 */
export function isGen3Model(model: string): boolean {
  return /^gemini-3(\.|-|$)/.test(model);
}

/**
 * Checks if the model is a "custom" model (not a built-in branded model).
 *
 * 日本語
 * 「カスタム」モデル（組み込みのブランドモデルではないもの）かを判定する。
 * 【補足】実装上は 'auto' 以外をすべてカスタム扱いにしている。
 */
export function isCustomModel(model: string): boolean {
  return model !== MODEL_ALIAS_AUTO;
}

/**
 * Checks if the model is an auto model.
 *
 * 日本語
 * 自動選択（auto）モデルかを判定する。
 */
export function isAutoModel(model: string): boolean {
  return model === MODEL_ALIAS_AUTO;
}

/** Shared implementation — checks the listed model's vision capability. （共通実装 — 一覧に載ったモデルの画像認識（vision）能力を確認する。モデル不明なら false） */
function hasVisionCapability(model: Model | undefined): boolean {
  return model?.capabilities.vision ?? false;
}

/**
 * Checks if the model supports multimodal function responses (multimodal data nested within function response).
 * This is supported in Gen 3.
 *
 * 日本語
 * モデルがマルチモーダルな関数応答（function response の中に画像などのマルチモーダルデータを
 * 入れ子にしたもの）に対応しているかを判定する。第 3 世代で対応している。
 * 【注意: 実装との差異】実装は世代ではなく vision 能力の有無で判定しており、
 * @param の説明も「モデル名」だが実際の引数は Model オブジェクト。
 * 【補足】ツール（例: 画像ファイルの読み取り）の結果に画像を含めて返せるかの判断に使う
 * （packages/harness/core/src/utils/generateContentResponseUtilities.ts）。
 *
 * @param model The model name to check. （判定対象のモデル）
 * @returns True if the model supports multimodal function responses. （対応していれば true）
 */
export function supportsMultimodalFunctionResponse(
  model: Model | undefined,
): boolean {
  return hasVisionCapability(model);
}

/**
 * Checks whether the given model accepts image inputs (vision-language).
 *
 * Backed by the listed model's `capabilities.vision`. When the snapshot is
 * missing the entry (e.g. models not yet listed or old-version backend), this
 * conservatively returns `false` so the runtime
 * blocks image input rather than silently sending images the model cannot
 * understand.
 *
 * Used to gate user image input (paste/drag/SDK content blocks) and image
 * tool reads (FileRead on .png/.jpg/.jpeg/.gif/.webp).
 *
 * 日本語
 * 指定モデルが画像入力を受け付けるか（vision-language 対応か）を判定する。
 *
 * 一覧上のモデル定義の `capabilities.vision` に基づく。スナップショットにエントリが無い場合
 * （まだ一覧に載っていないモデルや旧バージョンのバックエンドなど）は保守的に `false` を返し、
 * モデルが理解できない画像を黙って送るのではなく、実行時に画像入力をブロックする。
 *
 * ユーザーの画像入力（貼り付け/ドラッグ/SDK のコンテンツブロック）と、ツールによる画像読み取り
 * （FileRead での .png/.jpg/.jpeg/.gif/.webp）を許可するかの判定に使う。
 *
 * @param model The model name to check. （判定対象のモデル。実際には名前ではなく Model オブジェクト）
 * @returns True if the model can ingest images. （画像を取り込めれば true）
 */
export function isVisionSupportedModel(model: Model | undefined): boolean {
  return hasVisionCapability(model);
}
