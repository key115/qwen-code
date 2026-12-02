/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed セッションのジャーナルに記録される「ツールステージ」レコード
// （コマンド前処理で展開された read_file / shell の 1 ステップ）の型・パーサー・遷移検証を定義する。
// - parseManagedToolStage は managed-session-authority.ts、managed-extension-projection.ts、
//   packages/cli/src/serve/hosted-extension-command.ts から呼ばれる。
// - isManagedToolStageSuccessor は managed-extension-projection.ts で、レコード更新が
//   許される遷移かどうか（不変フィールドが変わっていないか）の判定に使われる。
// - 実行状態 run の扱いは managed-extension-record.ts の ExtensionRun に委譲している。
import {
  isExtensionRunStart,
  isExtensionRunSuccessor,
  isTerminalRunState,
  parseExtensionRun,
  type ExtensionRun,
} from './managed-extension-record.js';
import { isDeepStrictEqual } from 'node:util';
import {
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// 【補足】フィールドの意味:
// - toolStageId: ステージの一意 ID（run.executionCallId と一致する必要がある）。
// - expansionId / stepIndex: どの展開（expansion）の何番目のステップか。
// - inputRef / permissionRef / resultRef: 入力・権限判定・結果の永続参照（後者 2 つは未確定なら null）。
// - run: 拡張実行（ExtensionRun）の状態。
export interface ManagedToolStage {
  readonly kind: 'tool_stage';
  readonly toolStageId: string;
  readonly expansionId: string;
  readonly stepIndex: number;
  readonly toolName: 'read_file' | 'shell';
  readonly inputRef: ManagedSessionDurableRef;
  readonly permissionRef: ManagedSessionDurableRef | null;
  readonly resultRef: ManagedSessionDurableRef | null;
  readonly run: ExtensionRun;
}

// 【補足】unknown な JSON 値を厳格に検証して ManagedToolStage に変換する。
// キー集合が完全一致（余分・不足なし）、kind・stepIndex（0 以上の安全な整数）・toolName を確認し、
// さらに run の定義 ID がツール名と、実行呼び出し ID が toolStageId と一致することを要求する。
// 不正なら ManagedSessionRecordError を投げる。
export function parseManagedToolStage(value: unknown): ManagedToolStage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const fields = value as Record<string, ManagedSessionJsonValue>;
  if (
    Object.keys(fields).sort().join(',') !==
      'expansionId,inputRef,kind,permissionRef,resultRef,run,stepIndex,toolName,toolStageId' ||
    fields['kind'] !== 'tool_stage' ||
    !Number.isSafeInteger(fields['stepIndex']) ||
    Number(fields['stepIndex']) < 0 ||
    !['read_file', 'shell'].includes(String(fields['toolName']))
  )
    invalid();
  const toolStageId = assertManagedSessionStableId(
    fields['toolStageId'],
    'toolStageId',
  );
  const run = parseExtensionRun(fields['run']);
  if (
    !run.definition ||
    run.definition.definitionId !== fields['toolName'] ||
    run.executionCallId !== toolStageId
  )
    invalid();
  return {
    kind: 'tool_stage',
    toolStageId,
    expansionId: assertManagedSessionStableId(
      fields['expansionId'],
      'expansionId',
    ),
    stepIndex: fields['stepIndex'] as number,
    toolName: fields['toolName'] as ManagedToolStage['toolName'],
    inputRef: assertManagedSessionDurableRef(fields['inputRef'], 'inputRef'),
    permissionRef:
      fields['permissionRef'] === null
        ? null
        : assertManagedSessionDurableRef(
            fields['permissionRef'],
            'permissionRef',
          ),
    resultRef:
      fields['resultRef'] === null
        ? null
        : assertManagedSessionDurableRef(fields['resultRef'], 'resultRef'),
    run,
  };
}

// 【補足】ステージの「初期レコード」として妥当か（結果未確定かつ run が開始状態）を判定する。
// 検証エラー（ManagedSessionRecordError）は false に変換し、それ以外の予期しない例外は再送出する。
export function isManagedToolStageStart(value: unknown): boolean {
  try {
    const record = parseManagedToolStage(value);
    return record.resultRef === null && isExtensionRunStart(record.run);
  } catch (cause) {
    if (cause instanceof ManagedSessionRecordError) return false;
    throw cause;
  }
}

// 【補足】previous → next の更新が許される遷移かを判定する。
// 1. previous が終端状態なら、next は完全に同一でなければならない（終端後は変化禁止）。
// 2. 識別系フィールド（kind〜inputRef）は不変。
// 3. permissionRef / resultRef は null → 値 の一度きりの設定のみ可（一度設定したら変更不可）。
// 4. run 自体の遷移は isExtensionRunSuccessor に委ねる。
// `as const` はキー配列をリテラル型のタプルにし、before[key] の型付けを可能にするため。
export function isManagedToolStageSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  try {
    const before = parseManagedToolStage(previous);
    const after = parseManagedToolStage(next);
    if (isTerminalRunState(before.run.state))
      return isDeepStrictEqual(before, after);
    for (const key of [
      'kind',
      'toolStageId',
      'expansionId',
      'stepIndex',
      'toolName',
      'inputRef',
    ] as const)
      if (!isDeepStrictEqual(before[key], after[key])) return false;
    for (const key of ['permissionRef', 'resultRef'] as const)
      if (before[key] && !isDeepStrictEqual(before[key], after[key]))
        return false;
    return isExtensionRunSuccessor(before.run, after.run);
  } catch (cause) {
    if (cause instanceof ManagedSessionRecordError) return false;
    throw cause;
  }
}

function invalid(): never {
  throw new ManagedSessionRecordError(
    'Invalid Managed command preprocessing stage.',
  );
}
