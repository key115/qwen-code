import type {
  ManagedArtifact,
  ManagedToolResult,
} from './managed-tool-result-types';

// 【補足】このファイルの役割: ツール結果・成果物関連テストで共有するフィクスチャ。
// managed-tool-results-client.test.ts、managed-artifact-download.test.ts、
// ManagedToolResultPanel.test.tsx などから使われる。
// artifact: stdout を 5 バイト保存した、取得可能（available）な成果物の例。
export const artifact: ManagedArtifact = {
  object: 'agent.artifact',
  id: 'artifact-1',
  session_id: 'session-1',
  result_id: 'result-1',
  revision: 'a'.repeat(64),
  stream_role: 'stdout',
  byte_length: 5,
  sha256: 'a'.repeat(64),
  media_type: 'text/plain',
  availability: 'available',
  created_at: 1,
};

// 【補足】result: 実行成功・出力を完全にキャプチャ・会話に確定（committed）済みの標準的なツール結果。
// 以下のバリエーションはこれをスプレッドで複製し、検証したい状態だけ上書きしている。
export const result: ManagedToolResult = {
  id: 'result-1',
  session_id: 'session-1',
  turn_id: 'turn-1',
  item_id: 'item-1',
  projection_revision: 1,
  execution_status: 'success',
  capture_status: 'complete',
  delivery_status: 'committed',
  capture_scope: 'process_pipes',
  upstream_truncated: false,
  artifacts: [artifact],
};

// 【補足】notStartedResult: ツールが実行されずに配信がブロックされたケース（キャプチャ情報なし）。
export const notStartedResult: ManagedToolResult = {
  ...result,
  execution_status: 'not_started',
  capture_status: null,
  capture_scope: null,
  upstream_truncated: null,
  delivery_status: 'blocked',
  artifacts: [],
};
// 【補足】blockedResult: 保存失敗（storage_failed）で出力が取得不可になったエラーケース。
export const blockedResult: ManagedToolResult = {
  ...result,
  execution_status: 'error',
  capture_status: 'unavailable',
  delivery_status: 'blocked',
  reason_code: 'storage_failed',
  upstream_truncated: null,
  artifacts: [],
};
// 【補足】previewOnlyResult: 承認済みの抜粋（preview、切り詰めあり）を持つケース。
// プレビュー表示の分岐をテストするために使う。
export const previewOnlyResult: ManagedToolResult = {
  ...result,
  preview: {
    text: 'approved excerpt',
    truncated: true,
    stream_id: 'stdout',
    source_start: 0,
    source_end: 5,
  },
};
