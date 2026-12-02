/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: settings.json の modelProviders（プロバイダー別のモデル定義）を、
// 設定スコープ（System / User / Workspace / SystemDefaults）横断で列挙し、Web Shell などの
// モデル管理画面向けに一覧化・特定・更新する。各モデルには安定した key（sha256）を割り当てる。
// 主な利用元: packages/cli/src/serve/routes/workspace-models.ts（一覧・削除対象の特定）、
// workspace-providers-status.ts（getModelConfigurationKey）、run-qwen-serve.ts（updateModelContextWindow）。
// ※ acp-integration/model-configuration.ts は同名だが別ファイル（推論エフォート設定用）。
import { createHash } from 'node:crypto';
import {
  isImageGenerationCapable,
  tryResolveModelProtocol,
} from '@qwen-code/qwen-code-core';
import type { ProviderModelConfig } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../config/settings.js';
import { SettingScope } from '../config/settings.js';
import { getWritableScopes } from '../config/modelProvidersScope.js';
import { publicProviderBaseUrl } from '../utils/acpModelUtils.js';

// 【補足】モデル定義を一意に識別するキー。スコープ・プロバイダー名・モデル ID・baseUrl・認証種別の
// JSON 配列を sha256 でハッシュ化したもの。API キー等の秘密情報は含めない。
function modelKey(
  scope: SettingScope,
  provider: string,
  model: ProviderModelConfig,
  authType: string,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        scope,
        provider,
        model.id,
        model.baseUrl ?? '',
        authType,
      ]),
    )
    .digest('hex');
}

// 【補足】全スコープのモデル定義を平坦なエントリ配列にする。
// - スコープの走査順は System → 書き込み可能スコープ → SystemDefaults で、同じプロバイダー名は
//   最初に見つかったスコープのものだけを採用する（上位スコープが下位を丸ごと上書きする優先順位）。
// - 不正な定義（id 欠落、baseUrl が文字列でない）と、プロトコルを解決できないもの・qwen-oauth は除外する。
// - index は元配列内の位置で、updateModelContextWindow() で書き戻すときに使う。
// flatMap は「map してから 1 段平坦化」で、空配列を返すと要素を除外できる。
function modelEntries(loaded: LoadedSettings) {
  const seenProviders = new Set<string>();
  return [
    SettingScope.System,
    ...getWritableScopes(loaded),
    SettingScope.SystemDefaults,
  ].flatMap((scope) => {
    const providers = loaded.forScope(scope).settings.modelProviders ?? {};
    return Object.entries(providers).flatMap(([provider, models]) => {
      if (seenProviders.has(provider)) return [];
      seenProviders.add(provider);
      if (!Array.isArray(models)) return [];
      return models.flatMap((model: ProviderModelConfig, index) => {
        if (
          !model ||
          typeof model !== 'object' ||
          typeof model.id !== 'string' ||
          !model.id ||
          (model.baseUrl !== undefined && typeof model.baseUrl !== 'string')
        )
          return [];
        const authType = tryResolveModelProtocol(
          provider,
          model,
          loaded.merged.providerProtocol,
        );
        if (!authType || authType === 'qwen-oauth') return [];
        return [
          {
            scope,
            provider,
            authType,
            model,
            index,
            key: modelKey(scope, provider, model, authType),
          },
        ];
      });
    });
  });
}

// 【補足】key に一致するエントリがちょうど 1 件で、かつ書き込み可能なスコープにある場合だけ返す。
// `matches[0]!` の `!` は非 null アサーション（長さ 1 を確認済みなので undefined ではないと明示）。
export function findModelConfiguration(loaded: LoadedSettings, key: string) {
  const matches = modelEntries(loaded).filter((entry) => entry.key === key);
  return matches.length === 1 &&
    getWritableScopes(loaded).includes(matches[0]!.scope)
    ? matches[0]
    : undefined;
}

// 【補足】削除対象を authType + modelId（+ 任意で baseUrl）で特定する。baseUrl 指定時は完全一致を優先し、
// 無ければ候補全体から選ぶ。該当なし→undefined、1 件かつ書き込み可能→エントリ、複数または書き込み不可→'ambiguous'。
export function findModelConfigurationForDeletion(
  loaded: LoadedSettings,
  target: { authType: string; modelId: string; baseUrl?: string },
) {
  const candidates = modelEntries(loaded).filter(
    (entry) =>
      entry.authType === target.authType && entry.model.id === target.modelId,
  );
  const exact = candidates.filter(
    (entry) => (entry.model.baseUrl ?? undefined) === target.baseUrl,
  );
  const matches =
    target.baseUrl !== undefined && exact.length ? exact : candidates;
  if (matches.length === 0) return undefined;
  return matches.length === 1 &&
    getWritableScopes(loaded).includes(matches[0]!.scope)
    ? matches[0]
    : 'ambiguous';
}

// 【補足】authType + modelId + baseUrl の組から key を逆引きする。一意かつ書き込み可能な場合のみ返す。
export function getModelConfigurationKey(
  loaded: LoadedSettings,
  authType: string,
  modelId: string,
  baseUrl: string | undefined,
) {
  const matches = modelEntries(loaded).filter(
    (entry) =>
      entry.authType === authType &&
      entry.model.id === modelId &&
      (entry.model.baseUrl ?? '') === (baseUrl ?? ''),
  );
  return matches.length === 1 &&
    getWritableScopes(loaded).includes(matches[0]!.scope)
    ? matches[0]!.key
    : undefined;
}

// 【補足】会話（チャット）用に使えるモデルか。画像/音声/高速/ビジョン/リアルタイム専用でないもの。
export function isConversationModelConfiguration(model: ProviderModelConfig) {
  return (
    !model.imageOnly &&
    !model.voiceOnly &&
    !model.fastOnly &&
    !model.visionOnly &&
    !model.realtimeOnly
  );
}

// 【補足】画像生成モデルとして選択可能か。画像生成対応で、他用途専用でなく、envKey（API キーを読む
// 環境変数名）があり、baseUrl が認証情報・クエリ・フラグメントを含まない https URL であること。
export function isImageModelConfiguration(model: ProviderModelConfig) {
  if (
    !isImageGenerationCapable(model) ||
    model.fastOnly ||
    model.voiceOnly ||
    model.realtimeOnly ||
    !model.baseUrl ||
    typeof model.envKey !== 'string' ||
    !model.envKey.trim()
  )
    return false;
  try {
    const url = new URL(model.baseUrl);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

// 【補足】書き込み可能スコープのモデル一覧を、UI 向けの公開情報に変換して返す。
// - routeKey（authType + id + baseUrl）が全スコープで一意なモデルだけ、コンテキストウィンドウ編集
//   （canEditContextWindow）や advisorModel / imageModel の選択値を付与する（重複時はどれを指すか曖昧なため）。
// - advisorModel/imageModel は `authType:modelId\0baseUrl` 形式（NUL 区切り）の選択用文字列。
// - baseUrl は publicProviderBaseUrl() で公開可能な形にしてから返す。
// - purpose は imageOnly/voiceOnly/realtimeOnly から image/voice/realtime/chat を決める。
// `(typeof entries)[number]` は「配列 entries の要素型」を取り出す型演算。
export function listModelConfigurations(loaded: LoadedSettings) {
  const entries = modelEntries(loaded);
  const routeKey = (entry: (typeof entries)[number]) =>
    JSON.stringify([entry.authType, entry.model.id, entry.model.baseUrl ?? '']);
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const route = routeKey(entry);
    counts.set(route, (counts.get(route) ?? 0) + 1);
  }
  const writableScopes = getWritableScopes(loaded);
  return entries
    .filter((entry) => writableScopes.includes(entry.scope))
    .map((entry) => {
      const { model, authType, key } = entry;
      const uniqueRoute = counts.get(routeKey(entry)) === 1;
      let imageModel: string | undefined;
      let advisorModel: string | undefined;
      if (uniqueRoute && isConversationModelConfiguration(model)) {
        if (!model.baseUrl) advisorModel = `${authType}:${model.id}\0`;
        else {
          try {
            const url = new URL(model.baseUrl);
            if (
              ['https:', 'http:'].includes(url.protocol) &&
              !url.username &&
              !url.password &&
              !url.search &&
              !url.hash
            )
              advisorModel = `${authType}:${model.id}\0${model.baseUrl}`;
          } catch {
            /* Invalid endpoints cannot be selected. （不正なエンドポイントは選択肢にできない） */
          }
        }
      }
      if (uniqueRoute && isImageModelConfiguration(model)) {
        imageModel = `${authType}:${model.id}\0${model.baseUrl}`;
      }
      return {
        key,
        authType,
        modelId: model.id,
        name: model.name,
        baseUrl: model.baseUrl
          ? publicProviderBaseUrl(model.baseUrl)
          : undefined,
        envKey: typeof model.envKey === 'string' ? model.envKey : undefined,
        contextWindowSize:
          typeof model.generationConfig?.contextWindowSize === 'number' &&
          Number.isInteger(model.generationConfig.contextWindowSize) &&
          model.generationConfig.contextWindowSize > 0
            ? model.generationConfig.contextWindowSize
            : undefined,
        canEditContextWindow: uniqueRoute,
        purpose:
          model.imageOnly === true
            ? ('image' as const)
            : model.voiceOnly === true
              ? ('voice' as const)
              : model.realtimeOnly === true
                ? ('realtime' as const)
                : ('chat' as const),
        ...(imageModel ? { imageModel } : {}),
        ...(advisorModel ? { advisorModel } : {}),
      };
    });
}

// 【補足】key のモデルの generationConfig.contextWindowSize を更新（null なら削除）して設定ファイルに書き戻す。
// key の再計算一致を確認したうえで、マージ前の originalSettings を基に該当要素だけ差し替える
// （他スコープからマージされた値を書き込まないため）。書き込み失敗は例外として投げる。
// 戻り値は更新したスコープ（'user' | 'workspace'）、対象なしは undefined。
// assertGenerationOpen は書き込み直前にワークスペース世代が閉じていないかを確認するコールバック。
export function updateModelContextWindow(
  loaded: LoadedSettings,
  key: string,
  contextWindowSize: number | null,
  assertGenerationOpen?: () => void,
): 'user' | 'workspace' | undefined {
  const match = findModelConfiguration(loaded, key);
  if (!match) return undefined;
  if (
    getModelConfigurationKey(
      loaded,
      match.authType,
      match.model.id,
      match.model.baseUrl,
    ) !== key
  )
    return undefined;
  const { scope, provider, index } = match;
  const providers =
    loaded.forScope(scope).originalSettings.modelProviders ?? {};
  const model = providers[provider]![index]!;
  const generationConfig = { ...model.generationConfig };
  if (contextWindowSize === null) delete generationConfig.contextWindowSize;
  else generationConfig.contextWindowSize = contextWindowSize;
  const updated: ProviderModelConfig = { ...model, generationConfig };
  if (Object.keys(generationConfig).length === 0)
    delete updated.generationConfig;
  loaded.setValue(
    scope,
    'modelProviders',
    {
      ...providers,
      [provider]: providers[provider]!.map((entry, i) =>
        i === index ? updated : entry,
      ),
    },
    assertGenerationOpen,
    { throwOnWriteFailure: true },
  );
  return scope === SettingScope.Workspace ? 'workspace' : 'user';
}
