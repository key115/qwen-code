/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed セッションでのツール実行の「計測値」（実行時間・結果・
// ファイル変更行数・モデル提案が改変されたか）を検証し、ジャーナルに `tool.measured` イベントとして記録する。
// - recordManagedToolMeasurements は packages/cli/src/serve/hosted-workspace-tool-turn.ts と
//   hosted-runtime-recovery.ts（復旧時の再記録）から呼ばれる。
// - parseManagedToolMeasurementEvidence は http-managed-session-store.ts や
//   packages/cli/src/serve/workspace-recovery-session.ts で保存済み証拠の検証に使われる。
// - 計測値本体はリソースとして別途公開し、イベントには参照（measurementsRef）だけを載せる。
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ManagedSession } from './managed-session-assembly.js';
import {
  ManagedSessionRecordError,
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
  type ManagedSessionEvent,
} from './managed-session-records.js';
import { managedInvocationId } from './managed-execution-diagnostics.js';
import { readManagedMessageBody } from './managed-message-chunks.js';
import type { ChatRecord } from '../services/chatRecordingService.js';

export const MANAGED_TOOL_MEASUREMENTS_KIND = 'managed-tool-measurements';
export const MANAGED_TOOL_MEASUREMENTS_MAX_BYTES = 4096;

// 【補足】ファイル系ツールの計測値。model* はモデルが提案した変更の行数、applied* は実際に適用された
// 変更の行数。status: measured=計測済み、unchanged=適用結果が 0 行変更、unmeasured=適用行数を計測できなかった。
// 型の `number | null` は Java の Integer（null 許容）に近い。
export interface ManagedFileMeasurement {
  operation: 'read' | 'write' | 'edit';
  status: 'measured' | 'unchanged' | 'unmeasured';
  modelLinesAdded: number | null;
  modelLinesRemoved: number | null;
  appliedLinesAdded: number | null;
  appliedLinesRemoved: number | null;
}

export interface ManagedToolMeasurements {
  protocol: 'managed-tool-measurements/1';
  executionDurationMs: number | null;
  executionOutcome:
    | 'not_started'
    | 'success'
    | 'error'
    | 'cancelled'
    | 'unknown';
  file: ManagedFileMeasurement | null;
}

// 【補足】永続化される計測証拠。invocationId はツール呼び出しの決定的 ID（SHA-256 hex）、
// resultDigest は結果のダイジェスト、modelProposal はモデル提案の引数がそのまま実行されたか
// （original）、ディスパッチ前に改変されたか（modified）、判定不能か（unknown）。
export interface ManagedToolMeasurementEvidence {
  schemaVersion: 1;
  invocationId: string;
  executionCallId: string;
  resultDigest: string;
  modelProposal: 'original' | 'modified' | 'unknown';
  measurements: ManagedToolMeasurements | null;
}

export interface ManagedToolResultMeasurements {
  measurements: ManagedToolMeasurements | null;
  resultDigest: string;
}

function invalid(): never {
  throw new ManagedSessionRecordError('Invalid Managed tool measurements.');
}

// 【補足】「閉じた」オブジェクト検証: null・配列でないオブジェクトで、キー集合が keys と完全一致することを要求する
// （余計なキーも欠けたキーも許さない）。
function closed(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(',') !== keys.sort().join(',')) invalid();
  return record;
}

function count(value: unknown): boolean {
  return value === null || (Number.isSafeInteger(value) && Number(value) >= 0);
}

// 【補足】計測値の厳格な検証。file 部分の整合性ルール:
// - file を持てるのは executionOutcome が success のときだけ。
// - model* / applied* はそれぞれ追加・削除の両方 null か両方数値（ペアで揃う）。
// - read 操作: status は measured で、行数はすべて null。
// - unmeasured: applied* は null でなければならない。
// - それ以外（measured/unchanged の write/edit）: 全行数が数値で、unchanged ⇔ applied が 0/0。
// 検証後は structuredClone で入力と切り離したコピーを返す。
export function parseManagedToolMeasurements(
  value: unknown,
): ManagedToolMeasurements {
  const body = closed(value, [
    'protocol',
    'executionDurationMs',
    'executionOutcome',
    'file',
  ]);
  if (
    body['protocol'] !== 'managed-tool-measurements/1' ||
    !count(body['executionDurationMs']) ||
    !['not_started', 'success', 'error', 'cancelled', 'unknown'].includes(
      String(body['executionOutcome']),
    )
  )
    invalid();
  if (body['file'] !== null) {
    const file = closed(body['file'], [
      'operation',
      'status',
      'modelLinesAdded',
      'modelLinesRemoved',
      'appliedLinesAdded',
      'appliedLinesRemoved',
    ]);
    const fields = [
      'modelLinesAdded',
      'modelLinesRemoved',
      'appliedLinesAdded',
      'appliedLinesRemoved',
    ];
    if (
      body['executionOutcome'] !== 'success' ||
      !['read', 'write', 'edit'].includes(String(file['operation'])) ||
      !['measured', 'unchanged', 'unmeasured'].includes(
        String(file['status']),
      ) ||
      !fields.every((field) => count(file[field])) ||
      (file['modelLinesAdded'] === null) !==
        (file['modelLinesRemoved'] === null) ||
      (file['appliedLinesAdded'] === null) !==
        (file['appliedLinesRemoved'] === null)
    )
      invalid();
    if (file['operation'] === 'read') {
      if (
        file['status'] !== 'measured' ||
        !fields.every((field) => file[field] === null)
      )
        invalid();
    } else if (file['status'] === 'unmeasured') {
      if (file['appliedLinesAdded'] !== null) invalid();
    } else if (
      fields.some((field) => file[field] === null) ||
      (file['status'] === 'unchanged') !==
        (file['appliedLinesAdded'] === 0 && file['appliedLinesRemoved'] === 0)
    )
      invalid();
  }
  return structuredClone(body) as unknown as ManagedToolMeasurements;
}

// 【補足】保存されたバイト列（JSON）を計測証拠として検証する。4096 バイト上限、ID/ダイジェストが
// 64 桁の小文字 hex、executionCallId が 1〜512 バイトで孤立サロゲート（不正 UTF-16）を含まないこと等を確認。
export function parseManagedToolMeasurementEvidence(
  bytes: Buffer,
): ManagedToolMeasurementEvidence {
  if (bytes.byteLength > MANAGED_TOOL_MEASUREMENTS_MAX_BYTES) invalid();
  const body = closed(JSON.parse(bytes.toString('utf8')), [
    'schemaVersion',
    'invocationId',
    'executionCallId',
    'resultDigest',
    'modelProposal',
    'measurements',
  ]);
  if (
    body['schemaVersion'] !== 1 ||
    typeof body['invocationId'] !== 'string' ||
    !/^[0-9a-f]{64}$/.test(body['invocationId']) ||
    typeof body['resultDigest'] !== 'string' ||
    !/^[0-9a-f]{64}$/.test(body['resultDigest']) ||
    typeof body['executionCallId'] !== 'string' ||
    !body['executionCallId'].length ||
    Buffer.byteLength(body['executionCallId']) > 512 ||
    /[\ud800-\udfff]/u.test(body['executionCallId']) ||
    !['original', 'modified', 'unknown'].includes(String(body['modelProposal']))
  )
    invalid();
  if (body['measurements'] !== null)
    parseManagedToolMeasurements(body['measurements']);
  return body as unknown as ManagedToolMeasurementEvidence;
}

// 【補足】`tool.measured` イベント追記時の冪等性キー（contentDigest）。同じ実行・同じ結果・同じ計測値なら
// 同じダイジェストになるので、再試行で重複追記されたかどうかを判定できる。
export function toolMeasurementCommitDigest(
  executionCallId: string,
  outcome: ManagedSessionDurableRef,
  measurements: ManagedSessionDurableRef,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'managed-tool-measured/1',
        executionCallId,
        outcome.digest,
        measurements.digest,
      ]),
    )
    .digest('hex');
}

// 【補足】モデルが出した関数呼び出し（functionCall）の引数と、実際にディスパッチされた入力を比較する。
// 1. ファイル計測が無い、または read 操作なら判定しない（unknown）。
// 2. tool.intent の batchId から元のモデルメッセージ（`message:<batchId>` イベント）を探す（無ければ unknown）。
// 3. メッセージ中の ordinal 番目の functionCall を取り出す。
// 4. argsRef（kind が managed-tool-input でなければ unknown）から実際に送った toolName / input を読む。
// 5. functionCall が見つからない・ツール名が異なるなら unknown。引数が深い等価なら original、異なれば modified。
// 権限確認時のユーザー編集などで引数が変わったかどうかの記録に使われる【推測】。
async function modelProposal(
  session: ManagedSession,
  intent: ManagedSessionEvent,
  measurements: ManagedToolMeasurements | null,
): Promise<ManagedToolMeasurementEvidence['modelProposal']> {
  if (!measurements?.file || measurements.file.operation === 'read')
    return 'unknown';
  const source = session.authority.committedEvent(
    `message:${String(intent.payload['batchId'])}`,
  );
  if (!source) return 'unknown';
  const inputRef = assertManagedSessionDurableRef(
    intent.payload['argsRef'],
    'tool input',
  );
  if (inputRef.kind !== 'managed-tool-input') return 'unknown';
  const record = JSON.parse(
    (
      await readManagedMessageBody(
        (ref) => session.resources.read(ref),
        assertManagedSessionDurableRef(source.payload['contentRef'], 'message'),
      )
    ).toString('utf8'),
  ) as ChatRecord;
  const call = record.message?.parts?.filter((part) => part.functionCall)[
    Number(intent.payload['ordinal'])
  ]?.functionCall;
  const routed = JSON.parse(
    (await session.resources.read(inputRef)).toString(),
  );
  const dispatched = JSON.parse(routed.payloadJson) as {
    toolName: string;
    input: unknown;
  };
  if (!call || call.name !== dispatched.toolName) return 'unknown';
  return isDeepStrictEqual(call.args, dispatched.input)
    ? 'original'
    : 'modified';
}

/** A separate source event preserves receipts already committed by v3 publication. （別個のソースイベントにすることで、v3 公開処理で既にコミットされたレシートを保持したままにできる） */
// 【補足】処理の流れ:
// 1. result が無ければ何もしない。
// 2. コミット済みイベントから該当 executionCallId の tool.intent を探す。diagnosticsRef が無ければ
//    （計測収集開始前に受理された実行）記録しない。
// 3. 証拠ボディを組み立てて自己検証する。
// 4. 既に tool.measured があれば内容が同一か確認するだけ（冪等。異なれば例外）。
// 5. 無ければ計測値をリソースとして公開し、tool.measured イベントをジャーナルに追記する。
export async function recordManagedToolMeasurements(
  session: ManagedSession,
  executionCallId: string,
  toolOutcomeRef: ManagedSessionDurableRef,
  result: ManagedToolResultMeasurements | undefined,
): Promise<void> {
  if (!result) return;
  const authority = session.authority;
  const events = authority.eventsInSequenceRange(
    1,
    authority.committedSequence,
  );
  const intent = events.find(
    (event) =>
      event.kind === 'tool.intent' &&
      event.payload['executionCallId'] === executionCallId,
  );
  // An execution admitted before collection started stays outside that window.
  // 計測収集が始まる前に受理された実行は、その収集範囲の外に置いたままにする。
  if (!intent?.payload['diagnosticsRef']) return;
  const body: ManagedToolMeasurementEvidence = {
    schemaVersion: 1,
    invocationId: managedInvocationId(
      authority.sessionHeader.sessionKey,
      String(intent.payload['batchId']),
      Number(intent.payload['ordinal']),
    ),
    executionCallId,
    resultDigest: result.resultDigest,
    modelProposal: await modelProposal(session, intent, result.measurements),
    measurements: result.measurements,
  };
  const bytes = Buffer.from(JSON.stringify(body));
  parseManagedToolMeasurementEvidence(bytes);
  const existing = events.find(
    (event) =>
      event.kind === 'tool.measured' &&
      event.payload['executionCallId'] === executionCallId,
  );
  if (existing) {
    const ref = assertManagedSessionDurableRef(
      existing.payload['measurementsRef'],
      'tool measurements',
    );
    if (
      !isDeepStrictEqual(
        parseManagedToolMeasurementEvidence(await session.resources.read(ref)),
        body,
      )
    )
      invalid();
    return;
  }
  const measurementsRef = await session.resources.publish(
    MANAGED_TOOL_MEASUREMENTS_KIND,
    bytes,
  );
  await authority.appendExecutionEvent(
    {
      operation: 'recordToolMeasurements',
      commandId: executionCallId,
      sessionKey: authority.sessionHeader.sessionKey,
      contentDigest: toolMeasurementCommitDigest(
        executionCallId,
        toolOutcomeRef,
        measurementsRef,
      ),
    },
    (sequence) => ({
      v: 1,
      sequence,
      eventId: `tool-measured:${executionCallId}`,
      sessionKey: authority.sessionHeader.sessionKey,
      kind: 'tool.measured',
      occurredAt: Date.now(),
      subject: {
        type: 'activation',
        scopeId: session.activation.activationId,
        activationId: session.activation.activationId,
        epoch: session.activation.epoch,
      },
      payload: { executionCallId, toolOutcomeRef, measurementsRef },
    }),
    {
      class: 'harness',
      activation: {
        activationId: session.activation.activationId,
        epoch: session.activation.epoch,
      },
    },
  );
}
