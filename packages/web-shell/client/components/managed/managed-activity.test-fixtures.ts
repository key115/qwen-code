// 【補足】このファイルの役割: 診断パネルの「アクティビティ（ツール/ファイル/スキル呼び出し）統計」用の
// テストフィクスチャ（固定のサンプル応答データ）。テストそのものは含まず、データだけを export する。
// 利用元: components/managed/ManagedDiagnosticsPanel.test.tsx（単体テスト）と
// e2e/managed-diagnostics.spec.ts（ブラウザ E2E テストでの API モック応答）。
// 型は OpenAPI 生成型（generated/managed-agent-api）に合わせてあり、サーバー契約が変わると型エラーで気付ける。
import type { components } from './generated/managed-agent-api';

type Schemas = components['schemas'];
// 【補足】1 件のツール呼び出しが許可され成功し、結果の配信は部分的（partial）だった、という集計値。
const metrics: Schemas['ManagedActivityMetrics'] = {
  requested: 1,
  admission: { allowed: 1, denied: 0, invalid: 0, unknown: 0 },
  execution: {
    not_started: 0,
    running: 0,
    success: 1,
    error: 0,
    cancelled: 0,
    unknown: 0,
  },
  delivery: { pending: 0, complete: 0, partial: 1, unavailable: 0, unknown: 0 },
};
// 【補足】すべて 0 の集計値（該当カテゴリに呼び出しが無い状態）。
const zero: Schemas['ManagedActivityMetrics'] = {
  requested: 0,
  admission: { allowed: 0, denied: 0, invalid: 0, unknown: 0 },
  execution: {
    not_started: 0,
    running: 0,
    success: 0,
    error: 0,
    cancelled: 0,
    unknown: 0,
  },
  delivery: { pending: 0, complete: 0, partial: 0, unavailable: 0, unknown: 0 },
};
// 【補足】統計・一覧の両応答に共通するヘッダー部分。`as const` でリテラル型（1 や 'self'）に固定し、
// 生成型のリテラルユニオンに代入できるようにしている。availability: 'partial' と coverageReasons は
// 「収集開始より前の履歴は含まれない」ケースを表し、UI の部分カバレッジ表示を検証するため。
// sequence/revision が文字列なのは、64bit 整数を JSON で精度落ちなく運ぶための API 仕様と思われる【推測】。
const header = {
  schemaVersion: 1 as const,
  sessionId: 's1',
  scope: 'self' as const,
  readRevision: '12',
  coverageStartSequence: '3',
  coveredThroughSequence: '20',
  startedAt: 1_700_000_000_000,
  availability: 'partial' as const,
  coverageReasons: ['history_before_collection'],
};
// 【補足】アクティビティ統計 API（/session-activity-stats/query）の応答。read_file の読み取り 1 件だけがある状態。
export const activityStatistics: Schemas['ManagedDiagnosticActivityStats'] = {
  ...header,
  statistics: {
    tools: metrics,
    files: metrics,
    fileOperations: { read: metrics, write: zero, edit: zero },
    skills: zero,
    skillLoads: zero,
    extensionCommands: zero,
    toolBuckets: [{ key: 'read_file', name: 'read_file', metrics }],
    skillBuckets: [],
    otherTools: zero,
    otherSkills: zero,
  },
};
// 【補足】ツール呼び出し 1 件の明細。パスに非 ASCII 文字（'docs/说明.md'）を含め、多言語パスの表示を検証できるようにしている。
export const activityItem: Schemas['ManagedActivityInvocation'] = {
  invocationId: 'a'.repeat(64),
  assistantMessageId: 'assistant-1',
  ordinal: 0,
  toolName: 'read_file',
  functionCallId: 'call-1',
  providerCallId: null,
  executionCallId: 'exec-1',
  taskId: null,
  toolKind: 'builtin',
  serverId: null,
  admission: 'allowed',
  execution: 'success',
  delivery: 'partial',
  capture: 'complete',
  file: { operation: 'read', path: 'docs/说明.md', cwdRelative: '.' },
  skill: null,
  requestSequence: '3',
  requestedAt: 1_700_000_000_000,
};
// 【補足】アクティビティ一覧 API（/session-activity/query）の 1 ページ分の応答。続きは無い（hasMore: false）。
export const activityPage: Schemas['ManagedDiagnosticActivityPage'] = {
  ...header,
  kind: 'tools',
  items: [activityItem],
  hasMore: false,
  nextCursor: null,
};
