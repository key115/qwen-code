/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型セッションのジャーナルに保存される MCP 関連レコードの検証と遷移判定。
// - McpConfiguration: MCP サーバー 1 つの設定・接続の記録（探索カタログの公開と、接続解放の状態を持つ）
// - McpOperation: resource_read / prompt_get の 1 回の呼び出し記録（tool_call はツール呼び出し側で記録される【推測】）
// 実行状態の遷移は managed-extension-record.ts の ExtensionRun に委譲する。
// 主な利用箇所: managed-extension-projection.ts（検証関数の登録）、packages/cli/src/serve/hosted-mcp-session.ts。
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

// 【補足】releaseState は接続解放の進行: active（使用中）→ releasing（解放中）→ drained（実行中の処理を排出済み）→ released（解放済み）。
// catalogRevision / connectionGeneration / catalogRef は設定完了（settled）時にまとめて公開される（それまでは null）。
export interface McpConfiguration {
  readonly configurationId: string;
  readonly runtimeSessionId: string;
  readonly serverId: string;
  readonly serverRevision: number;
  readonly configRevision: number;
  readonly catalogRevision: number | null;
  readonly connectionGeneration: number | null;
  readonly catalogRef: ManagedSessionDurableRef | null;
  readonly releaseState: 'active' | 'releasing' | 'drained' | 'released';
  readonly run: ExtensionRun;
}

// 【補足】呼び出し時点の設定・カタログ・接続世代の番号を固定して記録する。argsRef は引数、resultRef は結果のリソース参照。
export interface McpOperation {
  readonly operationId: string;
  readonly configurationId: string;
  readonly serverId: string;
  readonly serverRevision: number;
  readonly configRevision: number;
  readonly catalogRevision: number;
  readonly connectionGeneration: number;
  readonly operationKind: 'resource_read' | 'prompt_get';
  readonly cancelRequested: boolean;
  readonly argsRef: ManagedSessionDurableRef;
  readonly resultRef: ManagedSessionDurableRef | null;
  readonly run: ExtensionRun;
}

const CONFIG_KEYS = [
  'configurationId',
  'runtimeSessionId',
  'serverId',
  'serverRevision',
  'configRevision',
  'catalogRevision',
  'connectionGeneration',
  'catalogRef',
  'releaseState',
  'run',
] as const;
const OPERATION_KEYS = [
  'operationId',
  'configurationId',
  'serverId',
  'serverRevision',
  'configRevision',
  'catalogRevision',
  'connectionGeneration',
  'operationKind',
  'cancelRequested',
  'argsRef',
  'resultRef',
  'run',
] as const;
// 【補足】設定レコードの後継リビジョンで変化してはならないフィールド。
const CONFIG_FIXED = [
  'configurationId',
  'runtimeSessionId',
  'serverId',
  'serverRevision',
  'configRevision',
] as const;

function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

// 【補足】値がプレーンオブジェクトで、キー集合が keys と完全一致することを確認する。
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
  ) {
    fail(`MCP record must have exactly the keys ${keys.join(', ')}.`);
  }
  return { ...value } as Record<Key, ManagedSessionJsonValue>;
}

// 【補足】改訂番号・世代番号は 1 以上の整数でなければならない。
function revision(value: ManagedSessionJsonValue, label: string): number {
  const parsed = assertManagedSessionSequence(value, label);
  if (parsed < 1) fail(`${label} must be positive.`);
  return parsed;
}

function ref(value: ManagedSessionJsonValue, label: string) {
  return Object.freeze(assertManagedSessionDurableRef(value, label));
}

// 【補足】MCP 用の run はサーバー定義（ID・改訂）を固定し、ディスパッチや配信（delivery）を持たないこと。
// `run.definition?.definitionId` の `?.` はオプショナルチェーン（definition が null なら undefined になり不一致扱い）。
function pinnedRun(value: unknown, serverId: string, serverRevision: number) {
  const run = parseExtensionRun(value);
  if (
    run.definition?.definitionId !== serverId ||
    run.definition.definitionRevision !== serverRevision ||
    run.delivery !== null ||
    run.deliveryId !== null ||
    run.dispatchId !== null
  ) {
    fail('MCP run must pin its server definition and have no delivery.');
  }
  return run;
}

// 【補足】解放してよいのは「確定的に完了した」場合のみ: 実行が settled で結果が成功/失敗、
// または一度も開始されなかったことが証明済みで取り消し済み。実行中・結果不明の接続は解放できない。
function canRelease(run: ExtensionRun): boolean {
  return (
    (run.execution === 'settled' &&
      (run.state === 'settled' || run.state === 'failed')) ||
    (run.execution === 'not_started_proven' && run.state === 'cancelled')
  );
}

// 【補足】設定レコードの検証。主な不変条件:
// 1. effectId が configurationId と一致（物理リクエストの識別）
// 2. active 以外の releaseState は canRelease を満たす run でのみ可能
// 3. catalogRef・catalogRevision・connectionGeneration の有無は run.state === 'settled' と完全に連動し、
//    公開時は実行が settled でランタイム束縛があること
export function parseMcpConfiguration(value: unknown): McpConfiguration {
  const body = closed(value, CONFIG_KEYS);
  const serverId = assertManagedSessionStableId(body.serverId, 'serverId');
  const serverRevision = revision(body.serverRevision, 'serverRevision');
  const run = pinnedRun(body.run, serverId, serverRevision);
  if (
    body.releaseState !== 'active' &&
    body.releaseState !== 'releasing' &&
    body.releaseState !== 'drained' &&
    body.releaseState !== 'released'
  ) {
    fail('MCP releaseState must be active, releasing, drained or released.');
  }
  const parsed: McpConfiguration = {
    configurationId: assertManagedSessionStableId(
      body.configurationId,
      'configurationId',
    ),
    runtimeSessionId: assertManagedSessionStableId(
      body.runtimeSessionId,
      'runtimeSessionId',
    ),
    serverId,
    serverRevision,
    configRevision: revision(body.configRevision, 'configRevision'),
    catalogRevision:
      body.catalogRevision === null
        ? null
        : revision(body.catalogRevision, 'catalogRevision'),
    connectionGeneration:
      body.connectionGeneration === null
        ? null
        : revision(body.connectionGeneration, 'connectionGeneration'),
    catalogRef:
      body.catalogRef === null ? null : ref(body.catalogRef, 'catalogRef'),
    releaseState: body.releaseState,
    run,
  };
  if (run.effectId !== parsed.configurationId || run.executionCallId !== null) {
    fail(
      'MCP configuration must identify its physical request through effectId.',
    );
  }
  if (parsed.releaseState !== 'active' && !canRelease(run)) {
    fail('Only a conclusively completed MCP configuration can be released.');
  }
  const published = parsed.catalogRef !== null;
  if (
    published !== (parsed.catalogRevision !== null) ||
    published !== (parsed.connectionGeneration !== null) ||
    published !== (run.state === 'settled') ||
    (published && (run.execution !== 'settled' || run.runtime === null))
  ) {
    fail(
      'MCP configuration publishes its catalog and connection exactly on settlement.',
    );
  }
  return Object.freeze(parsed);
}

// 【補足】操作レコードの検証。operationKind の値、effectId と operationId の一致、
// 成功（settled）なら resultRef 必須、resultRef があれば物理実行が settled でランタイム束縛があることを確認する。
export function parseMcpOperation(value: unknown): McpOperation {
  const body = closed(value, OPERATION_KEYS);
  const serverId = assertManagedSessionStableId(body.serverId, 'serverId');
  const serverRevision = revision(body.serverRevision, 'serverRevision');
  const run = pinnedRun(body.run, serverId, serverRevision);
  const operationId = assertManagedSessionStableId(
    body.operationId,
    'operationId',
  );
  if (
    body.operationKind !== 'resource_read' &&
    body.operationKind !== 'prompt_get'
  ) {
    fail('MCP operationKind must be resource_read or prompt_get.');
  }
  if (run.effectId !== operationId || run.executionCallId !== null) {
    fail('MCP operation must identify its physical request through effectId.');
  }
  if (typeof body.cancelRequested !== 'boolean') {
    fail('MCP cancelRequested must be boolean.');
  }
  const parsed: McpOperation = {
    operationId,
    configurationId: assertManagedSessionStableId(
      body.configurationId,
      'configurationId',
    ),
    serverId,
    serverRevision,
    configRevision: revision(body.configRevision, 'configRevision'),
    catalogRevision: revision(body.catalogRevision, 'catalogRevision'),
    connectionGeneration: revision(
      body.connectionGeneration,
      'connectionGeneration',
    ),
    operationKind: body.operationKind,
    cancelRequested: body.cancelRequested,
    argsRef: ref(body.argsRef, 'argsRef'),
    resultRef:
      body.resultRef === null ? null : ref(body.resultRef, 'resultRef'),
    run,
  };
  if (
    (run.state === 'settled' && parsed.resultRef === null) ||
    (parsed.resultRef !== null &&
      (run.execution !== 'settled' || run.runtime === null))
  ) {
    fail(
      'MCP result requires a settled physical response; successful operations need a result.',
    );
  }
  return Object.freeze(parsed);
}

// 【補足】検証エラーだけを false に変換し、想定外の例外は再送出する。
function accepts(check: () => boolean): boolean {
  try {
    return check();
  } catch (error) {
    if (error instanceof ManagedSessionRecordError) return false;
    throw error;
  }
}

// 【補足】is*Start: レコードの最初のリビジョンとして妥当か。
export function isMcpConfigurationStart(value: unknown): boolean {
  return accepts(() => isExtensionRunStart(parseMcpConfiguration(value).run));
}

export function isMcpOperationStart(value: unknown): boolean {
  return accepts(() => {
    const record = parseMcpOperation(value);
    return (
      isExtensionRunStart(record.run) &&
      record.resultRef === null &&
      !record.cancelRequested
    );
  });
}

// 【補足】JSON 文字列化による簡易な深い等価判定。
function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// 【補足】設定の後継判定:
// 1. CONFIG_FIXED のフィールドは不変、run は許可された遷移のみ
// 2. releaseState は据え置き、または active→releasing（canRelease 時のみ）/ releasing→drained /
//    drained→released / releasing→released のいずれか
// 3. カタログ公開後は releaseState 以外を一切変えられない
export function isMcpConfigurationSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  return accepts(() => {
    const before = parseMcpConfiguration(previous);
    const after = parseMcpConfiguration(next);
    return (
      CONFIG_FIXED.every((key) => same(before[key], after[key])) &&
      isExtensionRunSuccessor(before.run, after.run) &&
      (before.releaseState === after.releaseState ||
        (canRelease(before.run) &&
          before.releaseState === 'active' &&
          after.releaseState === 'releasing') ||
        (before.releaseState === 'releasing' &&
          after.releaseState === 'drained') ||
        (before.releaseState === 'drained' &&
          after.releaseState === 'released') ||
        (before.releaseState === 'releasing' &&
          after.releaseState === 'released')) &&
      (before.catalogRef === null ||
        same(
          { ...before, releaseState: null },
          { ...after, releaseState: null },
        ))
    );
  });
}

// 【補足】操作の後継判定: 固定フィールド不変、cancelRequested は false→true の一方向、
// resultRef は一度設定されたら不変、終端状態の後は変更不可。
export function isMcpOperationSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  return accepts(() => {
    const before = parseMcpOperation(previous);
    const after = parseMcpOperation(next);
    return (
      OPERATION_KEYS.filter(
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
