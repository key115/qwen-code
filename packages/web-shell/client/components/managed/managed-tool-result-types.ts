import type { components } from './generated/managed-agent-api';
import type { ManagedAgentRequestOptions } from './managed-agent-provider';

// 【補足】このファイルの役割: ツール実行結果（Tool Result）と成果物（Artifact: stdout/stderr 等の
// 保存済み出力）に関する型定義。実体は OpenAPI 生成型 generated/managed-agent-api.ts の別名。
// ManagedToolResultReader は java-managed-agent-provider.ts で組み立てられ（canDownload など）、
// ManagedToolResultPanel.tsx（結果表示）や ManagedTaskPanel.tsx から使われる。
type Schemas = components['schemas'];

export type ManagedToolResult = Schemas['PublicToolResult'];
export type ManagedArtifact = Schemas['PublicArtifact'];
export type ManagedToolResultResponse = Schemas['ToolResultResponse'];
export type ManagedArtifactResponse = Schemas['ArtifactResponse'];
export type ManagedArtifactPage = Schemas['WebShellArtifactPage'];

// 【補足】成果物をローカルへ保存する関数の型。openStream は呼ばれた時点で初めて
// ダウンロード用の ReadableStream を開く遅延（lazy）関数で、保存先の決定後に通信を始められる。
// signal（中断シグナル AbortSignal）でユーザー操作による中断を伝える。
export type ManagedArtifactSave = (
  artifact: ManagedArtifact,
  options: {
    signal?: AbortSignal;
    openStream: () => Promise<ReadableStream<Uint8Array>>;
  },
) => Promise<void>;

export interface ManagedWorkspaceArtifactReader {
  listArtifacts(
    workspaceId: string,
    options: ManagedAgentRequestOptions & { cursor?: string; limit?: number },
  ): Promise<ManagedArtifactPage>;
}

// 【補足】セッション単位でツール結果と成果物を読むためのインターフェース。
// - canDownload: ダウンロード機能が使える環境か（readonly は Java の final フィールドに近い）
// - getResult: 会話アイテム（itemId）に対応するツール結果の取得
// - listArtifacts / getArtifact: 成果物の一覧（カーソルページング）と単体取得
// - readRange: 成果物の一部バイト範囲（offset から length バイト）を読む。プレビュー表示用
// - downloadArtifact: 成果物全体のダウンロード
export interface ManagedToolResultReader {
  readonly canDownload: boolean;
  getResult(
    sessionId: string,
    itemId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedToolResultResponse>;
  listArtifacts(
    sessionId: string,
    options: ManagedAgentRequestOptions & { cursor?: string; limit?: number },
  ): Promise<ManagedArtifactPage>;
  getArtifact(
    sessionId: string,
    artifactId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedArtifactResponse>;
  readRange(
    artifact: ManagedArtifact,
    offset: number,
    length: number,
    options: ManagedAgentRequestOptions,
  ): Promise<Uint8Array>;
  downloadArtifact(
    artifact: ManagedArtifact,
    options: ManagedAgentRequestOptions,
  ): Promise<void>;
}
