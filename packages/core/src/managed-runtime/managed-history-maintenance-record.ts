/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージドセッション（managed session）の「履歴メンテナンス」レコード、
// 具体的にはコンテキスト圧縮（context compression。長くなった会話履歴を LLM で要約して
// トークン数を減らす処理）1 回分の進行状態を表す永続レコードの型定義と検証を行う。
// - parseHistoryMaintenance(): 永続化された JSON を厳密に検証して型付きの値へ変換する（不正なら例外）。
// - isHistoryMaintenanceStart() / isHistoryMaintenanceSuccessor(): 新規開始レコードか、
//   直前レコードからの正当な状態遷移かを判定する（不正なら false を返す）。
// 主な呼び出し元: packages/core/src/managed-runtime/managed-session-authority.ts、
// managed-session-diagnostics.ts、packages/cli/src/serve/hosted-context-compression.ts。
// 実行（run）部分の検証は managed-extension-record.ts の parseExtensionRun() に委譲している。
import {
  isExtensionRunSuccessor,
  parseExtensionRun,
  type ExtensionRun,
} from './managed-extension-record.js';
import {
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// 【補足】コンテキスト圧縮操作 1 件の永続状態。共通フィールドの型と、schemaVersion ごとに異なる
// 部分（v1 は追加なし、v2 は modelStatsRef を持つ）のユニオン型を `&`（交差型）で合成している。
// Java でいえば「共通の基底クラス + バージョン別サブクラス」に近いが、TypeScript では
// schemaVersion の値で型が絞り込まれる「判別可能ユニオン（discriminated union）」になる。
// phase の遷移: admitted（受付）→ generating（LLM で要約生成中）→ candidate（要約候補が永続化済み）
// → settled（確定。outcome が compressed / noop / failed のいずれか）。
// - expectedCompactionRevision: 開始時点で想定している圧縮リビジョン（楽観的並行制御の基準）。
//   managed-session-authority.ts は直前の context.compacted イベントのシーケンス番号と比較し、
//   ずれていれば競合（ManagedSessionConflictError）にする。
// - historyCutSequence: どのシーケンス番号までの履歴を圧縮対象にするか。
// - attempt: 生成の試行回数（admitted では 0、生成開始で 1 以上）。
export type HistoryMaintenance = {
  readonly kind: 'context_compression';
  readonly operationId: string;
  readonly expectedCompactionRevision: number;
  readonly historyCutSequence: number;
  readonly requestRef: ManagedSessionDurableRef;
  readonly phase: 'admitted' | 'generating' | 'candidate' | 'settled';
  readonly attempt: number;
  readonly candidateRef: ManagedSessionDurableRef | null;
  readonly outcome: 'compressed' | 'noop' | 'failed' | null;
  readonly failureCode: string | null;
  readonly compactionRevision: number | null;
  readonly run: ExtensionRun;
} & (
  | { readonly schemaVersion: 1 }
  | {
      readonly schemaVersion: 2;
      readonly modelStatsRef: ManagedSessionDurableRef | null;
    }
);

const KEYS = [
  'schemaVersion',
  'kind',
  'operationId',
  'expectedCompactionRevision',
  'historyCutSequence',
  'requestRef',
  'phase',
  'attempt',
  'candidateRef',
  'outcome',
  'failureCode',
  'compactionRevision',
  'run',
] as const;

// 【補足】戻り値型 `never` は「必ず例外を投げて戻らない」ことを表す。これにより呼び出し後の
// コードで型の絞り込み（narrowing）が効く。
function fail(message: string): never {
  throw new ManagedSessionRecordError(`History maintenance ${message}`);
}

// 【補足】0 以上の安全な整数（Number.MAX_SAFE_INTEGER 以下）であることを検証して返す。
function sequence(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    fail(`${label} must be a non-negative safe integer.`);
  return value as number;
}

// 【補足】永続レコード（unknown）を検証し、凍結（Object.freeze）した HistoryMaintenance を返す。
// 検証の流れ:
//   1. キー集合が完全一致すること（v2 のみ modelStatsRef を許可）。余分・不足キーは拒否。
//   2. schemaVersion と kind の確認、modelStatsRef の種別確認。
//   3. phase / outcome が列挙値であること、run が「純粋に論理的」（実行・配送系の参照を持たない）こと。
//   4. phase ごとの整合性（admitted は attempt=0 で候補なし、candidate は候補必須、
//      settled は outcome と run.state の一致、compressed のみ新しい compactionRevision を持つ等）。
// 不正な場合は ManagedSessionRecordError を投げる（fail-closed: 疑わしいものは受け入れない）。
export function parseHistoryMaintenance(value: unknown): HistoryMaintenance {
  const version =
    value && typeof value === 'object'
      ? (value as Record<string, unknown>)['schemaVersion']
      : undefined;
  const keys: readonly string[] =
    version === 2 ? [...KEYS, 'modelStatsRef'] : KEYS;
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    fail(`must have exactly the keys ${KEYS.join(', ')}.`);
  const body = value as Record<string, ManagedSessionJsonValue>;
  if (
    (version !== 1 && version !== 2) ||
    body['kind'] !== 'context_compression'
  )
    fail('must be a supported context_compression.');
  const modelStatsRef =
    version === 2 && body['modelStatsRef'] !== null
      ? assertManagedSessionDurableRef(body['modelStatsRef'], 'modelStatsRef')
      : null;
  if (
    modelStatsRef &&
    (modelStatsRef.kind !== 'managed-session-model-stats' ||
      modelStatsRef.schemaVersion !== 1)
  )
    fail('has an invalid modelStatsRef.');
  const phase = body['phase'];
  if (
    !['admitted', 'generating', 'candidate', 'settled'].includes(String(phase))
  )
    fail('has an invalid phase.');
  const outcome = body['outcome'];
  if (
    outcome !== null &&
    !['compressed', 'noop', 'failed'].includes(String(outcome))
  )
    fail('has an invalid outcome.');
  const run = parseExtensionRun(body['run']);
  // 【補足】圧縮はランタイム（Runtime）上のツール実行を伴わない論理的な操作なので、
  // 拡張実行レコードの実行・配送関連フィールドはすべて null でなければならない。
  if (
    run.definition !== null ||
    run.executionCallId !== null ||
    run.effectId !== null ||
    run.dispatchId !== null ||
    run.deliveryId !== null ||
    run.execution !== null ||
    run.runtime !== null ||
    run.delivery !== null
  )
    fail('run must be purely logical.');
  const candidateRef =
    body['candidateRef'] === null
      ? null
      : Object.freeze(
          assertManagedSessionDurableRef(body['candidateRef'], 'candidateRef'),
        );
  const compactionRevision =
    body['compactionRevision'] === null
      ? null
      : sequence(body['compactionRevision'], 'compactionRevision');
  const failureCode =
    body['failureCode'] === null
      ? null
      : assertManagedSessionStableId(body['failureCode'], 'failureCode');
  const attempt = sequence(body['attempt'], 'attempt');
  const expectedCompactionRevision = sequence(
    body['expectedCompactionRevision'],
    'expectedCompactionRevision',
  );
  const historyCutSequence = sequence(
    body['historyCutSequence'],
    'historyCutSequence',
  );
  // 【補足】ここから phase ごとの不変条件（invariant）チェック。
  if (historyCutSequence < expectedCompactionRevision)
    fail('history cut must not precede its compaction revision.');
  if (
    phase === 'admitted' &&
    (attempt !== 0 ||
      candidateRef !== null ||
      modelStatsRef !== null ||
      run.state !== 'admitted')
  )
    fail('admission must have no attempt or candidate.');
  if (
    (phase === 'generating' || phase === 'candidate') &&
    (attempt < 1 || !['running', 'recovery_blocked'].includes(run.state))
  )
    fail('an active phase requires a running or blocked attempt.');
  if (phase === 'generating' && candidateRef !== null)
    fail('generation must not already have a candidate.');
  if (phase === 'candidate' && candidateRef === null)
    fail('candidate phase requires its durable candidate.');
  if (
    phase !== 'settled' &&
    (outcome !== null || failureCode !== null || compactionRevision !== null)
  )
    fail('an active operation must not have an outcome.');
  if (phase === 'settled') {
    if (
      outcome === null ||
      run.state !== (outcome === 'failed' ? 'failed' : 'settled')
    )
      fail('a settled phase requires its terminal outcome.');
    if ((outcome === 'failed') !== (failureCode !== null))
      fail('only a failed outcome carries a failure code.');
    if (
      outcome === 'compressed'
        ? candidateRef === null ||
          compactionRevision === null ||
          compactionRevision <= expectedCompactionRevision
        : compactionRevision !== null
    )
      fail('only a compressed outcome carries its new compaction revision.');
  }
  // 【補足】スプレッド構文 `...(cond ? {...} : {...})` でバージョン別のフィールドを条件付きで混ぜる。
  // `as const` はリテラル型（2 や 1）として扱わせ、判別可能ユニオンを成立させるため。
  return Object.freeze({
    ...(version === 2
      ? { schemaVersion: 2 as const, modelStatsRef }
      : { schemaVersion: 1 as const }),
    kind: 'context_compression',
    operationId: assertManagedSessionStableId(
      body['operationId'],
      'operationId',
    ),
    expectedCompactionRevision,
    historyCutSequence,
    requestRef: Object.freeze(
      assertManagedSessionDurableRef(body['requestRef'], 'requestRef'),
    ),
    phase: phase as HistoryMaintenance['phase'],
    attempt,
    candidateRef,
    outcome: outcome as HistoryMaintenance['outcome'],
    failureCode,
    compactionRevision,
    run,
  });
}

// 【補足】値が新規開始（phase = admitted）の正当なレコードかを判定する。
// 検証エラー（ManagedSessionRecordError）は false に変換し、それ以外の想定外の例外は再送出する。
export function isHistoryMaintenanceStart(value: unknown): boolean {
  try {
    return parseHistoryMaintenance(value).phase === 'admitted';
  } catch (error) {
    if (error instanceof ManagedSessionRecordError) return false;
    throw error;
  }
}

// 【補足】previous → next が許される状態遷移かを判定する（状態機械の遷移表）。
// 許可される遷移:
//   - 確定済み（settled）からはどこにも遷移できない。
//   - run 自体の遷移も isExtensionRunSuccessor()（managed-extension-record.ts）で正当でなければならない。
//   - operationId / kind / schemaVersion / 期待リビジョン / 履歴カット位置 / requestRef は不変。
//   - 一度決まった candidateRef は変更不可。
//   - → settled: attempt は同じで、compressed で確定できるのは candidate からのみ。
//   - admitted → generating（attempt=1）。
//   - candidate → candidate（同じ attempt。run の状態更新のみ）。
//   - generating → candidate（同じ attempt）または generating（同じ attempt か、+1 の再試行）。
// 不正なレコードは false 扱い。
export function isHistoryMaintenanceSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  try {
    const before = parseHistoryMaintenance(previous);
    const after = parseHistoryMaintenance(next);
    if (
      before.phase === 'settled' ||
      !isExtensionRunSuccessor(before.run, after.run)
    )
      return false;
    for (const key of [
      'operationId',
      'kind',
      'schemaVersion',
      'expectedCompactionRevision',
      'historyCutSequence',
      'requestRef',
    ] as const)
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key]))
        return false;
    if (
      before.candidateRef !== null &&
      JSON.stringify(before.candidateRef) !== JSON.stringify(after.candidateRef)
    )
      return false;
    if (after.phase === 'settled')
      return (
        after.attempt === before.attempt &&
        (after.outcome !== 'compressed' || before.phase === 'candidate')
      );
    if (before.phase === 'admitted')
      return after.phase === 'generating' && after.attempt === 1;
    if (before.phase === 'candidate')
      return after.phase === 'candidate' && after.attempt === before.attempt;
    return after.phase === 'candidate'
      ? after.attempt === before.attempt
      : after.phase === 'generating' &&
          (after.attempt === before.attempt ||
            after.attempt === before.attempt + 1);
  } catch (error) {
    if (error instanceof ManagedSessionRecordError) return false;
    throw error;
  }
}
