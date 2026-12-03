/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Mem0 外部コンテキスト拡張（@qwen-code/external-context-mem0）全体で使う型定義。
// このパッケージは「インスタンス設定（instance）」と「ダイアレクト（dialect）」の 2 つの JSON ファイルで
// 任意の Mem0 互換 HTTP サービスに接続する。
// - instance: 接続先（origin / basePath）、資格情報の環境変数名、固定 scope、タイムアウトなど「どこに繋ぐか」
// - dialect: 認証ヘッダー、API パス、query/scope の置き場所、応答のフィールド名など「API の方言」
// 用途ごとに schemaVersion が分かれている:
//   v2 = オンデマンド検索（main.ts / mcp.ts）、v3 = 自動検索フック（auto-recall.ts）、
//   v4 = 書き込み（write-main.ts）、v5 = 削除（delete-main.ts）
// JSON の形そのものの検証は schemas/*.schema.json（ajv で検証、schemas.ts）、意味的な検証は *-config.ts が行う。

// 【補足】認証ヘッダーの種類: `Authorization: Token xxx` / `Authorization: Bearer xxx` / `X-API-Key: xxx`。
export type AuthenticationKind =
  | 'authorization-token'
  | 'authorization-bearer'
  | 'x-api-key';

// 【補足】検索時に scope（user_id など）を置く場所:
//   json = JSON 本文の直下、json.filters = 本文の filters 内、query = URL のクエリ文字列、omit = 送らない
export type ScopeLocation = 'json' | 'json.filters' | 'query' | 'omit';

// 【補足】全 schemaVersion に共通するインスタンス設定。
// - dialectPath: ダイアレクトファイルの絶対パス
// - endpoint: 接続先。allowInsecureHttp は平文 HTTP を許すか（既定 false、schemas.ts の parseInstance() で補完）
// - credentialEnv: 資格情報が入っている環境変数名（値そのものは設定ファイルに書かせない）
// - scope: 固定のルーティング値。認可境界ではない（README 参照）
// - timeoutMs: HTTP リクエストの制限時間
export interface InstanceConfigBase {
  dialectPath: string;
  endpoint: {
    origin: string;
    basePath: string;
    allowInsecureHttp: boolean;
  };
  credentialEnv: string;
  scope: {
    userId?: string;
    agentId?: string;
    appId?: string;
  };
  timeoutMs: number;
}

// 【補足】v2: オンデマンド検索（MCP ツール context_search）用。
export interface InstanceConfigV2 extends InstanceConfigBase {
  schemaVersion: 2;
}

// 【補足】v3: 自動検索（UserPromptSubmit フック）用。repositoryRoot 配下で作業しているときだけ検索する。
export interface InstanceConfigV3 extends InstanceConfigBase {
  schemaVersion: 3;
  autoRecall: {
    repositoryRoot: string;
  };
}

// 【補足】v4: 書き込み（MCP ツール context_remember）用。プロセスの cwd が repositoryRoot 配下であることを起動時に確認する。
export interface WriteInstanceConfigV4 extends InstanceConfigBase {
  schemaVersion: 4;
  repositoryRoot: string;
}

// 【補足】書き込み用ダイアレクト。
// - create.path: 記憶作成 API のパス（POST 固定）。scope は JSON 本文直下に置くか送らないかのみ
// - response.completion: 'records' = 作成したレコードが返る形式、'records-or-event' = レコードの代わりに
//   { status, event_id } の非同期受付が返ることもある形式
// - response.collection: レコードの入れ物（results 配列 / ルートが配列 / ルートが 1 オブジェクト）
export interface WriteDialectV1 {
  writeDialectVersion: 1;
  id: string;
  auth: AuthenticationKind;
  create: {
    path: string;
    userIdLocation: 'json' | 'omit';
    agentIdLocation: 'json' | 'omit';
    appIdLocation: 'json' | 'omit';
  };
  response: {
    completion: 'records' | 'records-or-event';
    collection: 'results' | 'root-array' | 'root-object';
    idField: 'id' | 'memory_id';
  };
}

// 【補足】検証済みの書き込み用実行時設定（インスタンス + ダイアレクト + 環境変数から読んだ資格情報）。
export interface WriteRuntimeConfiguration {
  instance: WriteInstanceConfigV4;
  dialect: WriteDialectV1;
  credential: string;
}

// 【補足】v5: 削除（MCP ツール context_get / context_forget）用。
export interface DeleteInstanceConfigV5 extends InstanceConfigBase {
  schemaVersion: 5;
  repositoryRoot: string;
}

// 【補足】削除用ダイアレクト。GET と DELETE は同じ URL（pathPrefix + エンコード済み ID + pathSuffix）を使う。
// - idField / contentField: GET 応答から ID と本文を読むフィールド名
// - notFound: 「存在しない」の表し方。'http-404' = 404 を返す、'null-200' = 200 で JSON の null を返す
export interface DeleteDialectV1 {
  deleteDialectVersion: 1;
  id: string;
  auth: AuthenticationKind;
  record: {
    pathPrefix: string;
    pathSuffix: '' | '/';
    idField: 'id' | 'memory_id';
    contentField: 'memory' | 'content' | 'text';
    notFound: 'http-404' | 'null-200';
  };
}

// 【補足】検証済みの削除用実行時設定。
export interface DeleteRuntimeConfiguration {
  instance: DeleteInstanceConfigV5;
  dialect: DeleteDialectV1;
  credential: string;
}

// 【補足】1 件取得（context_get）の結果。found のときだけ本文を返す。
// unavailable は「存在しない、または scope が一致せず見せられない」、failed は通信エラーなどで判定不能。
export type GetMemoryResult =
  | { status: 'found'; memoryId: string; content: string }
  | { status: 'unavailable' | 'failed'; memoryId?: string };

// 【補足】削除しなかった理由（DELETE リクエストを 1 回も送っていないことが保証される場合のみ使う）:
//   invalid_input = 入力不正、target_unavailable = 対象が存在しない/見えない、
//   target_changed = 承認待ちの間に内容や scope が変わった、verification_failed = 事前確認の読み取りに失敗、
//   cancelled = DELETE 送信前にキャンセルされた
export type ForgetReason =
  | 'invalid_input'
  | 'target_unavailable'
  | 'target_changed'
  | 'verification_failed'
  | 'cancelled';

// 【補足】削除（context_forget）の結果。
//   deleted = DELETE 成功後の GET で不在を確認できた、
//   unknown = DELETE を送ったが結果が不確実（自動リトライ禁止）、not_deleted = DELETE を送っていない
export type ForgetResult =
  | { status: 'deleted' | 'unknown'; memoryId: string }
  | { status: 'not_deleted'; memoryId?: string; reason: ForgetReason };

// 【補足】削除系の処理を抽象化したインターフェース（実装は delete-request-engine.ts の createDeleteRequestEngine()）。
// delete-mcp.ts はこのインターフェース越しに呼ぶので、テストではモックを差し込める。
export interface DeleteProvider {
  get(input: {
    memoryId: string;
    signal: AbortSignal;
  }): Promise<GetMemoryResult>;
  forget(input: {
    memoryId: string;
    expectedContent: string;
    signal: AbortSignal;
  }): Promise<ForgetResult>;
}

// 【補足】書き込み（context_remember）の結果。
//   stored = 新規レコードの ID を 1 件確認できた、accepted = 操作 ID だけ返った（記憶 ID ではない）、
//   failed = HTTP リクエストを送っていない、unknown = 送信後に結果が不確実（保存された可能性あり）
export type RememberResult =
  | { status: 'stored'; memoryId: string }
  | { status: 'accepted'; providerOperationId: string }
  | { status: 'failed' | 'unknown' };

// 【補足】書き込み処理の関数型（実装は write-request-engine.ts の createWriteRequestEngine()）。
// クラスではなく関数 1 つで表現している（Java の関数型インターフェースに近い）。
export type RememberProvider = (input: {
  content: string;
  signal: AbortSignal;
}) => Promise<RememberResult>;

// 【補足】検索用ダイアレクト。
// - search.method: GET（クエリ文字列で送る）か POST（JSON 本文で送る）。GET では json 系の置き場所は使えない
// - search.queryLocation: 検索語を JSON 本文に置くかクエリ文字列に置くか
// - search.limitField: 件数指定のフィールド名（top_k / limit）、または送らない（omit）
// - search.threshold / rerank: 任意の固定パラメータ
// - response: 結果配列の場所（results / ルート配列）と、各フィールド名（omit なら読まない）
export interface DialectV1 {
  dialectVersion: 1;
  id: string;
  auth: AuthenticationKind;
  search: {
    method: 'GET' | 'POST';
    path: string;
    queryLocation: 'json' | 'query';
    userIdLocation: ScopeLocation;
    agentIdLocation: ScopeLocation;
    appIdLocation: ScopeLocation;
    limitField: 'top_k' | 'limit' | 'omit';
    threshold?: number;
    rerank?: boolean;
  };
  response: {
    collection: 'results' | 'root-array';
    idField: 'id' | 'memory_id';
    contentField: 'memory' | 'content' | 'text';
    titleField: 'title' | 'omit';
    uriField: 'uri' | 'omit';
    scoreField: 'score' | 'omit';
    updatedAtField: 'updated_at' | 'updatedAt' | 'omit';
  };
}

// 【補足】検証済みの実行時設定。RuntimeConfiguration はオンデマンド検索（v2）、
// AutoRecallRuntimeConfiguration は自動検索（v3）用。SearchRuntimeConfiguration はその両方を受け付けるユニオン型で、
// 検索処理（request-engine.ts）はどちらの設定でも動く。
export interface RuntimeConfiguration {
  instance: InstanceConfigV2;
  dialect: DialectV1;
  credential: string;
}

export interface AutoRecallRuntimeConfiguration {
  instance: InstanceConfigV3;
  dialect: DialectV1;
  credential: string;
}

export type SearchRuntimeConfiguration =
  | RuntimeConfiguration
  | AutoRecallRuntimeConfiguration;

// 【補足】検索結果 1 件（profile.ts の renderResult() でモデル向けに整形される）。
export interface ExternalContextItem {
  id: string;
  content: string;
  title?: string;
  uri?: string;
  score?: number;
  updatedAt?: string;
}

export interface SearchInput {
  query: string;
  signal: AbortSignal;
}

// 【補足】検索処理の関数型（実装は request-engine.ts の createRequestEngine()）。
export type SearchProvider = (
  input: SearchInput,
) => Promise<readonly ExternalContextItem[]>;
