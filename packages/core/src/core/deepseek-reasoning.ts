/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DeepSeek（特に V4 系）モデルの推論（thinking / reasoning effort）に関する
// 組み込みルールをまとめたもの。DeepSeek 公式 API（api.deepseek.com）と、Alibaba Cloud の MaaS/DashScope
// などのゲートウェイでは「受け付ける強度（effort）の段階」や「thinking を無効化するフィールド名」が異なるため、
// 接続先を判定して値を正規化・変換する。
// 主な呼び出し元:
//   - reasoning-overrides.ts の validateReasoningCapabilities()（既定能力の決定）
//   - openaiContentGenerator/provider/default.ts と provider/deepseek.ts（送信直前のリクエスト本文の書き換え）
//   - packages/cli/src/acp-integration/model-configuration.ts / acpAgent.ts（UI 向けの現在状態の算出）
// 【補足】effort の段階: low < medium < high < xhigh < max。DeepSeek が受け付けない段階は近い段階へ写像する。

import type { ContentGeneratorConfig } from './contentGenerator.js';
import {
  clampReasoningEffort,
  type ReasoningEffort,
} from './reasoning-effort.js';
import type { ResolvedReasoning } from './reasoning-overrides.js';
import { getRequestModel } from './request-model.js';
import { AuthType } from '../utils/auth-type.js';

// 【補足】既知の Flash 系モデル ID と、旧来（レガシー）扱いのモデル ID。小文字で比較する。
const FLASH_MODELS = new Set([
  'deepseek-flash',
  'deepseek-v4-flash',
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-1017',
]);
const LEGACY_MODELS = new Set([
  'deepseek-v4-pro',
  'deepseek-v4-pro-0813',
  'deepseek-v4-flash-0731',
]);

// The one case-insensitive choke point for the DeepSeek-V4 family: every id
// under the prefix (dated snapshots and gateway aliases included) speaks the
// same effort contract.
// DeepSeek-V4 ファミリー判定の、大文字小文字を区別しない唯一の関所。このプレフィックス配下の ID
// （日付付きスナップショットやゲートウェイの別名を含む）はすべて同じ effort の取り決めに従う。
function isDeepSeekV4Model(model: string | undefined): boolean {
  return /^deepseek-v4/i.test(model ?? '');
}

// Newer Flash aliases — the stable ids and any suffixed gateway alias under
// the v4.1-flash prefix — share the official xhigh→high mapping. The legacy
// deepseek-v4-flash id and the pro family keep the MaaS xhigh→max rule.
// 新しい Flash の別名 — 安定版 ID と、v4.1-flash プレフィックス配下の接尾辞付きゲートウェイ別名 — は、
// 公式の xhigh→high の対応付けを共有する。旧来の deepseek-v4-flash ID と pro ファミリーは
// MaaS の xhigh→max ルールのまま。
function isNewerFlashAlias(model: string | undefined): boolean {
  const normalized = model?.toLowerCase() ?? '';
  return (
    (FLASH_MODELS.has(normalized) && normalized !== 'deepseek-v4-flash') ||
    normalized.startsWith('deepseek-v4.1-flash')
  );
}

// 【補足】baseUrl からホスト名（小文字）を取り出す。未指定や不正な URL なら undefined。
function hostnameOf(baseUrl: string | undefined): string | undefined {
  try {
    return new URL(baseUrl ?? '').hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

// 【補足】DeepSeek 公式エンドポイント（api.deepseek.com またはそのサブドメイン）かを判定する。
// `endsWith('.api.deepseek.com')` とドット付きで比較し、`evilapi.deepseek.com` のような偽装を弾く。
export function isDeepSeekOfficialBaseUrl(
  baseUrl: string | undefined,
): boolean {
  const hostname = hostnameOf(baseUrl);
  return (
    hostname !== undefined &&
    (hostname === 'api.deepseek.com' || hostname.endsWith('.api.deepseek.com'))
  );
}

// 【補足】Alibaba Cloud の MaaS / DashScope（中国・国際・米国・香港）ホストかを判定する。
function isDeepSeekMaasHostname(hostname: string): boolean {
  return (
    hostname.endsWith('.maas.aliyuncs.com') ||
    /^(?:dashscope(?:-intl|-us)?|cn-hongkong\.dashscope)\.aliyuncs\.com$/.test(
      hostname,
    )
  );
}

/**
 * The exact model/host combinations the built-in DeepSeek recognizer
 * accepted before third-party prefix recognition: known ids on the official
 * endpoint (plus the retired vision alias), known ids on the MaaS/DashScope
 * whitelist, and the exact V4.1 Flash ids on the internal proxies. There the
 * normalizer keeps its established interaction with explicit declarations;
 * every newly recognized combination stands it down, so a declaration on a
 * new alias keeps its own wire semantics even on a MaaS host.
 *
 * 日本語
 * サードパーティのプレフィックス認識が導入される前から、組み込みの DeepSeek 認識器が受け入れていた
 * モデル/ホストの組み合わせそのもの: 公式エンドポイント上の既知 ID（＋廃止済みの vision 別名）、
 * MaaS/DashScope ホワイトリスト上の既知 ID、内部プロキシ上の V4.1 Flash の正確な ID。
 * これらの組み合わせでは、正規化処理は明示的な宣言との従来どおりの相互作用を保つ。
 * 新たに認識されるようになった組み合わせでは正規化処理は手を引くので、新しい別名に対する宣言は
 * MaaS ホスト上であっても自身の送信時の意味（wire semantics）を保つ。
 *
 * 【補足】つまり「後方互換のために従来挙動を維持すべき組み合わせか」を返す判定関数。
 * provider/default.ts と reasoning-overrides.ts、本ファイルの getDeepSeekReasoningState() で使われる。
 */
export function isDeepSeekEstablishedHost(
  baseUrl: string | undefined,
  model: string | undefined,
): boolean {
  const hostname = hostnameOf(baseUrl);
  if (hostname === undefined) return false;
  const normalized = (model ?? '').toLowerCase();
  const known = FLASH_MODELS.has(normalized) || LEGACY_MODELS.has(normalized);
  if (isDeepSeekOfficialBaseUrl(baseUrl))
    return known || normalized === 'deepseek-v4-flash-vision-exp';
  if (isDeepSeekMaasHostname(hostname)) return known;
  return (
    /^deepseek-v4\.1-flash(?:-1017)?$/.test(normalized) &&
    (hostname.endsWith('.alibaba-inc.com') ||
      hostname.endsWith('.aliyun-inc.com') ||
      hostname.endsWith('.alicloudapi.com'))
  );
}

// 【補足】接続先の種類を判定する。'official'（DeepSeek 公式）/ 'maas'（MaaS 方式の取り決めに従う
// ゲートウェイ）/ undefined（DeepSeek として扱わない）。戻り値型の `'official' | 'maas' | undefined` は
// 文字列リテラルのユニオン型で、enum の代わりに使われる。
function getDeepSeekEndpoint(
  baseUrl: string | undefined,
  model: string | undefined,
): 'official' | 'maas' | undefined {
  const hostname = hostnameOf(baseUrl);
  if (hostname === undefined) return undefined;
  if (isDeepSeekOfficialBaseUrl(baseUrl)) return 'official';
  if (isDeepSeekMaasHostname(hostname)) return 'maas';
  // DeepSeek-V4 models are hosted by many third-party OpenAI-compatible
  // gateways (PAI-EAS, internal proxies, ...); the model id alone identifies
  // the MaaS-style wire contract there, so no hostname whitelist applies.
  // DeepSeek-V4 モデルは多くのサードパーティ製 OpenAI 互換ゲートウェイ（PAI-EAS、内部プロキシなど）で
  // ホストされている。そこではモデル ID だけで MaaS 方式の送信取り決めと判別できるので、
  // ホスト名のホワイトリストは適用しない。
  if (isDeepSeekV4Model(model)) return 'maas';
  return undefined;
}

// 【補足】DeepSeek の組み込み推論能力を返す（該当しなければ undefined）。条件は OpenAI 互換認証であり、
// 接続先が判定でき、モデルが V4 系または既知 Flash であること。
//   - 強度: MaaS 上の deepseek-v4-pro / deepseek-v4-flash は high/max のみ、それ以外は low/high/max。既定は high。
//   - 無効化フィールド: 公式は `thinking`（{type:'disabled'} 形式）、MaaS 系は `enable_thinking`（真偽値）。
export function getBuiltinDeepSeekReasoning(
  config: Partial<ContentGeneratorConfig>,
): ResolvedReasoning | undefined {
  const model = config.model?.toLowerCase() ?? '';
  const endpoint = getDeepSeekEndpoint(config.baseUrl, model);
  if (
    config.authType !== AuthType.USE_OPENAI ||
    !endpoint ||
    (!isDeepSeekV4Model(model) && !FLASH_MODELS.has(model))
  )
    return undefined;
  return {
    profile: 'deepseek-openai',
    thinking: true,
    efforts:
      endpoint === 'maas' &&
      (model === 'deepseek-v4-pro' || model === 'deepseek-v4-flash')
        ? ['high', 'max']
        : ['low', 'high', 'max'],
    defaultEffort: 'high',
    disableField: endpoint === 'official' ? 'thinking' : 'enable_thinking',
    ...(config.thinkingMandatory ? { canDisable: false } : {}),
  };
}

// 【補足】汎用の effort 値を DeepSeek が受け付ける値へ写像する。
//   low   → low に対応していれば low、そうでなければ high
//   medium→ high
//   xhigh → 公式エンドポイントまたは新しい Flash 別名なら high、それ以外（MaaS の旧モデル）は max
//   その他（high / max など）はそのまま
export function normalizeDeepSeekReasoningEffort(
  effort: string,
  model: string | undefined,
  baseUrl: string | undefined,
): string {
  const builtin = getBuiltinDeepSeekReasoning({
    authType: AuthType.USE_OPENAI,
    model,
    baseUrl,
  });
  if (effort === 'low')
    return builtin && !builtin.toggleOnly && builtin.efforts.includes('low')
      ? 'low'
      : 'high';
  if (effort === 'medium') return 'high';
  // MaaS does not specify xhigh; keep max for legacy models and follow the
  // current official mapping for the newer Flash aliases.
  // MaaS は xhigh を規定していない。旧来モデルでは max を維持し、新しい Flash 別名では現行の公式の対応付けに従う。
  if (effort === 'xhigh')
    return (builtin && getDeepSeekEndpoint(baseUrl, model) === 'official') ||
      isNewerFlashAlias(model)
      ? 'high'
      : 'max';
  return effort;
}

// 【補足】送信直前の OpenAI 互換リクエスト本文を DeepSeek 向けに書き換える（入力は変更せずコピーを返す）。
// 手順:
//   1. DeepSeek 公式でも組み込み対象でもなければ何もせず返す。
//   2. OpenAI Responses 風の入れ子 `reasoning.effort`、無ければ設定値 configuredEffort を effort とする。
//   3. トップレベル `reasoning_effort` が未設定なら、入れ子由来の値は正規化して、設定値由来はそのまま入れる。
//   4. `reasoning` から effort を取り除き、他のキーが残らなければ `reasoning` 自体を削除する。
// 呼び出し元: openaiContentGenerator/provider/default.ts, provider/deepseek.ts。
// `<T extends object>` により、呼び出し側のリクエスト型を保ったまま返せる。
export function applyDeepSeekReasoningEffort<T extends object>(
  request: T,
  baseUrl: string | undefined,
  configuredEffort?: ReasoningEffort,
): T {
  const body = request as Record<string, unknown>;
  const model = typeof body['model'] === 'string' ? body['model'] : undefined;
  if (
    getDeepSeekEndpoint(baseUrl, model) !== 'official' &&
    !getBuiltinDeepSeekReasoning({
      authType: AuthType.USE_OPENAI,
      model,
      baseUrl,
    })
  )
    return request;
  const reasoning = body['reasoning'] as Record<string, unknown> | undefined;
  const nestedEffort = reasoning?.['effort'];
  const effort = nestedEffort ?? configuredEffort;
  if (typeof effort !== 'string' || !effort) return request;
  const next = { ...body };
  if (typeof next['reasoning_effort'] !== 'string' || !next['reasoning_effort'])
    next['reasoning_effort'] =
      nestedEffort === undefined
        ? effort
        : normalizeDeepSeekReasoningEffort(effort, model, baseUrl);
  // 【補足】分割代入 + レスト構文で「effort 以外のプロパティ」だけを rest に集める。
  // `_effort` の先頭アンダースコアは未使用変数であることを示す慣習（lint の未使用警告回避）。
  const { effort: _effort, ...rest } = reasoning ?? {};
  if (Object.keys(rest).length > 0) next['reasoning'] = rest;
  else delete next['reasoning'];
  return next as T;
}

// 【補足】現在の設定で「thinking が有効か」と「実際に送られる effort」を算出する（UI 表示・モデル設定画面用）。
// 実際に applyDeepSeekReasoningEffort() で仮の本文を組み立て、そこから送信される値を読み取ることで、
// 表示と実送信の食い違いを防いでいる。DeepSeek の組み込み規則が適用されない場合は undefined。
// 呼び出し元: packages/cli/src/acp-integration/model-configuration.ts, acpAgent.ts。
export function getDeepSeekReasoningState(
  config: Partial<ContentGeneratorConfig>,
  resolved: ResolvedReasoning | undefined,
): { enabled: boolean; effort?: ReasoningEffort } | undefined {
  const model = getRequestModel(config);
  if (
    !getBuiltinDeepSeekReasoning({ ...config, model }) ||
    !resolved ||
    (resolved.profile !== undefined &&
      resolved.profile !== 'deepseek-openai') ||
    resolved.toggleOnly ||
    // A profile-less resolved capability is an explicit declaration; on
    // newly recognized model/host combinations it governs the wire, so the
    // built-in normalizer stands down.
    // profile を持たない解決済み能力は明示的な宣言である。新たに認識されたモデル/ホストの組み合わせでは
    // それが送信内容を決めるので、組み込みの正規化処理は手を引く。
    (resolved.profile === undefined &&
      !isDeepSeekEstablishedHost(config.baseUrl, model))
  )
    return undefined;
  const defaultEffort = resolved.defaultEffort;
  const configured = (config.reasoning || undefined)?.effort;
  const effort = configured ?? defaultEffort;
  const normalized =
    effort === undefined || resolved.efforts.includes(effort)
      ? effort
      : normalizeDeepSeekReasoningEffort(effort, model, config.baseUrl);
  const body: Record<string, unknown> = applyDeepSeekReasoningEffort(
    { model: config.model, ...config.samplingParams, ...config.extra_body },
    config.baseUrl,
    normalized === undefined
      ? undefined
      : clampReasoningEffort(normalized as ReasoningEffort, resolved.efforts),
  );
  // 【補足】無効化判定: 無効化可能で、かつ（設定で reasoning=false / 本文の thinking.type が 'disabled' /
  // enable_thinking が false / reasoning_effort が 'none'）のいずれかなら thinking は無効とみなす。
  const disabled =
    resolved.canDisable !== false &&
    (config.reasoning === false ||
      (resolved.disableField === 'thinking'
        ? (body['thinking'] as { type?: string } | undefined)?.type ===
          'disabled'
        : body['enable_thinking'] === false) ||
      body['reasoning_effort'] === 'none');
  const wireEffort =
    config.reasoning !== false && typeof body['reasoning_effort'] === 'string'
      ? body['reasoning_effort']
      : defaultEffort;
  const effective =
    wireEffort === undefined ||
    resolved.efforts.includes(wireEffort as ReasoningEffort)
      ? wireEffort
      : normalizeDeepSeekReasoningEffort(wireEffort, model, config.baseUrl);
  return {
    enabled: !disabled,
    effort: resolved.efforts.includes(effective as ReasoningEffort)
      ? (effective as ReasoningEffort)
      : defaultEffort,
  };
}
