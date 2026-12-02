import type {
  ManagedSideQuery,
  ManagedSideQueryContext,
} from './managed-side-query-types';

// 【補足】このファイルの役割: サイドクエリ関連テストで共有するテスト用固定データ（フィクスチャ）。
// use-managed-side-queries.test.tsx や java-managed-agent-provider.test.ts、
// ManagedSessionsPage.test.tsx などから import され、各テストはスプレッド構文
// （`{ ...sideQuery, status: 'running' }` のような形）で必要な項目だけ上書きして使う想定。
// 【補足】sideQueryContext: 3 ターン完了済みで、自動・手動どちらのサイドクエリも利用可能な状態を表す。
export const sideQueryContext: ManagedSideQueryContext = {
  actorScopeKey: 'opaque-actor-a',
  contentVersion: 'v3',
  completedUserTurnCount: 3,
  mainInputBoundary: 3,
  automaticEligible: true,
  generationAvailable: true,
  unavailableReason: null,
  latestRecapContentVersion: null,
  latestRecapUserTurnCount: null,
};

// 【補足】sideQuery: 手動（manual）で実行され、正常完了した `/btw` クエリの例。
// source は回答生成時に参照した本会話のスナップショット位置（ジャーナルのリビジョン等）を表す。
export const sideQuery: ManagedSideQuery = {
  queryId: 'q1',
  sessionId: 's1',
  kind: 'btw',
  question: 'A private question',
  status: 'completed',
  outcome: 'success',
  resultRevision: 3,
  text: 'A private answer',
  trigger: 'manual',
  usage: null,
  errorCode: null,
  source: {
    journalRevision: 3,
    committedSequence: 30,
    lastCommitDigest: 'digest',
    completedTurnSequence: 30,
    contentVersion: 'v3',
    completedUserTurnCount: 3,
    mainInputBoundary: 3,
  },
  createdAt: 10,
  updatedAt: 20,
  deadlineAt: 300_010,
};
