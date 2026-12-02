/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 子エージェント（child agent）の実行結果を親セッションが「受け取った」
// ことを記録する `managed-child_acceptance` レコードの検証と状態遷移ルール。
// 親が子の最終結果を自分のジャーナルにコピーして受領し（accepted）、その後モデルへ渡して
// 消費した（consumed）ことを表す。関連: managed-child-run-record.ts（子の実行レコード）、
// managed-child-operations.ts（レコード本体の組み立て）、managed-session-authority.ts（書き込み時の検証）。
import {
  isExtensionRunSuccessor,
  parseExtensionRun,
  type ExtensionRun,
} from './managed-extension-record.js';
import {
  assertManagedSessionDigest,
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// The `managed-child_acceptance` record body, schema version 1 (H4 of
// #12827): the parent's receipt of one child run's terminal result. The
// record lives in the parent Session's journal, one chain per child run, and
// projects no task. The shared fixtures in
// contracts/managed-child-acceptance-record-v1.fixtures.json pin it, and
// ManagedExtensionRecords in packages/managed-agent-server replays
// the same cases. See docs/design/2026-10-06-managed-child-agent-runtime.md.
//
// 日本語
// `managed-child_acceptance` レコード本体、スキーマバージョン 1（#12827 の H4）: 子の実行 1 件の
// 終端結果を親が受領したことの記録。レコードは親セッションのジャーナルに置かれ、子の実行ごとに
// 1 チェーンで、タスクとしては投影されない。共有フィクスチャ
// contracts/managed-child-acceptance-record-v1.fixtures.json がこれを固定し、
// packages/managed-agent-server の ManagedExtensionRecords も同じケースをリプレイする。
// docs/design/2026-10-06-managed-child-agent-runtime.md を参照。

/** The body of a `managed-child_acceptance` schema version 1 record. （`managed-child_acceptance` スキーマバージョン 1 のレコード本体） */
export interface ChildAcceptance {
  /** The child run this accepts: same Session, kind `child_agent`. （受領対象の子の実行。同じセッションで種別 `child_agent`） */
  readonly childRunId: string;
  /** Must equal the child run's `ownerScopeId`. （子の実行の `ownerScopeId` と一致しなければならない） */
  readonly parentScopeId: string;
  /** The parent tool call the result attaches to, or null for `"sent"`. （結果を結び付ける親のツール呼び出し。`"sent"`（送りっぱなし）の場合は null） */
  readonly parentExecutionCallId: string | null;
  /** The accepted result version; exactly 1 in schema version 1. （受領した結果のバージョン。スキーマ v1 では常に 1） */
  readonly resultVersion: number;
  /** The parent-held copy of the accepted result content. （受領した結果内容の、親が保持するコピー） */
  readonly contentRef: ManagedSessionDurableRef;
  /** Binds the copy to the child's committed result: the content's digest. （コピーを子の確定結果に結び付ける値: 内容のダイジェスト） */
  readonly contentDigest: string;
  /** The parent-held copy of the child's terminal receipt. （子の終端レシートの、親が保持するコピー） */
  readonly terminalReceiptRef: ManagedSessionDurableRef;
  readonly run: ExtensionRun;
}

const BODY_KEYS = [
  'childRunId',
  'contentDigest',
  'contentRef',
  'parentExecutionCallId',
  'parentScopeId',
  'resultVersion',
  'run',
  'terminalReceiptRef',
] as const;
/** Every key but the run is fixed across the record's revisions. （run 以外のキーはレコードの全改訂を通じて不変） */
const FIXED_KEYS = [
  'childRunId',
  'contentDigest',
  'contentRef',
  'parentExecutionCallId',
  'parentScopeId',
  'resultVersion',
  'terminalReceiptRef',
] as const;
function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

// 【補足】プレーンオブジェクトでキーが keys と完全一致することを検証し、浅いコピーを返す。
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
    fail(`Child acceptance must have exactly the keys ${keys.join(', ')}.`);
  return { ...value } as Record<Key, ManagedSessionJsonValue>;
}

function id(value: ManagedSessionJsonValue, label: string): string {
  return assertManagedSessionStableId(value, label);
}

function ref(value: ManagedSessionJsonValue, label: string) {
  return Object.freeze(assertManagedSessionDurableRef(value, label));
}

// 【補足】検証エラーを false に変換するラッパー（その他の例外は再送出）。
function accepts(check: () => boolean): boolean {
  try {
    return check();
  } catch (error) {
    if (error instanceof ManagedSessionRecordError) return false;
    throw error;
  }
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Parses the body of a `managed-child_acceptance` schema version 1 record.
 * The acceptance is purely logical, so the run carries no physical identity,
 * no execution and no Runtime; it is the receipt of an act that has just
 * happened, so every revision is settled and the delivery is a session
 * delivery at `accepted` or `consumed`, per decision 9 of the design.
 *
 * 日本語
 * `managed-child_acceptance` スキーマバージョン 1 のレコード本体を解析する。受領は純粋に論理的な
 * ものなので、run は物理的な識別子・実行・ランタイムを持たない。また、たった今起きた行為の受領証
 * なので、すべての改訂は settled であり、配信は `accepted` または `consumed` のセッション配信となる
 * （設計の決定事項 9）。
 */
export function parseChildAcceptance(value: unknown): ChildAcceptance {
  const body = closed(value, BODY_KEYS);
  const run = parseExtensionRun(body.run);
  if (
    run.executionCallId !== null ||
    run.effectId !== null ||
    run.dispatchId !== null ||
    run.deliveryId !== null ||
    run.runtime !== null ||
    run.execution !== null ||
    run.definition !== null
  ) {
    fail('Child acceptance run must be purely logical.');
  }
  if (run.state !== 'settled') {
    fail('Child acceptance run must be settled.');
  }
  const delivery = run.delivery;
  if (
    delivery === null ||
    delivery.target !== 'session' ||
    (delivery.state !== 'accepted' && delivery.state !== 'consumed')
  ) {
    fail('Child acceptance delivery must be accepted or consumed.');
  }
  const contentRef = ref(body.contentRef, 'contentRef');
  const contentDigest = assertManagedSessionDigest(
    body.contentDigest,
    'contentDigest',
  );
  if (contentDigest !== contentRef.digest) {
    fail("Child acceptance contentDigest must name the content's digest.");
  }
  const terminalReceiptRef = ref(body.terminalReceiptRef, 'terminalReceiptRef');
  const resultVersion = body.resultVersion;
  if (resultVersion !== 1) {
    fail('Child acceptance resultVersion must be 1 in schema version 1.');
  }
  return Object.freeze({
    childRunId: id(body.childRunId, 'childRunId'),
    parentScopeId: id(body.parentScopeId, 'parentScopeId'),
    parentExecutionCallId:
      body.parentExecutionCallId === null
        ? null
        : id(body.parentExecutionCallId, 'parentExecutionCallId'),
    resultVersion,
    contentRef,
    contentDigest,
    terminalReceiptRef,
    run,
  });
}

/**
 * Whether `value` may open an acceptance chain: a settled run whose delivery
 * is accepted — never already consumed.
 *
 * 日本語
 * `value` が受領チェーンを開始できるか: run が settled で配信が accepted であること
 * （最初から consumed であってはならない）。
 */
export function isChildAcceptanceStart(value: unknown): boolean {
  return accepts(
    () => parseChildAcceptance(value).run.delivery?.state === 'accepted',
  );
}

/**
 * Whether `next` may follow `previous`: the identity, content and receipt
 * never change, and the delivery may only advance from `accepted` to
 * `consumed` — an acceptance consumed once can never be restated.
 *
 * 日本語
 * `next` が `previous` の後続になれるか: 識別情報・内容・レシートは決して変わらず、配信は
 * `accepted` から `consumed` へ進むことしかできない。一度 consumed になった受領は二度と書き直せない。
 * 【補足】accepted → accepted（run が同一）の再書き込みは許可される（冪等な再送のため【推測】）。
 */
export function isChildAcceptanceSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  return accepts(() => {
    const before = parseChildAcceptance(previous);
    const after = parseChildAcceptance(next);
    if (FIXED_KEYS.some((key) => !same(before[key], after[key]))) return false;
    if (!isExtensionRunSuccessor(before.run, after.run)) return false;
    if (before.run.delivery?.state !== 'accepted') return false;
    return (
      after.run.delivery?.state === 'consumed' || same(before.run, after.run)
    );
  });
}
