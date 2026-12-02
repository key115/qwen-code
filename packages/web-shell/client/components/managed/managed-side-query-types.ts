import type {
  ManagedAgentCommandOptions,
  ManagedAgentRequestOptions,
} from './managed-agent-provider';
import type { components } from './generated/managed-agent-api';

// 【補足】このファイルの役割: サイドクエリ（`/btw` の割り込み質問、`/recap` の要約）関連の型定義。
// 実体の型は OpenAPI から自動生成された generated/managed-agent-api.ts の
// `components['schemas'][...]` を参照して別名（type alias）を付けているだけ。
// ManagedSideQueriesProvider は java-managed-agent-provider.ts が実装し、
// use-managed-side-queries.ts（React フック）や ManagedSessionsPage.tsx から使われる。
// 【補足】`components['schemas']['X']` はインデックスアクセス型（indexed access type）で、
// 生成済みの型オブジェクトから特定スキーマの型を取り出す TypeScript の構文。
export type ManagedSideQuery = components['schemas']['WebShellSideQuery'];
export type ManagedSideQueryKind = ManagedSideQuery['kind'];
// 【補足】Omit<T, K> は T から指定プロパティを除いた型を作るユーティリティ型。
// sessionId / idempotencyKey / requestId は呼び出し側ではなくプロバイダー層が付与するため除外している。
export type ManagedSideQueryCreate = Omit<
  components['schemas']['WebShellSideQueryCreateRequest'],
  'sessionId' | 'idempotencyKey' | 'requestId'
>;
export type ManagedSideQueryContext =
  components['schemas']['WebShellSideQueryContext'];
export type ManagedSideQueryPage =
  components['schemas']['WebShellSideQueryPage'];

// 【補足】サイドクエリ用 API のクライアント側インターフェース（Java の interface と同様の役割）。
// - context: 現在のセッションでサイドクエリが使えるか（生成可否・境界となるターン数など）を取得
// - create: サイドクエリを作成（冪等性のため ManagedAgentCommandOptions を受け取る）
// - list / get: 一覧・単体取得
// - stream: 実行中クエリの更新を AsyncIterable（for await で順に受け取れる非同期列）として購読。
//   afterRevision 以降のリビジョンだけを受け取る
// - cancel: 実行中クエリの取り消し
export interface ManagedSideQueriesProvider {
  context(
    sessionId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedSideQueryContext>;
  create(
    sessionId: string,
    request: ManagedSideQueryCreate,
    options: ManagedAgentCommandOptions,
  ): Promise<ManagedSideQuery>;
  list(
    sessionId: string,
    options: ManagedAgentRequestOptions & { cursor?: string; limit?: number },
  ): Promise<ManagedSideQueryPage>;
  get(
    sessionId: string,
    queryId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedSideQuery>;
  stream(
    sessionId: string,
    queryId: string,
    options: ManagedAgentRequestOptions & { afterRevision?: number },
  ): AsyncIterable<ManagedSideQuery>;
  cancel(
    sessionId: string,
    queryId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedSideQuery>;
}

// 【補足】クエリがまだ終わっていない（準備中または実行中）かを判定する。
// use-managed-side-queries.ts でストリーム購読を続けるかどうかの判断に使われる。
export function isManagedSideQueryActive(query: ManagedSideQuery): boolean {
  return query.status === 'preparing' || query.status === 'running';
}
