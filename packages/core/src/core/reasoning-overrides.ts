/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { ContentGeneratorConfig } from './contentGenerator.js';
import { getRequestModel } from './request-model.js';
import type {
  AvailableModel,
  ModelReasoningCapabilities,
} from '../models/types.js';
import { ALL_PROVIDERS } from '../providers/all-providers.js';
import { normalize } from './tokenLimits.js';
import {
  getBuiltinDeepSeekReasoning,
  isDeepSeekEstablishedHost,
  normalizeDeepSeekReasoningEffort,
} from './deepseek-reasoning.js';
import { getBuiltinGeminiReasoning } from './gemini-reasoning.js';
import { getBuiltinKimiK3Reasoning } from './kimi-reasoning.js';
import { isOpenRouterHostname } from './openaiContentGenerator/provider/openrouter.js';
import { QWENCLOUD_MAAS_HOSTS } from './dashscope-source-config.js';
import {
  parseClaudeModelVersion,
  anthropicSupportedEffortTiers,
} from './anthropic-reasoning.js';
import {
  clampReasoningEffort,
  getGptReasoningCapabilities,
  isReasoningEffortPlaceholder,
  parseModelReasoningCapabilities,
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from './reasoning-effort.js';

// 【補足】このファイルの役割: モデルごとの推論（reasoning / thinking）能力を「解決」する中核ロジック。
// settings の `capabilities.reasoning` 宣言（明示指定）と、組み込みの知識（DeepSeek / Gemini / Kimi /
// GPT / Claude の既定表、プロバイダー登録 ALL_PROVIDERS）を組み合わせて、次を決める:
//   - profile（どのワイヤ形式で推論パラメータを送るか。例: 'openai-effort' なら reasoning_effort）
//   - 対応する effort 段階・既定段階・オン/オフのみか（toggleOnly）・無効化できるか（canDisable）
// 主な呼び出し元:
//   - packages/core/src/config/config.ts（validateReasoningCapabilities で設定を厳格検証、captureReasoningSnapshot）
//   - packages/core/src/models/content-generator-config.ts（resolveReasoningCapabilities）
//   - openaiContentGenerator/pipeline.ts・anthropicContentGenerator.ts（リクエスト整形時の getEffectiveReasoning 等）
//   - packages/cli/src/acp-integration/model-configuration.ts（UI 表示用の解決）

// 【補足】推論パラメータの送り方（プロファイル）の一覧。`as const` により各要素がリテラル型として保持され、
// 次行の `(typeof REASONING_PROFILES)[number]` で「配列要素のユニオン型」を自動導出できる
// （値の配列と型を一箇所で管理する TypeScript の定番手法。Java では enum.values() に近い）。
// （OpenAI 互換系の送信形式は openaiContentGenerator/pipeline.ts の profileReasoning() で確認できる）
//   openai-effort      : `reasoning_effort`（無効時は 'none'）
//   openai-reasoning   : `reasoning` オブジェクト（OpenAI Responses API / OpenRouter）
//   deepseek-openai    : `thinking: { type }`（または enable_thinking）＋ `reasoning_effort`
//   dashscope-effort / dashscope-thinking : DashScope（Alibaba Cloud）の `reasoning_effort` / `enable_thinking`
//   qwen-chat-template : `chat_template_kwargs.enable_thinking`（Qwen のチャットテンプレート引数）
//   anthropic-manual / anthropic-adaptive : Claude の手動形式 / 4.6 以降の adaptive 形式
//   deepseek-anthropic : Anthropic 互換エンドポイント経由の DeepSeek
//   gemini             : Gemini の thinking 設定
// 【推測】anthropic-* / gemini の具体的なワイヤ形式は各 ContentGenerator 側の実装に依存する。
export const REASONING_PROFILES = [
  'openai-effort',
  'openai-reasoning',
  'deepseek-openai',
  'dashscope-effort',
  'dashscope-thinking',
  'qwen-chat-template',
  'anthropic-manual',
  'anthropic-adaptive',
  'deepseek-anthropic',
  'gemini',
] as const;
export type ReasoningProfile = (typeof REASONING_PROFILES)[number];
// 【補足】settings の `capabilities.reasoning` に書ける宣言の形（明示的な上書き）。
// `thinking?: true` や `canDisable?: false` のようにリテラル型を使い、「書くなら必ずこの値」を型で表している。
export type ModelReasoningOverride = {
  profile?: ReasoningProfile;
  efforts?: readonly ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  thinking?: true;
  toggleOnly?: boolean;
  canDisable?: false;
  disableField?: ModelReasoningCapabilities['disableField'];
};
// 【補足】解決済みの推論能力。`A & B` は交差型（intersection type）で、両方のプロパティを併せ持つ型
// （Java のインターフェース多重実装に近い）。profile が無い場合は「明示宣言（thinking: true 形式）が
// そのまま採用された」ことを意味し、後段で組み込みの正規化を控える判断に使われる（getEffectiveReasoning 参照）。
// defaultEnabled は GPT 系の既定表から来る「既定で思考を有効にするか」。
export type ResolvedReasoning = ModelReasoningCapabilities & {
  profile?: ReasoningProfile;
  defaultEnabled?: boolean;
};
// 【補足】利用可能モデル一覧の推論宣言を、ある時点で凍結（Object.freeze）したスナップショット。
// captureReasoningSnapshot() が作り、ContentGeneratorConfig.reasoningSnapshot として持ち回され、
// resolveReasoningDeclaration() がルート（authType + モデル ID + baseUrl）に合う行を探すのに使う。
// `Pick<T, K>` は T から指定キーだけを取り出した型（Java には無い型レベルの射影）。
export type ReasoningSnapshot = ReadonlyArray<
  Readonly<
    Pick<AvailableModel, 'id' | 'authType' | 'baseUrl' | 'registryBaseUrl'> & {
      reasoning: ModelReasoningOverride | undefined;
    }
  >
>;
// 【補足】推論能力の解決に必要な「ルート」情報（どのモデルに、どの認証方式・どの API ホストで送るか）。
type Route = Pick<
  ContentGeneratorConfig,
  'model' | 'authType' | 'baseUrl' | 'thinkingMandatory'
>;

// 【補足】不正な宣言を検出したときに例外を投げる共通処理。戻り値型 `never` は「決して正常に戻らない」
// ことを表し、`return invalidReasoning(route)` と書いても型上は問題にならない。
function invalidReasoning(route: Route): never {
  throw new Error(
    `Model "${route.model}" capabilities.reasoning: invalid profile, efforts or defaultEffort`,
  );
}

// 【補足】settings の `capabilities.reasoning` 宣言の「形」だけを検証する（組み込み知識との合成はしない）。
// - 未宣言なら undefined
// - profile が無く `thinking` / `disableField` を含む旧来形式なら parseModelReasoningCapabilities() に委ねる
//   （その場合、不正でも例外ではなく undefined が返る）
// - それ以外は未知のキー・不正な profile / efforts / defaultEffort を検出したら例外を投げる
// 呼び出し元: 同ファイルの validateReasoningCapabilities()。
export function validateReasoningDeclaration(
  route: Route,
  declaration: unknown,
): ModelReasoningOverride | undefined {
  if (declaration === undefined) return undefined;
  if (
    !declaration ||
    typeof declaration !== 'object' ||
    Array.isArray(declaration)
  )
    return invalidReasoning(route);
  const input = declaration as ModelReasoningOverride;
  if (
    input.profile === undefined &&
    ('thinking' in input || 'disableField' in input)
  )
    return parseModelReasoningCapabilities(input);
  if (
    !Object.keys(input).length ||
    Object.keys(input).some(
      (key) =>
        ![
          'profile',
          'efforts',
          'defaultEffort',
          'thinking',
          'toggleOnly',
          'canDisable',
          'disableField',
        ].includes(key),
    )
  )
    return invalidReasoning(route);
  if (
    (input.profile !== undefined &&
      !REASONING_PROFILES.includes(input.profile)) ||
    (input.thinking !== undefined && input.thinking !== true) ||
    (input.toggleOnly !== undefined && typeof input.toggleOnly !== 'boolean') ||
    (input.canDisable !== undefined && input.canDisable !== false)
  )
    return invalidReasoning(route);
  if (
    input.efforts !== undefined &&
    (!Array.isArray(input.efforts) ||
      !input.efforts.length ||
      input.efforts.some((tier) => !REASONING_EFFORT_TIERS.includes(tier)) ||
      new Set(input.efforts).size !== input.efforts.length)
  )
    return invalidReasoning(route);
  if (
    input.defaultEffort !== undefined &&
    (!REASONING_EFFORT_TIERS.includes(input.defaultEffort) ||
      (input.efforts && !input.efforts.includes(input.defaultEffort)))
  )
    return invalidReasoning(route);
  return input;
}

// 【補足】validateReasoningCapabilities() の「例外を握りつぶす」版。不正な宣言は undefined
// （＝推論能力の宣言なし）として扱い、実行時のリクエスト整形を止めない。
// 呼び出し元: packages/core/src/models/content-generator-config.ts、
// 同ファイルの resolveReasoningForModel()（strict = false の場合）。
export function resolveReasoningCapabilities(
  route: Route,
  declaration: unknown,
): ResolvedReasoning | undefined {
  try {
    return validateReasoningCapabilities(route, declaration);
  } catch {
    return undefined;
  }
}

// 【補足】ルートと宣言から最終的な推論能力（ResolvedReasoning）を決める本体。不正なら例外を投げる（厳格版）。
// 処理の流れ:
//   1. 宣言が無ければ組み込みの既定値を返す（qwen-subscription 固定値 → DeepSeek → Gemini → Kimi K3 の順）
//   2. 宣言の形を validateReasoningDeclaration() で検証。旧来形式（thinking: true）ならそれを採用
//   3. プロバイダー登録（ALL_PROVIDERS）から baseUrl とモデル ID が一致する既知モデルの能力（known）を探し、
//      継承元（inherited）とする。toggleOnly モデルへの部分上書きはここで確定
//   4. GPT / Claude / Gemini の組み込み表も参照し、何の手掛かりも無く profile も無ければエラー
//   5. authType とホスト名から profile を推定（明示指定があればそれを優先）
//   6. profile が authType のプロトコル（openai / anthropic / gemini）と矛盾しないか検査
//   7. disableField・efforts・defaultEffort を継承と上書きから合成し、必要なら defaultEffort を丸め込む
//   8. canDisable（思考を無効化できない）を付与し、parseModelReasoningCapabilities() で最終検証
// 呼び出し元: packages/core/src/config/config.ts（設定読み込み時の厳格検証）、resolveReasoningForModel()。
export function validateReasoningCapabilities(
  route: Route,
  declaration: unknown,
): ResolvedReasoning | undefined {
  if (declaration === undefined) {
    // 【補足】Qwen サブスクリプション認証は固定の能力（low / medium / xhigh、enable_thinking で無効化）を持つ。
    if (route.authType === 'qwen-subscription') {
      return {
        thinking: true,
        efforts: ['low', 'medium', 'xhigh'],
        defaultEffort: 'medium',
        disableField: 'enable_thinking',
      };
    }
    // 【補足】`a ?? b ?? c` は左から順に最初の null/undefined でない値を返す連鎖。
    return (
      getBuiltinDeepSeekReasoning(route) ??
      getBuiltinGeminiReasoning(route) ??
      getBuiltinKimiK3Reasoning(route)
    );
  }
  const input = validateReasoningDeclaration(route, declaration);
  if (!input) return undefined;
  if (input.profile === undefined && 'thinking' in input)
    return parseModelReasoningCapabilities(input);
  const model = normalize(route.model);
  // 【補足】baseUrl が一致するプロバイダープリセットを探す。プリセットの baseUrl は文字列か、
  // 地域別などの選択肢の配列（{ url }[]）のどちらか。
  const provider = ALL_PROVIDERS.find((candidate) =>
    typeof candidate.baseUrl === 'string'
      ? candidate.baseUrl === route.baseUrl
      : candidate.baseUrl?.some((option) => option.url === route.baseUrl),
  );
  const known = (
    provider?.models?.find((candidate) => candidate.id === route.model) ??
    provider?.models?.find((candidate) => candidate.id === model)
  )?.capabilities?.reasoning;
  const builtinKimi = getBuiltinKimiK3Reasoning(route);
  const inherited = parseModelReasoningCapabilities(known ?? builtinKimi);
  // 【補足】継承元がオン/オフのみ（toggleOnly）のモデルに profile 無しで上書きする場合、
  // effort 段階は指定できない（指定すればエラー）。継承元と上書きをマージして終了する。
  if (!input.profile && inherited?.toggleOnly) {
    if (input.efforts || input.defaultEffort) return invalidReasoning(route);
    return parseModelReasoningCapabilities({ ...inherited, ...input });
  }
  const gpt = getGptReasoningCapabilities(route.model);
  const claude =
    route.authType === 'anthropic'
      ? parseClaudeModelVersion(route.model)
      : undefined;
  const gemini = getBuiltinGeminiReasoning(route);
  const tieredGemini = gemini?.toggleOnly ? undefined : gemini;
  // 【補足】継承元も GPT/Claude/Gemini の組み込み表も無く、profile の明示も無いと、
  // どのワイヤ形式で送るか決められないためエラーにする。
  if (!inherited && !gpt && !claude && !gemini && !input.profile)
    return invalidReasoning(route);
  const auth = route.authType;
  let host = '';
  // 【補足】baseUrl が不正な URL だと new URL() が例外を投げるので、その場合はホスト名なしとして扱う。
  try {
    host = new URL(route.baseUrl ?? '').hostname.toLowerCase();
  } catch {
    host = '';
  }
  // Host-or-subdomain, anchored, so a forged `maas.qianwenaiapi.com.evil.com`
  // cannot match while the `token-plan.` subscription subdomains still do. The
  // QwenCloud hosts are dotted and matched literally rather than spliced into
  // the alternation above, which keeps them out of regex-escaping duty; the
  // list itself comes from the attribution leaf (#15107).
  //
  // 日本語
  // 「ホスト自体またはそのサブドメイン」を末尾固定（anchored）で照合するので、偽装された
  // `maas.qianwenaiapi.com.evil.com` は一致せず、`token-plan.` で始まるサブスクリプション用
  // サブドメインは一致する。QwenCloud のホストはドットを含むため、上の正規表現の選択肢に
  // 埋め込まず文字列として照合し、正規表現のエスケープを不要にしている。ホスト一覧自体は
  // 帰属（attribution）用のモジュールから来る（#15107）。
  //
  // 【補足】dashscope が true なら Alibaba Cloud DashScope 系エンドポイントとみなし、
  // qwen モデルの profile を dashscope-* にする（下の profile 推定を参照）。
  const dashscope =
    auth === 'qwen-oauth' ||
    /(^|\.)(dashscope(?:-intl|-us)?\.aliyuncs\.com|alibaba-inc\.com|aliyun-inc\.com|alicloudapi\.com)$/.test(
      host,
    ) ||
    QWENCLOUD_MAAS_HOSTS.some(
      (domain) => host === domain || host.endsWith(`.${domain}`),
    ) ||
    /^token-plan\..+\.maas\.aliyuncs\.com$/.test(host);
  // 【補足】profile の推定（明示指定 input.profile があればそれを優先）。ネストした三項演算子の判定順:
  //   gemini / vertex-ai 認証 → 'gemini'
  //   openai-responses 認証、または openai 認証かつ OpenRouter ホスト → 'openai-reasoning'
  //   anthropic 認証 → モデル名に deepseek を含めば 'deepseek-anthropic'、
  //                    Claude 4.6 以上なら 'anthropic-adaptive'、それ以外は 'anthropic-manual'
  //   qwen 系モデル → DashScope ホストなら継承元の disableField に応じて 'dashscope-effort' / 'dashscope-thinking'、
  //                   それ以外（セルフホスト等）は 'qwen-chat-template'
  //   その他 → 継承元の disableField が 'thinking' なら 'deepseek-openai'、それ以外は 'openai-effort'
  const profile =
    input.profile ??
    (auth === 'gemini' || auth === 'vertex-ai'
      ? 'gemini'
      : auth === 'openai-responses'
        ? 'openai-reasoning'
        : auth === 'openai' && isOpenRouterHostname(route)
          ? 'openai-reasoning'
          : auth === 'anthropic'
            ? model.includes('deepseek')
              ? 'deepseek-anthropic'
              : claude &&
                  (claude.major > 4 ||
                    (claude.major === 4 && claude.minor >= 6))
                ? 'anthropic-adaptive'
                : 'anthropic-manual'
            : model.startsWith('qwen')
              ? dashscope
                ? inherited?.disableField === 'reasoning_effort'
                  ? 'dashscope-effort'
                  : 'dashscope-thinking'
                : 'qwen-chat-template'
              : inherited?.disableField === 'thinking'
                ? 'deepseek-openai'
                : 'openai-effort');
  // 【補足】profile が属するプロトコル系統。authType 側のプロトコル（vertex-ai は gemini、
  // qwen-oauth / qwen-subscription / openai-responses は openai、それ以外は authType 名そのもの）と
  // 一致しなければ、送れない形式の宣言なのでエラーにする。openai-responses は 'openai-reasoning' 以外不可。
  const protocol =
    profile === 'gemini'
      ? 'gemini'
      : profile.startsWith('anthropic-') || profile === 'deepseek-anthropic'
        ? 'anthropic'
        : 'openai';
  if (
    (auth === 'openai-responses' && profile !== 'openai-reasoning') ||
    (auth &&
      protocol !==
        (auth === 'vertex-ai'
          ? 'gemini'
          : auth === 'qwen-oauth' ||
              auth === 'qwen-subscription' ||
              auth === 'openai-responses'
            ? 'openai'
            : auth))
  )
    return invalidReasoning(route);
  // 【補足】enable_thinking だけで制御するプロファイルは effort 段階を持たない（オン/オフのみ）。
  const toggleOnly =
    profile === 'dashscope-thinking' || profile === 'qwen-chat-template';
  // 【補足】登録済みプリセットが無い Kimi K3 系に対し、ユーザーが段階まで完全に宣言しているか。
  // 完全な宣言なら、組み込み Kimi の canDisable: false（無効化不可）を引き継がない。
  const hasCompleteCustomKimiDeclaration =
    known === undefined &&
    builtinKimi !== undefined &&
    (toggleOnly ||
      (input.efforts !== undefined && input.defaultEffort !== undefined));
  const disableField =
    (!input.profile && inherited?.disableField) ||
    (toggleOnly
      ? 'enable_thinking'
      : profile === 'openai-effort' || profile === 'dashscope-effort'
        ? 'reasoning_effort'
        : 'thinking');
  const inheritedEfforts =
    inherited && !inherited.toggleOnly
      ? inherited.efforts
      : (gpt?.efforts ??
        (claude
          ? anthropicSupportedEffortTiers(route.model)
          : tieredGemini?.efforts));
  const efforts = input.efforts ?? inheritedEfforts;
  const inheritedDefault =
    inherited && !inherited.toggleOnly
      ? inherited.defaultEffort
      : (gpt?.defaultEffort ?? tieredGemini?.defaultEffort);
  const requestedDefault = input.defaultEffort ?? inheritedDefault;
  // 【補足】既定段階を対応段階へ丸め込むのは、ユーザーが defaultEffort を明示しなかった場合
  // （継承した既定値が上書きされた efforts に無い可能性がある）と、組み込み Kimi のみを継承元とする場合。
  // 明示した defaultEffort は丸めず、下の parseModelReasoningCapabilities() で整合性を検査する。
  const shouldClampDefault =
    input.defaultEffort === undefined ||
    (known === undefined &&
      builtinKimi !== undefined &&
      input.profile === undefined);
  const defaultEffort =
    requestedDefault && efforts && shouldClampDefault
      ? clampReasoningEffort(requestedDefault, efforts)
      : requestedDefault;
  // 【補足】最終的な整合性チェック: toggleOnly なのに段階を指定している／段階型なのに efforts か
  // defaultEffort が決まらない／Gemini で 'max' を含む、のいずれかならエラー。
  if (
    (toggleOnly &&
      (input.efforts !== undefined || input.defaultEffort !== undefined)) ||
    (!toggleOnly && (!efforts || !defaultEffort)) ||
    (profile === 'gemini' && efforts?.includes('max'))
  )
    return invalidReasoning(route);
  // 【補足】結果オブジェクトの組み立て。`...(cond ? {...} : {})` は条件付きでプロパティを追加する
  // スプレッド構文の定番パターン。思考が必須（route.thinkingMandatory、継承元の canDisable: false、
  // GPT 表の thinkingMandatory）なら canDisable: false を付ける。
  const result = {
    ...input,
    thinking: true,
    profile,
    toggleOnly,
    disableField,
    ...(toggleOnly ? {} : { efforts, defaultEffort }),
    ...(route.thinkingMandatory ||
    (inherited?.canDisable === false && !hasCompleteCustomKimiDeclaration) ||
    gpt?.thinkingMandatory
      ? { canDisable: false }
      : {}),
  };
  const parsed = parseModelReasoningCapabilities(result);
  if (!parsed) return invalidReasoning(route);
  return {
    ...parsed,
    profile,
    ...(gpt && input.defaultEffort === undefined
      ? { defaultEnabled: gpt.defaultEnabled }
      : {}),
  };
}

// 【補足】利用可能モデル一覧から、推論宣言の読み取り専用スナップショットを作る。
// structuredClone() で深いコピーを取り、Object.freeze() で凍結するので、後から元の設定が
// 変更されてもスナップショットは影響を受けない（Java の不変コレクションのコピーに相当）。
// efforts 配列は structuredClone 後に改めて凍結したコピーで置き換えている（freeze は浅いため）。
// 呼び出し元: packages/core/src/config/config.ts、packages/cli/src/acp-integration/acpAgent.ts、
// packages/cli/src/serve/workspace-providers-status.ts。
export function captureReasoningSnapshot(
  models: readonly AvailableModel[],
): ReasoningSnapshot {
  return Object.freeze(
    models.map((model) =>
      Object.freeze({
        id: model.id,
        authType: model.authType,
        baseUrl: model.baseUrl,
        registryBaseUrl: model.registryBaseUrl,
        reasoning:
          model.capabilities?.reasoning &&
          typeof model.capabilities.reasoning === 'object'
            ? Object.freeze({
                ...structuredClone(model.capabilities.reasoning),
                ...('efforts' in model.capabilities.reasoning &&
                Array.isArray(model.capabilities.reasoning.efforts)
                  ? {
                      efforts: Object.freeze([
                        ...model.capabilities.reasoning.efforts,
                      ]),
                    }
                  : {}),
              })
            : model.capabilities?.reasoning,
      }),
    ),
  );
}

/**
 * The raw `capabilities.reasoning` declaration governing a route, before any
 * built-in fallback: the route-aware snapshot row when present, else the
 * registry entry. Exposed so wire-shaping consumers can stand the built-in
 * normalizer down whenever an explicit declaration governs.
 *
 * 日本語
 * あるルートを支配する、組み込みのフォールバックを適用する前の生の `capabilities.reasoning` 宣言。
 * ルートを考慮したスナップショットの行があればそれを、無ければレジストリのエントリを返す。
 * ワイヤ形式を整える側（consumer）が、明示宣言があるときは組み込みの正規化処理を
 * 控えられるように公開している。
 *
 * 【補足】呼び出し元: openaiContentGenerator/pipeline.ts、openaiContentGenerator/provider/default.ts、
 * 同ファイルの resolveReasoningForModel() / hasOpenRouterReasoningEffortOverride()。
 * `model = generation.model` はデフォルト引数（省略時の値）で、Java のオーバーロードの代わりになる。
 */
export function resolveReasoningDeclaration(
  config: Pick<Config, 'getResolvedModelConfig'> | undefined,
  generation: ContentGeneratorConfig,
  model = generation.model,
): unknown {
  // 【補足】extra_body / samplingParams の `model` 上書きがあれば、実際に送信するモデル名に差し替える
  // （request-model.ts の getRequestModel()）。
  model = getRequestModel(generation, model);
  // 【補足】スナップショットがある場合の行選択（authType とモデル ID が一致する行の中から）:
  //   - reasoningRouteBaseUrl が null かつ主モデル → registryBaseUrl 未指定の行
  //   - reasoningRouteBaseUrl が文字列かつ主モデル → registryBaseUrl がそれに一致する行
  //   - それ以外 → registryBaseUrl が baseUrl に一致する行、無ければ registryBaseUrl 未指定で baseUrl 一致の行
  if (generation.reasoningSnapshot) {
    const rows = generation.reasoningSnapshot.filter(
      (row) => row.authType === generation.authType && row.id === model,
    );
    const row =
      generation.reasoningRouteBaseUrl === null && model === generation.model
        ? rows.find((row) => row.registryBaseUrl === undefined)
        : typeof generation.reasoningRouteBaseUrl === 'string' &&
            model === generation.model
          ? rows.find(
              (row) => row.registryBaseUrl === generation.reasoningRouteBaseUrl,
            )
          : (rows.find((row) => row.registryBaseUrl === generation.baseUrl) ??
            rows.find(
              (row) =>
                row.registryBaseUrl === undefined &&
                row.baseUrl === generation.baseUrl,
            ));
    return row?.reasoning;
  }
  // 【補足】スナップショットが無ければ Config のモデルレジストリから解決した設定を参照する。
  // `config?.getResolvedModelConfig?.(...)` はオプショナルチェーンで、config やメソッドが無ければ undefined。
  return generation.authType
    ? config?.getResolvedModelConfig?.(
        generation.authType,
        model,
        generation.baseUrl,
      )?.capabilities?.reasoning
    : undefined;
}

// 【補足】OpenRouter 宛てで、ユーザーが samplingParams / extra_body に平坦な `reasoning_effort` を直接書いており、
// かつ profile 付きの宣言が無いかを判定する。【推測】true のとき、呼び出し側はユーザーの直接指定を
// 尊重して effort の自動整形を控える（pipeline.ts の hasExplicitOpenRouterEffort() 経由）。
// 呼び出し元: openaiContentGenerator/pipeline.ts、packages/cli/src/acp-integration/model-configuration.ts。
export function hasOpenRouterReasoningEffortOverride(
  config: Pick<Config, 'getResolvedModelConfig'> | undefined,
  generation: ContentGeneratorConfig,
  model = generation.model,
): boolean {
  const flatEffort = {
    ...generation.samplingParams,
    ...generation.extra_body,
  }['reasoning_effort'];
  const declaration = resolveReasoningDeclaration(config, generation, model);
  const hasDeclaredProfile =
    typeof declaration === 'object' &&
    declaration !== null &&
    'profile' in declaration &&
    declaration.profile !== undefined;
  return (
    isOpenRouterHostname(generation) &&
    !hasDeclaredProfile &&
    !isReasoningEffortPlaceholder(flatEffort)
  );
}

// 【補足】生成設定（generation）と対象モデルから、宣言の取得 → 能力の解決までを一括で行う入口。
// strict = true なら不正宣言で例外（validateReasoningCapabilities）、false なら undefined（resolveReasoningCapabilities）。
// thinkingMandatory は主モデルのときだけ引き継ぐ（別モデルへの上書き時は適用しない）。
// 呼び出し元: packages/cli/src/acp-integration/model-configuration.ts、
// packages/cli/src/serve/workspace-providers-status.ts など。
export function resolveReasoningForModel(
  config: Pick<Config, 'getResolvedModelConfig'> | undefined,
  generation: ContentGeneratorConfig,
  model = generation.model,
  strict = false,
): ResolvedReasoning | undefined {
  model = getRequestModel(generation, model);
  const declaration = resolveReasoningDeclaration(config, generation, model);
  // 【補足】関数そのものを三項演算子で選んで即座に呼び出している（関数は第一級の値）。
  return (
    strict ? validateReasoningCapabilities : resolveReasoningCapabilities
  )(
    {
      ...generation,
      model,
      thinkingMandatory:
        model === generation.model ? generation.thinkingMandatory : undefined,
    },
    declaration,
  );
}

/**
 * The effective reasoning setting for display and request shaping. A
 * profile-less resolved capability means an explicit declaration governs the
 * route; on newly recognized model/host combinations the built-in DeepSeek
 * normalizer stands down so the declared/static tier is neither re-tiered for
 * the wire nor for the display. Established combinations keep their shipped
 * interaction.
 *
 * 日本語
 * 表示とリクエスト整形に使う、実効的な推論設定。profile を持たない解決済み能力は
 * 「明示宣言がそのルートを支配している」ことを意味する。新たに認識されたモデル／ホストの組み合わせでは
 * 組み込みの DeepSeek 正規化処理を控え、宣言された（あるいは静的な）段階が、ワイヤ用にも
 * 表示用にも段階を付け替えられないようにする。既存の（established）組み合わせは
 * 出荷済みの挙動を維持する。
 *
 * 【補足】判定の流れ:
 *   1. 解決済み能力が無ければ、設定の reasoning をそのまま返す
 *   2. ユーザーが無効（false）にしていて無効化可能なら false
 *   3. 未選択で「既定で無効」（defaultEnabled === false）かつ無効化可能なら false
 *   4. toggleOnly なら選択値（無ければ profile ありのとき空オブジェクト＝有効）を返す
 *   5. 段階型なら、選択値 → 既定段階の順に effort を決め、既知の DeepSeek なら DeepSeek 用に正規化し、
 *      最後に対応段階へ丸め込む（profile がある場合か既知 DeepSeek の場合のみ）
 * 呼び出し元: openaiContentGenerator/pipeline.ts、anthropicContentGenerator.ts、
 * packages/cli/src/acp-integration/model-configuration.ts など。
 */
export function getEffectiveReasoning(
  generation: Pick<ContentGeneratorConfig, 'reasoning'> &
    Partial<
      Pick<
        ContentGeneratorConfig,
        'model' | 'baseUrl' | 'authType' | 'samplingParams' | 'extra_body'
      >
    >,
  resolved?: ResolvedReasoning,
): ContentGeneratorConfig['reasoning'] {
  if (!resolved) return generation.reasoning;
  if (generation.reasoning === false && resolved.canDisable !== false)
    return false;
  // 【補足】`|| undefined` により false（無効化不可で上の分岐を抜けた場合）も undefined（未選択）扱いにする。
  const selected = generation.reasoning || undefined;
  if (
    !selected &&
    resolved.defaultEnabled === false &&
    resolved.canDisable !== false
  )
    return false;
  if (resolved.toggleOnly)
    return selected ?? (resolved.profile ? {} : undefined);
  const model = getRequestModel(generation);
  // 【補足】組み込みの DeepSeek 正規化を適用してよいか。profile が 'deepseek-openai' か、
  // profile 無しでも既存（established）の DeepSeek ホストとモデルの組み合わせである場合に限る。
  const knownDeepSeek =
    (resolved.profile === 'deepseek-openai' ||
      (resolved.profile === undefined &&
        isDeepSeekEstablishedHost(generation.baseUrl, model))) &&
    getBuiltinDeepSeekReasoning({ ...generation, model });
  let effort = selected?.effort ?? resolved.defaultEffort;
  if (effort && knownDeepSeek && !resolved.efforts.includes(effort))
    effort = normalizeDeepSeekReasoningEffort(
      effort,
      model,
      generation.baseUrl,
    ) as ReasoningEffort;
  return effort
    ? {
        ...selected,
        effort:
          (resolved.profile || knownDeepSeek) &&
          REASONING_EFFORT_TIERS.includes(effort)
            ? clampReasoningEffort(effort, resolved.efforts)
            : effort,
      }
    : selected;
}
