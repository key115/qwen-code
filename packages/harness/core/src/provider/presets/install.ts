/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';

import { normalizeCustomProviderBaseUrl } from '../custom/baseUrl.js';
import type {
  BuildProviderEntryInput,
  PresetModel,
  ProviderPreset,
  ProviderSettingsEntry,
} from './types.js';

// 【補足】このファイルの役割: 接続ウィザードでユーザーが選んだプリセット・URL・API キー・モデルを検証し、
// settings.json の `providers.<id>` に書き込む 1 件分のエントリへ変換する。
// 呼び出し元: packages/harness/cli/src/ui/auth/AuthDialog.tsx（ウィザードの確定時）。
// 生成されたエントリは custom プロバイダー（../custom/、../impl/customModelProvider.ts）が読み込んで使う。

// 【補足】入力不備（URL・API キー・モデル未選択など）を表す例外。メッセージはそのまま UI に表示される想定【推測】。
export class ProviderPresetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderPresetError';
  }
}

/** Stable provider id: presets keep theirs, custom providers hash protocol+URL. （安定したプロバイダー ID。プリセットは自身の id を使い、カスタムプロバイダーはプロトコル + URL のハッシュから作る） */
// 【補足】例: custom の openai + https://example.com/v1 → `custom-` + SHA-256 の先頭 10 桁。
// 同じ接続先を再登録しても同じ ID になるので、settings 上で重複せず上書きされる。
export function providerIdForPreset(
  preset: ProviderPreset,
  baseUrl?: string,
): string {
  if (preset.group !== 'custom') return preset.id;
  const key = `${preset.protocol}\0${normalizeCustomProviderBaseUrl(baseUrl) ?? ''}`;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 10);
  return `custom-${digest}`;
}

/**
 * Translate a preset choice into one `settings.providers.<id>` entry.
 *
 * The wizard writes the API key into the entry instead of an environment
 * variable so a connection works immediately in the same session.
 *
 * 日本語
 * プリセットの選択内容を、`settings.providers.<id>` のエントリ 1 件に変換する。
 *
 * ウィザードは API キーを環境変数ではなくエントリに直接書き込む。そうすれば同じセッション内ですぐに接続が使える。
 *
 * 【補足】処理の流れ:
 * 1. baseUrl（未指定ならプリセットの先頭エンドポイント）を正規化・検証する。
 * 2. API キーの空チェックと、プリセット固有の形式チェック（validateApiKey）を行う。
 * 3. モデル ID をトリム・重複除去し、プリセットが知っているモデルなら表示名・コンテキスト長・思考設定などを付ける。
 * 4. authType を決め（gemini は既定で google-api-key）、表示名とともに返す。
 */
export function buildProviderSettingsEntry(
  input: BuildProviderEntryInput,
): ProviderSettingsEntry {
  const { preset } = input;
  const rawBaseUrl = input.baseUrl ?? preset.endpoints[0]?.url ?? '';
  if (!rawBaseUrl.trim()) {
    throw new ProviderPresetError('A base URL is required for this provider.');
  }
  const baseUrl = normalizeCustomProviderBaseUrl(rawBaseUrl);
  if (!baseUrl) {
    throw new ProviderPresetError(
      'baseUrl must be an http(s) URL without credentials, query, or fragment.',
    );
  }
  const apiKey = input.apiKey.trim();
  if (!apiKey) {
    throw new ProviderPresetError('An API key is required.');
  }
  const keyError = preset.validateApiKey?.(apiKey);
  if (keyError) {
    throw new ProviderPresetError(keyError);
  }
  const modelIds = [...new Set(input.modelIds.map((id) => id.trim()))].filter(
    Boolean,
  );
  if (modelIds.length === 0) {
    throw new ProviderPresetError('Choose at least one model.');
  }

  const presetModels = new Map(preset.models.map((model) => [model.id, model]));
  const models = modelIds.map((id) =>
    buildModelEntry(id, presetModels.get(id)),
  );
  return {
    providerId: providerIdForPreset(preset, baseUrl),
    value: {
      protocol: preset.protocol,
      ...(preset.authType !== undefined
        ? { authType: preset.authType }
        : preset.protocol === 'gemini'
          ? { authType: 'google-api-key' }
          : {}),
      baseUrl,
      apiKey,
      displayName:
        (typeof preset.modelNamePrefix === 'function'
          ? preset.modelNamePrefix(baseUrl)
          : preset.modelNamePrefix) || displayNameForUrl(baseUrl),
      models,
    },
  };
}

// 【補足】settings の models 配列 1 要素を作る。プリセットが推論強度（efforts）を持つモデルには
// thinking 能力を付け、vision 対応なら capabilities.vision を付ける。未知のモデルは ID だけになる。
function buildModelEntry(
  modelId: string,
  model: PresetModel | undefined,
): Record<string, unknown> {
  const thinking =
    model?.thinking?.efforts && model.thinking.efforts.length > 0
      ? {
          modes: ['enabled'],
          supportsEffort: true,
          supportedEffortLevels: [...model.thinking.efforts],
        }
      : undefined;
  return {
    model: modelId,
    ...(model?.displayName ? { displayName: model.displayName } : {}),
    ...(model?.contextWindow ? { contextWindow: model.contextWindow } : {}),
    ...(model?.vision || thinking
      ? {
          capabilities: {
            ...(model?.vision ? { vision: true } : {}),
            ...(thinking ? { thinking } : {}),
          },
        }
      : {}),
  };
}

// 【補足】表示名が無いときは URL のホスト名を使う（解析できなければ 'Custom Provider'）。
function displayNameForUrl(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return 'Custom Provider';
  }
}
