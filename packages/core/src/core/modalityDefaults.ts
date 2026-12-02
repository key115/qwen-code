/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル名から「入力として受け付けるモダリティ（画像 / PDF /
// 音声 / 動画）」の既定値を推定する defaultModalities() と、Qwen 系モデルの推論
// （reasoning / thinking）関連のワイヤー仕様判定ヘルパーを提供する。
// - defaultModalities の呼び出し元: packages/core/src/models/modelConfigResolver.ts、
//   packages/core/src/models/modelRegistry.ts など（設定でモダリティが未指定のとき）
// - isQwenFamilyWireModel / isTieredEffortWireModel の呼び出し元:
//   openaiContentGenerator/pipeline.ts、openaiContentGenerator/provider/dashscope.ts、
//   config/config.ts など。
// モダリティ判定を誤ると、未対応のメディアを API に送って回復不能なエラーになるため、
// 未知のモデルは安全側（テキストのみ）に倒す設計。
import type { InputModalities } from './contentGenerator.js';
import { normalize } from './tokenLimits.js';
import { lookupModelCatalog } from '../models/model-catalog.js';
import { parseModelReasoningCapabilities } from './reasoning-effort.js';

// 【補足】全モダリティ対応を表す共通定数。
const FULL_MULTIMODAL: InputModalities = {
  image: true,
  pdf: true,
  audio: true,
  video: true,
};

/**
 * Ordered regex patterns: most specific -> most general (first match wins).
 * Default for unknown models is text-only (empty object = all false).
 *
 * 日本語
 * 順序付きの正規表現パターン: 最も具体的なもの → 最も一般的なもの（最初にマッチしたものを採用）。
 * 未知のモデルの既定はテキストのみ（空オブジェクト = すべて false）。
 * 【補足】`Array<[RegExp, InputModalities]>` はタプル（固定長・位置ごとに型が決まる配列）の配列。
 * Java なら Pair<Pattern, Modalities> のリストに相当する。並び順そのものが仕様なので、
 * 新しい行を足すときはより一般的なパターンより前に置く必要がある。
 */
const MODALITY_PATTERNS: Array<[RegExp, InputModalities]> = [
  // -------------------
  // Google Gemini — full multimodal
  // Google Gemini — 完全マルチモーダル
  // -------------------
  [/^gemini-3/, FULL_MULTIMODAL],
  [/^gemini-/, FULL_MULTIMODAL],

  // -------------------
  // OpenAI — image by default for all gpt/o-series models
  // OpenAI — gpt / o シリーズの全モデルで既定は画像対応
  // -------------------
  [/^gpt-5/, { image: true }],
  [/^gpt-/, { image: true }],
  [/^o\d/, { image: true }],

  // -------------------
  // Anthropic Claude — image + pdf
  // Anthropic Claude — 画像と PDF に対応
  // -------------------
  [/^claude-/, { image: true, pdf: true }],

  // -------------------
  // Alibaba / Qwen
  // Alibaba / Qwen（アリババの Qwen 系）
  // -------------------
  // Qwen Omni models: full multimodal (image + audio + video) — the omni
  // harness targets these. Must precede the qwen3.x-plus/qwen fallbacks:
  // "qwen3.5-omni-plus" would otherwise match /^qwen/ and be text-only.
  // Qwen Omni モデル: 完全マルチモーダル（画像 + 音声 + 動画）— omni ハーネスの対象。
  // qwen3.x-plus / qwen のフォールバックより前に置く必要がある:
  // そうしないと "qwen3.5-omni-plus" が /^qwen/ にマッチしてテキストのみになってしまう。
  [/^qwen\d*\.?\d*-omni/, FULL_MULTIMODAL],
  [/^qwen-omni/, FULL_MULTIMODAL],
  // Qwen Plus models: image + video support
  // Qwen Plus モデル: 画像 + 動画に対応
  [/^qwen3\.5-plus/, { image: true, video: true }],
  [/^qwen3\.6-plus/, { image: true, video: true }],
  [/^qwen3\.7-plus/, { image: true, video: true }],
  // The stable Qwen 3.8 chat models accept images and video. Max variants
  // without catalog metadata default to image input.
  // 安定版 Qwen 3.8 チャットモデルは画像と動画を受け付ける。カタログのメタデータが無い
  // Max の派生版は既定で画像入力のみとする。
  [/^qwen3\.8-flash/, { image: true, video: true }],
  [/^qwen3\.8-plus/, { image: true, video: true }],
  [/^qwen3\.8-max$/, { image: true, video: true }],
  [/^qwen3\.8-max/, { image: true }],
  // qwen4-max is native multimodal (text/image/video input). Named ahead of
  // the text-only /^qwen/ fallback so a served id without catalog metadata
  // still accepts media.
  // qwen4-max はネイティブなマルチモーダル（テキスト / 画像 / 動画入力）。テキストのみの
  // /^qwen/ フォールバックより前に置くことで、カタログのメタデータが無い提供 ID でも
  // メディアを受け付けるようにする。
  [/^qwen4-max/, { image: true, video: true }],
  // 【補足】coder-model は Qwen OAuth の既定モデル名（config/models.ts の DEFAULT_QWEN_MODEL）。
  [/^coder-model$/, { image: true, video: true }],

  // Qwen VL (vision-language) models: image + video
  // Qwen VL（視覚言語）モデル: 画像 + 動画
  [/^qwen-vl-/, { image: true, video: true }],
  // Ollama names these `qwen3-vl:8b` and `qwen2.5vl:7b`, so the tag strip
  // leaves a bare `qwen3-vl` or a `qwen2.5vl` with no hyphen.
  // Ollama ではこれらが `qwen3-vl:8b` や `qwen2.5vl:7b` という名前なので、タグ（`:8b` 等）を
  // 除去すると素の `qwen3-vl` や、ハイフンなしの `qwen2.5vl` が残る。
  [/^qwen3-?vl(?:-|$)/, { image: true, video: true }],
  // Open-weight Qwen2-VL / Qwen2.5-VL, including sizes and quantized builds
  // the bundled catalog has no entry for (32B, 3B, -AWQ, -FP8).
  // オープンウェイトの Qwen2-VL / Qwen2.5-VL。同梱カタログにエントリが無いサイズや
  // 量子化ビルド（32B、3B、-AWQ、-FP8）も含む。
  [/^qwen2(?:\.5)?-?vl(?:-|$)/, { image: true, video: true }],
  // QVQ visual reasoning models.
  // QVQ 視覚推論モデル。
  [/^qvq-/, { image: true }],

  // Qwen coder / text models: text-only
  // Qwen のコーダー / テキストモデル: テキストのみ
  [/^qwen3-coder-/, {}],
  // Qwen3.6-35B-A3B (local quant variants) — image + video
  // Qwen3.6-35B-A3B（ローカル量子化版）— 画像 + 動画
  [/^qwen3\.6-35b/, { image: true, video: true }],
  [/^qwen/, {}],

  // -------------------
  // DeepSeek — text-only, except explicit vision variants and the official
  // API's `deepseek-flash` alias (served by multimodal V4.1 Flash). The
  // DashScope `deepseek-v4.1-flash` ids stay text-only.
  // (QwenLM/qwen-code#10270)
  // DeepSeek — テキストのみ。ただし明示的な vision 派生版と、公式 API の `deepseek-flash`
  // エイリアス（マルチモーダルの V4.1 Flash が提供）は除く。DashScope の
  // `deepseek-v4.1-flash` という ID はテキストのみのまま。
  // -------------------
  [/^deepseek-.*vision/, { image: true }],
  [/^deepseek-flash$/, { image: true }],
  [/^deepseek/, {}],

  // -------------------
  // Zhipu GLM — v-suffix ids are vision models; others are text-only
  // (QwenLM/qwen-code#10270)
  // Zhipu GLM — 末尾に v の付く ID は視覚モデル、それ以外はテキストのみ
  // -------------------
  [/^glm-[0-9.]+v/, { image: true }],
  // glm-5.3-flash natively integrates vision input (no v suffix)
  // glm-5.3-flash は（v サフィックスなしで）視覚入力をネイティブに統合している
  [/^glm-5\.3-flash/, { image: true }],
  [/^glm-5(?:-|$)/, {}],
  [/^glm-/, {}],

  // -------------------
  // MiniMax — M3 supports image + video input; older models default to text-only
  // MiniMax — M3 は画像 + 動画入力に対応。それ以前のモデルは既定でテキストのみ
  // -------------------
  [/^minimax-m3/i, { image: true, video: true }],
  [/^minimax-/, {}],

  // -------------------
  // Moonshot / Kimi
  // Moonshot / Kimi のモデル群
  // -------------------
  // Kimi Code exposes the K3 generation without the `kimi-` prefix, so the
  // prefix is optional here too. Its 256K variant accepts images but not
  // video, so it is named ahead of the video-capable row.
  // Kimi Code は K3 世代を `kimi-` 接頭辞なしで公開しているので、ここでも接頭辞は任意にする。
  // 256K 版は画像は受け付けるが動画は受け付けないので、動画対応の行より前に置く。
  [/^(?:kimi-)?k3-256k/, { image: true }],
  [/^(?:kimi-)?k3/, { image: true, video: true }],
  [/^kimi-k2\./, { image: true, video: true }],
  [/^kimi-/, {}],

  // -------------------
  // ByteDance Doubao — Seed-series and *-vision / *-vl models accept image
  // input; other Doubao models (pro / lite / text) are text-only.
  // (QwenLM/qwen-code#4876)
  // ByteDance Doubao — Seed シリーズと *-vision / *-vl モデルは画像入力を受け付ける。
  // それ以外の Doubao モデル（pro / lite / text）はテキストのみ。
  // -------------------
  // seedance (text→video) and seedream (text→image) are generation models with
  // text-only input — exclude them before the multimodal Seed chat series.
  // seedance（テキスト→動画）と seedream（テキスト→画像）は入力がテキストのみの生成モデル —
  // マルチモーダルな Seed チャットシリーズより前で除外する。
  [/^doubao-seed(ance|ream)/, {}],
  [/^doubao-seed/, { image: true }],
  [/^doubao-.*(vision|vl)/, { image: true }],
  [/^doubao/, {}],

  // -------------------
  // Other open-weight vision models, commonly served through Ollama, vLLM and
  // other OpenAI-compatible servers: Meta's Llama 3.2 Vision and Llama 4,
  // LLaVA, and Mistral's Pixtral and Small 3.1 / 3.2 all accept images.
  // その他のオープンウェイト視覚モデル。Ollama、vLLM などの OpenAI 互換サーバーで
  // よく提供される: Meta の Llama 3.2 Vision と Llama 4、LLaVA、Mistral の Pixtral と
  // Small 3.1 / 3.2 はいずれも画像を受け付ける。
  // -------------------
  [/^llama-?3\.2-(?:\d+b-)?vision/, { image: true }],
  [/^llama-?4(?:-|$)/, { image: true }],
  [/^llava/, { image: true }],
  [/^pixtral/, { image: true }],
  [/^mistral-small-?3\.[12](?:-|$)/, { image: true }],
];

/**
 * Return the default input modalities for a model based on its name.
 *
 * Uses the same normalize-then-regex pattern as {@link tokenLimit}, merged
 * with the models.dev catalog entry. PDF stays explicit because it selects a
 * different file-reading path; other catalog modalities can extend a known
 * family. A model neither source knows stays text-only (empty object) to avoid
 * sending unsupported media types that would cause unrecoverable API errors.
 *
 * 日本語
 * モデル名に基づき、そのモデルの既定の入力モダリティを返す。
 *
 * {@link tokenLimit} と同じ「正規化してから正規表現」の方式を使い、models.dev カタログの
 * エントリとマージする。PDF は別のファイル読み込み経路を選ぶことになるので明示指定のままに
 * する（カタログからは採用しない）。それ以外のカタログ上のモダリティは既知のファミリーを
 * 拡張できる。どちらの情報源も知らないモデルはテキストのみ（空オブジェクト）のままにし、
 * 回復不能な API エラーを起こす未対応メディアタイプの送信を避ける。
 * 【補足】処理手順:
 *   1. normalize() でモデル名を正規化（小文字化・プロバイダー接頭辞や Ollama タグの除去等）
 *   2. カタログのモダリティをコピーし、pdf だけ削除
 *   3. MODALITY_PATTERNS を上から照合し、最初にマッチした値でカタログ値を上書きして返す
 *      （`{ ...a, ...b }` は後に書いた b が優先されるオブジェクトのマージ）
 *   4. どれにもマッチしなければカタログ値（無ければ空 = テキストのみ）を返す
 */
export function defaultModalities(model: string): InputModalities {
  const norm = normalize(model);
  const fromCatalog = { ...lookupModelCatalog(norm)?.modalities };
  delete fromCatalog.pdf;
  for (const [regex, modalities] of MODALITY_PATTERNS) {
    if (regex.test(norm)) {
      return { ...fromCatalog, ...modalities };
    }
  }
  return fromCatalog;
}

/**
 * True for wire model ids in the qwen family: any `qwen*` id plus
 * `coder-model`, the QWEN_OAUTH default (DEFAULT_QWEN_MODEL in
 * config/models.ts, aliased to a Qwen 3.6 Plus hybrid), which doesn't
 * start with `qwen` but is the most common hybrid-thinking model for
 * first-time users. Shared by the pipeline's disable/tool-choice gates
 * and the DashScope provider's effort mapping so the family fact lives
 * in one place.
 *
 * 日本語
 * qwen ファミリーのワイヤー（実際に API へ送る）モデル ID なら true: `qwen*` で始まる任意の ID と
 * `coder-model`。後者は QWEN_OAUTH の既定モデル（config/models.ts の DEFAULT_QWEN_MODEL。
 * Qwen 3.6 Plus のハイブリッド思考モデルのエイリアス）で、`qwen` で始まらないが初めての
 * ユーザーが最もよく使うハイブリッド思考モデルである。パイプラインの思考無効化 / tool-choice
 * のゲートと、DashScope プロバイダーの effort（推論強度）マッピングで共有し、「どれが
 * qwen ファミリーか」という事実を 1 か所にまとめている。
 */
export function isQwenFamilyWireModel(model: string | undefined): boolean {
  if (!model) {
    return false;
  }
  const normalized = model.toLowerCase();
  return normalized.startsWith('qwen') || normalized === 'coder-model';
}

/**
 * Qwen families beyond the legacy qwen3.8-max prefix that speak the same
 * tiered `reasoning_effort` contract: the invitation-only latest-series
 * previews and the qwen4 family. Shared by the wire gate and the CLI
 * controls fallback so the family fact lives in one place. The `qwen4`
 * prefix is intentionally unanchored (maintainer directive): every current
 * and future qwen4 variant takes the tiered contract.
 *
 * 日本語
 * 旧来の qwen3.8-max 接頭辞以外で、同じ段階型（tiered）の `reasoning_effort` 契約を話す
 * Qwen ファミリー: 招待制の latest-series プレビューと qwen4 ファミリー。ワイヤー側のゲートと
 * CLI の操作系フォールバックで共有し、ファミリーの事実を 1 か所にまとめている。`qwen4` 接頭辞は
 * 意図的に境界なし（メンテナー指示）: 現在および将来のすべての qwen4 派生版が段階型契約を使う。
 * 【補足】「段階型」とは reasoning_effort に low / medium / high のような複数段階を指定できる
 * 方式のこと【推測】（オン/オフのみの toggle 型と対比）。
 */
export function isTieredEffortQwenPrefix(model: string | undefined): boolean {
  if (!model) {
    return false;
  }
  const normalized = model.toLowerCase();
  return (
    normalized.startsWith('qwen-latest-series-invite-') ||
    normalized.startsWith('qwen4')
  );
}

/**
 * A configured Qwen reasoning protocol takes precedence over the legacy
 * qwen3.8-max family fallback. Other providers use independent wire rules.
 *
 * 日本語
 * 設定された Qwen の推論プロトコルは、旧来の qwen3.8-max ファミリーによるフォールバックより
 * 優先される。他のプロバイダーは独立したワイヤー規則を使う。
 * 【補足】判定の流れ:
 *   1. configuredReasoning（モデル設定の reasoning 能力）が解析できれば、それを正とする:
 *      qwen ファミリーで、toggle のみではなく、無効化フィールドが reasoning_effort なら true。
 *   2. 設定が無ければ、モデル名が qwen3.8-max で始まるか isTieredEffortQwenPrefix に該当するかで判定。
 * 呼び出し元: openaiContentGenerator/pipeline.ts、provider/dashscope.ts、config/config.ts。
 */
export function isTieredEffortWireModel(
  model: string | undefined,
  configuredReasoning?: unknown,
): boolean {
  if (!model) {
    return false;
  }
  const reasoning = parseModelReasoningCapabilities(configuredReasoning);
  if (reasoning) {
    return (
      isQwenFamilyWireModel(model) &&
      !reasoning.toggleOnly &&
      reasoning.disableField === 'reasoning_effort'
    );
  }
  return (
    model.toLowerCase().startsWith('qwen3.8-max') ||
    isTieredEffortQwenPrefix(model)
  );
}
