/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 外部コンテキスト（external context）連携で共有する型定義をまとめたファイル。
// - Provider（検索先サービス）と MemoryWriter（記憶の書き込み先）のインターフェース
// - 設定ファイル（version 1 / version 2）の「検証・解決済み」の形
// - プロバイダー種別ごとの設定（Mem0 Platform / Mem0 互換 / Generic HTTP）
// 生の JSON 設定は config.ts の zod スキーマで検証され、資格情報（credential）を環境変数から
// 読み込んだ後にここで定義した型へ変換される。providers.ts・mcp.ts・auto-recall.ts が利用する。
// Java でいえば「interface と DTO を集めたパッケージ」に相当する（実行時コードはほぼ無い）。

// 【補足】外部の検索サービス（Mem0 や社内 RAG など）を表す共通インターフェース。
// 実装は providers.ts の GenericHttpSearchV1Adapter / Mem0CompatibleAdapter / Mem0PlatformV3Adapter。
// signal（AbortSignal）は中断シグナルで、タイムアウトや MCP クライアントからのキャンセル時に
// fetch を途中で打ち切るために渡す（Java の Future.cancel に近い役割）。
export interface ExternalContextProvider {
  search(input: {
    query: string;
    limit: number;
    signal: AbortSignal;
  }): Promise<readonly ExternalContextItem[]>;
}

// 【補足】外部メモリへ「この内容を覚えておいて」と書き込む側のインターフェース。
// 書き込み API を持つ Mem0 系プリセットだけが実装を持つ（providers.ts の createMemoryWriter() 参照）。
// MCP ツール context_remember（mcp.ts）から呼ばれる。
export interface ExternalMemoryWriter {
  remember(input: {
    content: string;
    signal: AbortSignal;
  }): Promise<RememberResult>;
}

// 【補足】書き込み結果を表すユニオン型（union type）。status の値で形が変わる
// 「判別可能なユニオン（discriminated union）」で、Java の sealed interface + record に近い。
// - stored: 保存が確定した（ID が分かれば providerOperationId に入る）
// - accepted: 非同期処理として受理された（後で処理される。操作 ID は必須）
// - failed: プロバイダーが明確に拒否した（同じ内容での再試行は無意味）
// - unknown: 通信エラー等で成否不明（重複登録の恐れがあるので自動リトライしない）
export type RememberResult =
  | { status: 'stored'; providerOperationId?: string }
  | { status: 'accepted'; providerOperationId: string }
  | { status: 'failed' }
  | { status: 'unknown' };

// 【補足】検索結果 1 件分。id と content は必須で、他は任意（`?:` はオプショナルプロパティで、
// 値が無い場合はプロパティ自体が存在しない）。context.ts の renderExternalContext() で
// 文字数制限をかけた JSON に変換され、モデルに渡される。
export interface ExternalContextItem {
  id: string;
  content: string;
  title?: string;
  uri?: string;
  score?: number;
  updatedAt?: string;
}

// 【補足】version 1 設定: MCP ツール（context_search、任意で context_remember）として
// オンデマンド検索を提供する構成。write があれば書き込みツールも公開する（`enabled: true` 固定）。
// `version: 1` はリテラル型（literal type）で、値が 1 のときだけこの型になる。
export interface ExternalContextConfigV1 {
  version: 1;
  timeoutMs: number;
  provider: ProviderConfig;
  write?: {
    enabled: true;
  };
}

// 【補足】version 2 設定: UserPromptSubmit フック（auto-recall.ts）でユーザー入力ごとに
// 自動検索（auto-recall）する構成。MCP サーバーは version 2 を受け付けない（mcp.ts の runMcp()）。
export interface ExternalContextConfigV2 {
  version: 2;
  timeoutMs: number;
  autoRecall: AutoRecallConfig;
  provider: ProviderConfig;
}

export type ExternalContextConfig =
  | ExternalContextConfigV1
  | ExternalContextConfigV2;

// 【補足】自動検索の設定。repositoryRoot は realpath で解決済みの絶対パスで、
// フックの cwd がこの配下にあるときだけ検索する（別リポジトリで誤って社内情報を注入しないため）。
export interface AutoRecallConfig {
  repositoryRoot: string;
  timeoutMs: number;
}

// 【補足】プロバイダー設定のユニオン型。type フィールドで種別を判別する。
export type ProviderConfig =
  | Mem0ProviderConfig
  | Mem0CompatibleProviderConfig
  | GenericHttpProviderConfig;

// 【補足】旧形式の Mem0 Platform（クラウド版 api.mem0.ai）設定。
// apiKeyEnv は「API キーが入っている環境変数名」、apiKey はその値を読み込んだもの
// （設定ファイルに秘密情報を直接書かせない設計）。
export interface Mem0ProviderConfig {
  type: 'mem0-platform-v3';
  apiKeyEnv: string;
  apiKey: string;
  appId: string;
}

// 【補足】Mem0 互換 API のプリセット ID 一覧。`as const` を付けると配列が readonly のタプルになり、
// 各要素が string ではなく文字列リテラル型として扱われる。
// 下の Mem0PresetId は `(typeof 配列)[number]` で「配列の要素型」を取り出しており、
// 'mem0-v2' | 'mem0-v3' | ... のユニオン型になる（Java の enum を値の配列から作るイメージ）。
// 詳細な API の違いは mem0-presets.ts の MEM0_PRESETS に定義されている。
export const MEM0_PRESET_IDS = [
  'mem0-v2',
  'mem0-v3',
  'mem0-oss-2026-08',
  'mem0-platform-v3',
  'mem0-oss-rest-2026-08',
  'aliyun-polardb-mysql-2026-08',
] as const;

export type Mem0PresetId = (typeof MEM0_PRESET_IDS)[number];

// 【補足】Mem0 互換サービス（Mem0 Platform、セルフホスト Mem0 REST、Aliyun PolarDB Mem0 など）の設定。
// - endpoint.origin: スキーム+ホスト(+ポート)のみ。パスは basePath に分けて持つ
// - allowInsecureHttp: ループバック以外への平文 HTTP を明示的に許可するフラグ
// - credentialEnv / credential: 資格情報の環境変数名と、そこから読み込んだ値
// - scope: Mem0 の user_id / agent_id / app_id。どれが必須かはプリセットごとに異なる
//   （mem0-presets.ts の isValidMem0Scope()）。これは分類用であり認可境界ではない点に注意（README 参照）
export interface Mem0CompatibleProviderConfig {
  type: 'mem0';
  preset: Mem0PresetId;
  endpoint: {
    origin: string;
    basePath: string;
    allowInsecureHttp?: boolean;
  };
  credentialEnv: string;
  credential: string;
  scope: {
    userId?: string;
    agentId?: string;
    appId?: string;
  };
}

// 【補足】Generic HTTP Search V1 契約の設定。既存の社内検索/RAG サービスが
// `POST {baseUrl}/v1/context/search` を実装していれば接続できる（providers.ts の GenericHttpSearchV1Adapter）。
export interface GenericHttpProviderConfig {
  type: 'generic-http-search-v1';
  baseUrl: string;
  tokenEnv: string;
  token: string;
}
