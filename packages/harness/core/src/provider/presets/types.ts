/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 接続ウィザード用プロバイダープリセット（presets.ts）と、
// settings エントリ生成（install.ts）で使う型の定義。

/** Protocols the custom provider runtime can speak. （カスタムプロバイダーの実行系が話せる通信プロトコル） */
// 【補足】openai=Chat Completions API、openai-responses=Responses API、anthropic=Messages API、gemini=Gemini API。
export type PresetProtocol =
  | 'openai'
  | 'openai-responses'
  | 'anthropic'
  | 'gemini';

// 【補足】ウィザード上での分類（QwenCloud / Alibaba / 他社 / 自由入力のカスタム）。
export type PresetGroup = 'qwencloud' | 'alibaba' | 'third-party' | 'custom';

// 【補足】プリセットの接続先候補（地域・プラットフォームごとの URL）。
export interface PresetEndpoint {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  /** Documentation shown in the API key step for this endpoint. （このエンドポイントの API キー入力ステップで表示するドキュメント URL） */
  readonly documentationUrl?: string;
}

export interface PresetThinking {
  /** Selectable effort levels; empty means toggle-only thinking. （選択可能な推論強度。空ならオン／オフ切り替えだけの思考） */
  readonly efforts?: readonly string[];
  readonly defaultEffort?: string;
  /** Whether the user may turn thinking off. （ユーザーが思考をオフにできるか） */
  readonly canDisable?: boolean;
}

// 【補足】プリセットに事前登録されたモデル。ここにある情報は settings のモデルエントリに書き写される（install.ts の buildModelEntry）。
export interface PresetModel {
  readonly id: string;
  readonly displayName?: string;
  readonly contextWindow?: number;
  readonly thinking?: PresetThinking;
  readonly vision?: boolean;
}

/** One provider entry offered by the connect-provider wizard. （プロバイダー接続ウィザードが提示するプロバイダー 1 件） */
export interface ProviderPreset {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly protocol: PresetProtocol;
  /** Wire auth style; defaults to bearer when omitted. （通信時の認証方式。省略時は bearer（Authorization: Bearer ヘッダー）） */
  readonly authType?: 'bearer' | 'api-key' | 'google-api-key';
  /** Environment variable the API key would live in as an alternative. （代替手段として API キーを置ける環境変数名） */
  readonly envKey: string;
  /** Empty for the custom provider, where the user types the URL. （カスタムプロバイダーでは空。ユーザーが URL を入力する） */
  readonly endpoints: readonly PresetEndpoint[];
  readonly models: readonly PresetModel[];
  // 【補足】true なら modelDiscovery.ts の /models 自動取得を試みる。validateApiKey はエラー文（問題なければ null）を返す。
  readonly supportsModelDiscovery: boolean;
  readonly apiKeyPlaceholder?: string;
  readonly validateApiKey?: (apiKey: string) => string | null;
  /** Provider display name; per-endpoint when it varies by region. （プロバイダーの表示名。地域で変わる場合は baseUrl から決める関数にする） */
  readonly modelNamePrefix: string | ((baseUrl: string) => string);
  readonly group: PresetGroup;
  readonly flowTitle: string;
  /** Label of the endpoint step: Platform for QwenCloud, Region otherwise. （エンドポイント選択ステップの見出し。QwenCloud では Platform、それ以外は Region） */
  readonly endpointStepTitle: string;
}

// 【補足】install.ts の buildProviderSettingsEntry() の入力と出力。value は settings.json に書かれる JSON オブジェクト。
export interface BuildProviderEntryInput {
  readonly preset: ProviderPreset;
  readonly baseUrl?: string;
  readonly apiKey: string;
  readonly modelIds: readonly string[];
}

export interface ProviderSettingsEntry {
  readonly providerId: string;
  readonly value: Record<string, unknown>;
}
