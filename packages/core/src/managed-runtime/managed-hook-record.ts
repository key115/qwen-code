/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型セッションのジャーナルに保存される Hook 関連レコード
// （Hook 登録 HookRegistration と Hook 実行 HookExecution）の厳格な検証（parse）と、
// 「最初のリビジョンとして妥当か（is*Start）」「前のリビジョンの後継として妥当か（is*Successor）」の判定。
// 実行状態の遷移ルール自体は managed-extension-record.ts の ExtensionRun に委譲する。
// 主な利用箇所: managed-extension-projection.ts（レコード種別ごとの検証関数の登録）、
// packages/cli/src/serve/hosted-hook-session.ts（Hook 実行の記録）。
import {
  isExtensionRunStart,
  isExtensionRunSuccessor,
  parseExtensionRun,
  type ExtensionRun,
} from './managed-extension-record.js';
import {
  assertManagedSessionDurableRef,
  assertManagedSessionSequence,
  assertManagedSessionStableId,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// 【補足】Hook カタログの登録。catalogId/catalogRevision の版を catalogRef（保存済みリソース）に固定し、
// run はその登録処理自体の実行状態（実行フェーズは持たない）。
export interface HookRegistration {
  readonly registrationId: string;
  readonly catalogId: string;
  readonly catalogRevision: number;
  readonly catalogRef: ManagedSessionDurableRef;
  readonly run: ExtensionRun;
}

// 【補足】Hook 1 回の実行記録。
// - occurrenceId: 発火（イベント発生）単位の ID、ordinal: その発火内での順番
// - planRef / inputRef / resultRef: 実行計画・入力・結果の保存済みリソース参照（結果は確定後のみ）
// - onceKey: 一度だけ実行する Hook の重複防止キー、cancelRequested: 取り消し要求フラグ（一度 true なら戻らない）
export interface HookExecution {
  readonly hookExecutionId: string;
  readonly occurrenceId: string;
  readonly runtimeSessionId: string;
  readonly registrationId: string;
  readonly eventName: string;
  readonly ordinal: number;
  readonly hookId: string;
  readonly planRef: ManagedSessionDurableRef;
  readonly inputRef: ManagedSessionDurableRef;
  readonly resultRef: ManagedSessionDurableRef | null;
  readonly onceKey: string | null;
  readonly cancelRequested: boolean;
  readonly run: ExtensionRun;
}

const REGISTRATION_KEYS = [
  'registrationId',
  'catalogId',
  'catalogRevision',
  'catalogRef',
  'run',
] as const;
const EXECUTION_KEYS = [
  'hookExecutionId',
  'occurrenceId',
  'runtimeSessionId',
  'registrationId',
  'eventName',
  'ordinal',
  'hookId',
  'planRef',
  'inputRef',
  'resultRef',
  'onceKey',
  'cancelRequested',
  'run',
] as const;

function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

// 【補足】値がプレーンオブジェクトで、キー集合が keys と完全一致することを確認する（余計なキー・欠落を拒否）。
// ジェネリクス `<Key extends string>` で戻り値のキー型を keys から推論させる。
function closed<Key extends string>(
  value: unknown,
  keys: readonly Key[],
): Record<Key, ManagedSessionJsonValue> {
  if (
    typeof value !== 'object' ||
    value === null ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null) ||
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !keys.includes(key as Key))
  )
    fail(`Hook record must have exactly the keys ${keys.join(', ')}.`);
  return { ...value } as Record<Key, ManagedSessionJsonValue>;
}

function ref(value: ManagedSessionJsonValue, label: string) {
  return Object.freeze(assertManagedSessionDurableRef(value, label));
}

// 【補足】Hook 用の run は定義（カタログ）を固定し、effectId がレコード ID と一致し、
// ツール呼び出し・ディスパッチ・配信（delivery）の情報を持たないことを要求する。
function pinnedRun(value: unknown, effectId: string) {
  const run = parseExtensionRun(value);
  if (
    run.definition === null ||
    run.effectId !== effectId ||
    run.executionCallId !== null ||
    run.dispatchId !== null ||
    run.deliveryId !== null ||
    run.delivery !== null
  ) {
    fail(
      'Hook run must pin its catalog, identify its effect and have no delivery.',
    );
  }
  return run;
}

// 【補足】登録レコードを検証し、凍結（Object.freeze）した値を返す。不正なら ManagedSessionRecordError。
// run の定義 ID/改訂がカタログ ID/改訂と一致し、実行フェーズを持たないことも確認する。
export function parseHookRegistration(value: unknown): HookRegistration {
  const body = closed(value, REGISTRATION_KEYS);
  const registrationId = assertManagedSessionStableId(
    body.registrationId,
    'registrationId',
  );
  const catalogId = assertManagedSessionStableId(body.catalogId, 'catalogId');
  const catalogRevision = assertManagedSessionSequence(
    body.catalogRevision,
    'catalogRevision',
  );
  const catalogRef = ref(body.catalogRef, 'catalogRef');
  const run = pinnedRun(body.run, registrationId);
  if (
    catalogRevision < 1 ||
    run.definition!.definitionId !== catalogId ||
    run.definition!.definitionRevision !== catalogRevision ||
    run.execution !== null
  ) {
    fail(
      'Hook registration must pin its catalog resource and have no execution.',
    );
  }
  return Object.freeze({
    registrationId,
    catalogId,
    catalogRevision,
    catalogRef,
    run,
  });
}

// 【補足】実行レコードを検証する。run は実行状態必須、resultRef は実行が settled のときだけ持てて、
// run 自体が settled（成功）なら resultRef が必須。
export function parseHookExecution(value: unknown): HookExecution {
  const body = closed(value, EXECUTION_KEYS);
  const hookExecutionId = assertManagedSessionStableId(
    body.hookExecutionId,
    'hookExecutionId',
  );
  const run = pinnedRun(body.run, hookExecutionId);
  if (run.execution === null)
    fail('Hook execution must have an execution state.');
  if (typeof body.cancelRequested !== 'boolean')
    fail('Hook cancelRequested must be boolean.');
  const resultRef =
    body.resultRef === null ? null : ref(body.resultRef, 'resultRef');
  if (
    (run.state === 'settled' && resultRef === null) ||
    (resultRef !== null && run.execution !== 'settled')
  ) {
    fail(
      'Hook result requires a settled execution; successful executions need a result.',
    );
  }
  return Object.freeze({
    hookExecutionId,
    occurrenceId: assertManagedSessionStableId(
      body.occurrenceId,
      'occurrenceId',
    ),
    runtimeSessionId: assertManagedSessionStableId(
      body.runtimeSessionId,
      'runtimeSessionId',
    ),
    registrationId: assertManagedSessionStableId(
      body.registrationId,
      'registrationId',
    ),
    eventName: assertManagedSessionStableId(body.eventName, 'eventName'),
    ordinal: assertManagedSessionSequence(body.ordinal, 'ordinal'),
    hookId: assertManagedSessionStableId(body.hookId, 'hookId'),
    planRef: ref(body.planRef, 'planRef'),
    inputRef: ref(body.inputRef, 'inputRef'),
    resultRef,
    onceKey:
      body.onceKey === null
        ? null
        : assertManagedSessionStableId(body.onceKey, 'onceKey'),
    cancelRequested: body.cancelRequested,
    run,
  });
}

// 【補足】検証エラー（ManagedSessionRecordError）を false に変換する。それ以外の例外は想定外なので再送出。
function accepts(check: () => boolean): boolean {
  try {
    return check();
  } catch (error) {
    if (error instanceof ManagedSessionRecordError) return false;
    throw error;
  }
}

// 【補足】JSON 文字列化して比較する簡易な深い等価判定（パース済み値はキー順が固定なので成立する）。
function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// 【補足】is*Start: レコードの最初のリビジョンとして妥当か（run が reserved/admitted の開始状態）。
// 実行レコード（isHookExecutionStart）はさらに結果なし・取り消し要求なしで始まる必要がある。
export function isHookRegistrationStart(value: unknown): boolean {
  return accepts(() => isExtensionRunStart(parseHookRegistration(value).run));
}

export function isHookExecutionStart(value: unknown): boolean {
  return accepts(() => {
    const record = parseHookExecution(value);
    return (
      isExtensionRunStart(record.run) &&
      record.resultRef === null &&
      !record.cancelRequested
    );
  });
}

// 【補足】登録の後継判定: 前が終端状態（settled/failed/cancelled）でなく、run 以外のフィールドが不変で、
// run が同じ状態のままか許可された遷移で進むこと（isExtensionRunSuccessor）。
export function isHookRegistrationSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  return accepts(() => {
    const before = parseHookRegistration(previous);
    const after = parseHookRegistration(next);
    return (
      !['settled', 'failed', 'cancelled'].includes(before.run.state) &&
      REGISTRATION_KEYS.filter((key) => key !== 'run').every((key) =>
        same(before[key], after[key]),
      ) &&
      isExtensionRunSuccessor(before.run, after.run)
    );
  });
}

// 【補足】実行の後継判定:
// 1. run / resultRef / cancelRequested 以外のフィールドは不変
// 2. run は許可された遷移のみ
// 3. cancelRequested は false→true の一方向のみ、resultRef は一度設定されたら不変
// 4. 前が終端状態なら完全に同一（変更不可）
export function isHookExecutionSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  return accepts(() => {
    const before = parseHookExecution(previous);
    const after = parseHookExecution(next);
    return (
      EXECUTION_KEYS.filter(
        (key) =>
          key !== 'run' && key !== 'resultRef' && key !== 'cancelRequested',
      ).every((key) => same(before[key], after[key])) &&
      isExtensionRunSuccessor(before.run, after.run) &&
      (!before.cancelRequested || after.cancelRequested) &&
      (before.resultRef === null || same(before.resultRef, after.resultRef)) &&
      (!['settled', 'failed', 'cancelled'].includes(before.run.state) ||
        same(before, after))
    );
  });
}
