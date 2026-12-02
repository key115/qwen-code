/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { ChatRecord } from '../services/chatRecordingService.js';
import type { ManagedSession } from './managed-session-assembly.js';
import type { LocalManagedSessionAuthority } from './managed-session-authority.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';
import {
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionKey,
} from './managed-session-records.js';
import { readManagedMessageBody } from './managed-message-chunks.js';

// 【補足】このファイルの役割: マネージドセッションにおける「ツール呼び出しの実行診断
// （execution diagnostics）」を収集・永続化する。アシスタントメッセージに含まれる各ツール呼び出し
// （functionCall）について、許可判定（admission）・実行状態（execution）・結果配信（delivery）・
// 出力キャプチャ（capture）・対象ファイルやスキル情報を「観測（observation）」として記録し、
// メッセージのコミットごとに証跡（ManagedExecutionEvidence）JSON をリソースストアへ publish する。
// 主な利用箇所:
// - packages/cli/src/serve/hosted-harness-session/session-open.ts（enableManagedExecutionDiagnostics() で有効化）
// - packages/core/src/managed-runtime/managed-session-message-projection.ts / managed-hook-activation.ts
//   （getManagedExecutionDiagnostics(authority)?.message() でメッセージ単位の diagnosticsRef を得る）
// - packages/cli/src/serve/hosted-workspace-tool-turn.ts / hosted-runtime-recovery.ts（観測の更新）
// - packages/core/src/managed-runtime/http-managed-session-store.ts（parseManagedExecutionEvidence による検証）

// 【補足】証跡リソースの種類名とサイズ上限（64 KiB）。上限を超える場合は publish() で
// ファイルパスの削除 → 観測の末尾からの切り捨て、の順で縮小する。
// 以下の `as const` 配列は許容値の一覧で、`(typeof X)[number]` でユニオン型としても使われる。
export const EXECUTION_DIAGNOSTICS_KIND = 'managed-execution-diagnostics';
export const EXECUTION_DIAGNOSTICS_MAX_BYTES = 64 * 1024;
export const DIAGNOSTIC_ADMISSIONS = [
  'allowed',
  'denied',
  'invalid',
  'unknown',
] as const;
export const DIAGNOSTIC_EXECUTIONS = [
  'not_started',
  'running',
  'success',
  'error',
  'cancelled',
  'unknown',
] as const;
export const DIAGNOSTIC_DELIVERIES = [
  'pending',
  'complete',
  'partial',
  'unavailable',
  'unknown',
] as const;

// 【補足】ツール呼び出し 1 件の観測結果。
// - invocationId: セッションキー・メッセージ ID・序数から導出した決定的な ID（managedInvocationId()）
// - ordinal: アシスタントメッセージ内での functionCall の順番（0 始まり）
// - functionCallId / providerCallId / executionCallId / taskId: 各層での呼び出し ID（不明なら null）
// - toolKind: 組み込み / MCP / ホスト型 / 不明
// - file: read_file / write_file / edit ツールの対象パス（組み込みツールのみ）
// - skill: skill ツールで読み込まれたスキル（またはエクステンションコマンド）の情報（hosted のみ）
// 値が確定していない項目は 'unknown' や null で初期化され、後から観測で上書きされる。
export interface ManagedInvocationObservation {
  invocationId: string;
  assistantMessageId: string;
  ordinal: number;
  toolName: string;
  functionCallId: string | null;
  providerCallId: string | null;
  executionCallId: string | null;
  taskId: string | null;
  toolKind: 'builtin' | 'mcp' | 'hosted' | 'unknown';
  serverId: string | null;
  admission: (typeof DIAGNOSTIC_ADMISSIONS)[number];
  execution: (typeof DIAGNOSTIC_EXECUTIONS)[number];
  delivery: (typeof DIAGNOSTIC_DELIVERIES)[number];
  capture: 'complete' | 'partial' | 'unavailable' | 'unknown';
  file: {
    operation: 'read' | 'write' | 'edit';
    path: string | null;
    cwdRelative: string | null;
  } | null;
  skill: {
    resourceKind: 'skill' | 'extension_command';
    name: string;
    pin: string;
    origin: 'user' | 'model' | 'unknown';
    delivery: 'complete' | 'partial' | 'unknown';
  } | null;
}

// 【補足】永続化される証跡ドキュメント。
// - epochId / startEventId: 収集を開始した時点（エポック）の識別子。同一セッション内では一定。
// - sourceEventId: この証跡を添付したイベント（例 `message:<uuid>`）
// - coverageReasons: 証跡が不完全である理由（観測の省略、パス不明、収集開始前の履歴あり）
// - omittedObservationCount: サイズ上限のため省いた観測の件数
// `schemaVersion: 1` のようにリテラル型をフィールド型に使うと、値 1 以外を型レベルで禁止できる。
export interface ManagedExecutionEvidence {
  schemaVersion: 1;
  reducerVersion: 1;
  epochId: string;
  startEventId: string;
  sourceEventId: string;
  observations: ManagedInvocationObservation[];
  coverageReasons: string[];
  omittedObservationCount: number;
}

// 【補足】ツールの応答（functionResponse.response）から観測 fact をその場で更新する（破壊的変更）。
// - executionStatus が既知の値なら execution に反映
// - outputOmitted → delivery='unavailable'、outputTruncated → 'partial'、それ以外 → 'complete'
// - capture（ネストされたオブジェクト、または response 自体）の captureStatus / deliveryStatus /
//   previewTruncated を見て capture と delivery を補正
// - スキルの配信状態と全体の delivery の整合を取る
// 呼び出し元: このファイルの message()、packages/cli/src/serve/hosted-workspace-tool-turn.ts、
// packages/cli/src/serve/hosted-runtime-recovery.ts。
export function observeManagedToolResponse(
  fact: ManagedInvocationObservation,
  response?: Record<string, unknown>,
): void {
  const execution = response?.['executionStatus'];
  if (
    typeof execution === 'string' &&
    DIAGNOSTIC_EXECUTIONS.includes(
      execution as ManagedInvocationObservation['execution'],
    )
  )
    fact.execution = execution as ManagedInvocationObservation['execution'];
  fact.delivery =
    response?.['outputOmitted'] === true
      ? 'unavailable'
      : response?.['outputTruncated'] === true
        ? 'partial'
        : 'complete';
  const capture = response?.['capture'];
  const value =
    capture && typeof capture === 'object'
      ? (capture as Record<string, unknown>)
      : response;
  if (value) {
    const status = value['captureStatus'];
    if (
      status === 'complete' ||
      status === 'partial' ||
      status === 'unavailable'
    )
      fact.capture = status;
    if (value['deliveryStatus'] === 'blocked') fact.delivery = 'unavailable';
    if (value['previewTruncated'] === true && fact.delivery === 'complete')
      fact.delivery = 'partial';
  }
  if (fact.skill?.delivery === 'partial' && fact.delivery === 'complete')
    fact.delivery = 'partial';
  if (
    fact.skill &&
    fact.execution === 'success' &&
    fact.skill.delivery === 'unknown'
  )
    fact.skill.delivery = fact.delivery === 'complete' ? 'complete' : 'partial';
}

// 【補足】呼び出し ID の決定的な導出。ドメイン区切り文字列 'managed-tool-invocation/1' を
// 先頭に付けた JSON 配列を SHA-256 するので、同じ入力からは再起動後も同じ ID が得られる
// （復元 restore() で過去の観測と現在の呼び出しを突き合わせるのに使う）。
export function managedInvocationId(
  key: ManagedSessionKey,
  messageId: string,
  ordinal: number,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'managed-tool-invocation/1',
        key.tenantId,
        key.sessionId,
        messageId,
        ordinal,
      ]),
    )
    .digest('hex');
}

// 【補足】元のダイジェスト（original）と診断リソースのダイジェストを組み合わせたコミット用ダイジェスト。
// 診断参照付きでコミットするコマンドの contentDigest として使われ、本体と診断の両方を束縛する
// （managed-session-message-projection.ts、packages/cli/src/serve/hosted-workspace-tool-turn.ts）。
export function executionDiagnosticDigest(
  original: string,
  ref: ManagedSessionDurableRef,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify(['managed-execution-commit/1', original, ref.digest]),
    )
    .digest('hex');
}

function invalid(): never {
  throw new ManagedSessionRecordError('Invalid Managed execution diagnostics.');
}

// 【補足】診断に記録してよい（安全な）パスかを判定する: 絶対パスでない、バックスラッシュや
// URL スキームを含まない、`..` セグメントを含まない、制御文字（コードポイント 32 未満）を含まない。
// 公開面に絶対パスを漏らさないための制約。
export function isManagedDiagnosticPath(path: string): boolean {
  return (
    !path.startsWith('/') &&
    !path.includes('\\') &&
    !path.includes('://') &&
    !path.split('/').includes('..') &&
    ![...path].some((character) => character.codePointAt(0)! < 32)
  );
}

// 【補足】証跡バイト列を厳密に検証してパースする。サイズ、トップレベルのキー集合、各観測の
// キー集合と列挙値、file（組み込みの read_file/write_file/edit のみ、操作種別とツール名が一致、
// パスは isManagedDiagnosticPath を満たす）、skill（hosted の skill ツールのみ）を確認し、
// 不正なら ManagedSessionRecordError を投げる。publish() 直前の自己検査や、
// http-managed-session-store.ts / workspace-recovery-session.ts での受信検証に使われる。
export function parseManagedExecutionEvidence(
  bytes: Buffer,
): ManagedExecutionEvidence {
  if (bytes.length > EXECUTION_DIAGNOSTICS_MAX_BYTES) invalid();
  const value = JSON.parse(bytes.toString('utf8')) as ManagedExecutionEvidence;
  // 【補足】text(): 空でなく 4096 バイト以下で、孤立サロゲート（不正な UTF-16）を含まない文字列か判定。
  // nullable=true のときは null も許可する。
  const text = (v: unknown, nullable = false) =>
    (nullable && v === null) ||
    (typeof v === 'string' &&
      v.length > 0 &&
      Buffer.byteLength(v) <= 4096 &&
      !/[\ud800-\udfff]/u.test(v));
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !==
      'coverageReasons,epochId,observations,omittedObservationCount,reducerVersion,schemaVersion,sourceEventId,startEventId' ||
    value.schemaVersion !== 1 ||
    value.reducerVersion !== 1 ||
    !text(value.epochId) ||
    !text(value.startEventId) ||
    !text(value.sourceEventId) ||
    !Array.isArray(value.observations) ||
    !Array.isArray(value.coverageReasons) ||
    value.coverageReasons.length > 16 ||
    !value.coverageReasons.every((v) =>
      [
        'observations_omitted',
        'file_path_unavailable',
        'history_before_collection',
      ].includes(v),
    ) ||
    !Number.isSafeInteger(value.omittedObservationCount) ||
    value.omittedObservationCount < 0
  )
    invalid();
  for (const fact of value.observations) {
    if (
      !fact ||
      typeof fact !== 'object' ||
      Object.keys(fact).sort().join(',') !==
        'admission,assistantMessageId,capture,delivery,execution,executionCallId,file,functionCallId,invocationId,ordinal,providerCallId,serverId,skill,taskId,toolKind,toolName' ||
      !/^[0-9a-f]{64}$/.test(fact.invocationId) ||
      !text(fact.assistantMessageId) ||
      !Number.isSafeInteger(fact.ordinal) ||
      fact.ordinal < 0 ||
      !text(fact.toolName) ||
      ![
        'functionCallId',
        'providerCallId',
        'executionCallId',
        'taskId',
        'serverId',
      ].every((key) =>
        text(fact[key as keyof ManagedInvocationObservation], true),
      ) ||
      !DIAGNOSTIC_ADMISSIONS.includes(fact.admission) ||
      !DIAGNOSTIC_EXECUTIONS.includes(fact.execution) ||
      !DIAGNOSTIC_DELIVERIES.includes(fact.delivery) ||
      !['builtin', 'mcp', 'hosted', 'unknown'].includes(fact.toolKind) ||
      !['complete', 'partial', 'unavailable', 'unknown'].includes(fact.capture)
    )
      invalid();
    if (fact.file !== null) {
      const file = fact.file;
      if (
        fact.toolKind !== 'builtin' ||
        !['read_file', 'write_file', 'edit'].includes(fact.toolName) ||
        file.operation !==
          (fact.toolName === 'read_file'
            ? 'read'
            : fact.toolName === 'write_file'
              ? 'write'
              : 'edit') ||
        Object.keys(file).sort().join(',') !== 'cwdRelative,operation,path' ||
        !['read', 'write', 'edit'].includes(file.operation) ||
        !text(file.path, true) ||
        !text(file.cwdRelative, true) ||
        [file.path, file.cwdRelative].some(
          (path) => path !== null && !isManagedDiagnosticPath(path),
        )
      )
        invalid();
    }
    if (fact.skill !== null) {
      const skill = fact.skill;
      if (
        fact.toolKind !== 'hosted' ||
        fact.toolName !== 'skill' ||
        Object.keys(skill).sort().join(',') !==
          'delivery,name,origin,pin,resourceKind' ||
        !['skill', 'extension_command'].includes(skill.resourceKind) ||
        !text(skill.name) ||
        !text(skill.pin) ||
        !['user', 'model', 'unknown'].includes(skill.origin) ||
        !['complete', 'partial', 'unknown'].includes(skill.delivery)
      )
        invalid();
    }
  }
  return value;
}

// 【補足】セッションの Authority ごとに 1 つの収集器（collector）を保持する。WeakMap なので
// Authority オブジェクトが GC されれば対応する収集器も自動的に解放される（キーへの弱参照）。
// 収集器が無い（= 診断が有効化されていない）セッションでは get が undefined を返し、
// 呼び出し側は `?.` で何もしない。
const collectors = new WeakMap<
  LocalManagedSessionAuthority,
  ManagedExecutionDiagnostics
>();

export function getManagedExecutionDiagnostics(
  authority: LocalManagedSessionAuthority,
) {
  return collectors.get(authority);
}

// 【補足】セッションの診断収集を有効化する（冪等）。既存ジャーナルから状態を restore() してから
// 登録するので、再開されたセッションでも過去の観測を引き継げる。
// 呼び出し元: packages/cli/src/serve/hosted-harness-session/session-open.ts。
export async function enableManagedExecutionDiagnostics(
  session: ManagedSession,
): Promise<void> {
  if (collectors.has(session.authority)) return;
  const collector = new ManagedExecutionDiagnostics(
    session.authority,
    session.resources,
  );
  await collector.restore();
  collectors.set(session.authority, collector);
}

// 【補足】1 セッション分の診断収集器。主な状態:
// - epoch: 収集開始エポック（最初に publish したイベントで決まる）
// - calls: 直近のアシスタントメッセージに含まれるツール呼び出しの観測（functionCallId → 観測）
// - prepared: sourceEventId ごとに publish 済みの証跡（再試行時に同じ参照を返すためのキャッシュ、最大 256 件）
// - epochCommitted: エポック開始イベントがジャーナルにコミット済みか
// - historyBeforeCollection: 収集開始前にアシスタントメッセージが存在したか（証跡が不完全な理由になる）
// constructor の引数に `private readonly` を付けると、フィールド宣言と代入を同時に行う
// （TypeScript のパラメータプロパティ。Java ではフィールド宣言＋コンストラクタ内代入に相当）。
export class ManagedExecutionDiagnostics {
  private epoch:
    | Pick<ManagedExecutionEvidence, 'epochId' | 'startEventId'>
    | undefined;
  private readonly calls = new Map<string, ManagedInvocationObservation>();
  private readonly prepared = new Map<
    string,
    { digest: string; ref: ManagedSessionDurableRef }
  >();
  private epochCommitted = false;
  private historyBeforeCollection = false;

  constructor(
    private readonly authority: LocalManagedSessionAuthority,
    private readonly resources: ManagedSessionResourceStore,
  ) {}

  // 【補足】コミット済みジャーナルを先頭から走査し、収集器の状態を再構築する。
  // 1. diagnosticsRef の無いイベント: エポック開始前のアシスタントメッセージなら
  //    historyBeforeCollection を立てる
  // 2. diagnosticsRef のあるイベント: 証跡を読み込んで検証（種類・スキーマ・sourceEventId・
  //    エポックの一貫性）し、エポックを確定
  // 3. アシスタントメッセージなら本文を読み、requests() で呼び出し一覧を作り直す
  // 4. 証跡の観測のうち invocationId が一致するものについて、確定済みの値（null / 'unknown' /
  //    delivery の 'pending' 以外）を現在の呼び出しへ上書きする
  async restore(): Promise<void> {
    for (const event of this.authority.eventsInSequenceRange(
      1,
      this.authority.committedSequence,
    )) {
      const ref = event.payload['diagnosticsRef'] as
        | ManagedSessionDurableRef
        | undefined;
      if (!ref) {
        if (
          !this.epoch &&
          event.kind === 'message.committed' &&
          event.payload['role'] === 'assistant'
        )
          this.historyBeforeCollection = true;
        continue;
      }
      const evidence = parseManagedExecutionEvidence(
        await this.resources.read(ref),
      );
      if (
        ref.kind !== EXECUTION_DIAGNOSTICS_KIND ||
        ref.schemaVersion !== 1 ||
        evidence.sourceEventId !== event.eventId
      )
        invalid();
      if (
        this.epoch &&
        (this.epoch.epochId !== evidence.epochId ||
          this.epoch.startEventId !== evidence.startEventId)
      )
        invalid();
      this.epoch = evidence;
      this.epochCommitted = true;
      if (
        event.kind === 'message.committed' &&
        event.payload['role'] === 'assistant'
      ) {
        const record = JSON.parse(
          (
            await readManagedMessageBody(
              (r) => this.resources.read(r),
              event.payload[
                'contentRef'
              ] as unknown as ManagedSessionDurableRef,
            )
          ).toString('utf8'),
        ) as ChatRecord;
        this.requests(record);
      }
      for (const observation of evidence.observations) {
        const call = observation.functionCallId
          ? this.calls.get(observation.functionCallId)
          : undefined;
        if (call?.invocationId !== observation.invocationId) continue;
        for (const [field, value] of Object.entries(observation)) {
          if (
            value !== null &&
            value !== 'unknown' &&
            !(field === 'delivery' && value === 'pending')
          )
            Object.assign(call, { [field]: structuredClone(value) });
        }
      }
    }
  }

  // 【補足】呼び出し ID に対応する観測のコピー（structuredClone によるディープコピー）を返す。
  // 呼び出し側が勝手に変更しても収集器内部の状態は変わらない。
  observation(callId: string): ManagedInvocationObservation | undefined {
    const call = this.calls.get(callId);
    return call ? structuredClone(call) : undefined;
  }

  // 【補足】アシスタントメッセージの functionCall パートから、初期状態の観測を作り直す。
  // 以前の calls はクリアされる（直近のアシスタントメッセージの呼び出しだけを追跡する）。
  private requests(record: ChatRecord): ManagedInvocationObservation[] {
    this.calls.clear();
    const facts: ManagedInvocationObservation[] = [];
    for (const part of record.message?.parts ?? []) {
      if (!part.functionCall) continue;
      const call = part.functionCall;
      const fact: ManagedInvocationObservation = {
        invocationId: managedInvocationId(
          this.authority.sessionHeader.sessionKey,
          record.uuid,
          facts.length,
        ),
        assistantMessageId: record.uuid,
        ordinal: facts.length,
        toolName: call.name ?? 'unknown',
        functionCallId: call.id ?? null,
        providerCallId: null,
        executionCallId: null,
        taskId: null,
        toolKind: 'unknown',
        serverId: null,
        admission: 'unknown',
        execution: 'unknown',
        delivery: 'pending',
        capture: 'unknown',
        file: null,
        skill: null,
      };
      facts.push(fact);
      if (call.id) this.calls.set(call.id, fact);
    }
    return facts;
  }

  // 【補足】チャットレコード（assistant または tool_result）に添付する証跡を用意して参照を返す。
  // - 既にコミット済みのメッセージなら、そのイベントの diagnosticsRef をそのまま返す（冪等）
  // - assistant: 呼び出し一覧を作り直して記録
  // - tool_result: 呼び出し側から渡された observations か、functionResponse から観測を更新して記録
  // 呼び出し元: managed-session-message-projection.ts、managed-hook-activation.ts。
  async message(
    record: ChatRecord,
    observations?: readonly ManagedInvocationObservation[],
  ): Promise<ManagedSessionDurableRef | undefined> {
    if (!['assistant', 'tool_result'].includes(record.type)) return undefined;
    const committed = this.authority.committedEvent(`message:${record.uuid}`);
    if (committed) {
      return committed.payload['diagnosticsRef'] as
        | ManagedSessionDurableRef
        | undefined;
    }
    const facts =
      record.type === 'assistant'
        ? this.requests(record)
        : observations
          ? [...observations]
          : (record.message?.parts ?? []).flatMap((part) => {
              const fact = part.functionResponse?.id
                ? this.observation(part.functionResponse.id)
                : undefined;
              if (!fact) return [];
              observeManagedToolResponse(fact, part.functionResponse?.response);
              return [fact];
            });
    return this.publish(`message:${record.uuid}`, facts);
  }

  // 【補足】証跡を組み立てて publish する。手順:
  // 1. エポックが未コミットの場合、開始イベントがコミットされたか確認。コミットされておらず
  //    別のイベントでの publish なら、エポックを破棄して作り直す（未コミットの開始は無効）
  // 2. エポックが無ければ sourceEventId を開始点として新規作成
  // 3. 証跡を組み立て、ダイジェストを計算。同じ sourceEventId で以前 publish 済みなら、
  //    内容が同一であることを確認して同じ参照を返す（異なれば例外: 再実行で結果が変わった）
  // 4. 64 KiB を超える場合、末尾の観測からファイルパスを削除し、それでも超えれば観測自体を
  //    末尾から捨てる（coverageReasons に理由を追記）
  // 5. 自己検証（parseManagedExecutionEvidence）してから publish し、結果をキャッシュ
  async publish(
    sourceEventId: string,
    observations: readonly ManagedInvocationObservation[],
  ): Promise<ManagedSessionDurableRef> {
    if (this.epoch && !this.epochCommitted) {
      this.epochCommitted = this.authority.hasCommittedEvent(
        this.epoch.startEventId,
      );
      if (!this.epochCommitted && this.epoch.startEventId !== sourceEventId)
        this.epoch = undefined;
    }
    if (!this.epoch)
      this.epoch = {
        epochId: createHash('sha256')
          .update(
            JSON.stringify([
              'managed-execution-epoch/1',
              this.authority.sessionHeader.sessionKey,
              sourceEventId,
            ]),
          )
          .digest('hex'),
        startEventId: sourceEventId,
      };
    const evidence: ManagedExecutionEvidence = {
      schemaVersion: 1,
      reducerVersion: 1,
      ...this.epoch,
      sourceEventId,
      observations: structuredClone([...observations]),
      coverageReasons: this.historyBeforeCollection
        ? ['history_before_collection']
        : [],
      omittedObservationCount: 0,
    };
    if (
      evidence.observations.some(
        (observation) => observation.file?.path === null,
      )
    )
      evidence.coverageReasons.push('file_path_unavailable');
    const originalDigest = createHash('sha256')
      .update(JSON.stringify(evidence))
      .digest('hex');
    const previous = this.prepared.get(sourceEventId);
    if (previous) {
      if (previous.digest !== originalDigest)
        throw new ManagedSessionRecordError(
          'Execution diagnostics replay differs.',
        );
      return previous.ref;
    }
    const lengths = evidence.observations.map((fact) =>
      Buffer.byteLength(JSON.stringify(fact)),
    );
    let observationBytes = lengths.reduce((total, length) => total + length, 0);
    // 【補足】毎回全体を JSON 化せずにサイズを見積もる: 観測を空にした本体のサイズ +
    // 観測ごとのサイズ合計 + 配列要素間のカンマ数。
    const byteLength = () =>
      Buffer.byteLength(JSON.stringify({ ...evidence, observations: [] })) +
      observationBytes +
      Math.max(0, evidence.observations.length - 1);
    for (
      let index = evidence.observations.length - 1;
      index >= 0 && byteLength() > EXECUTION_DIAGNOSTICS_MAX_BYTES;
      index--
    ) {
      const observation = evidence.observations[index];
      if (!observation.file || observation.file.path === null) continue;
      observation.file.path = null;
      observation.file.cwdRelative = null;
      const length = Buffer.byteLength(JSON.stringify(observation));
      observationBytes += length - lengths[index];
      lengths[index] = length;
      if (!evidence.coverageReasons.includes('file_path_unavailable'))
        evidence.coverageReasons.push('file_path_unavailable');
    }
    while (
      byteLength() > EXECUTION_DIAGNOSTICS_MAX_BYTES &&
      evidence.observations.length
    ) {
      evidence.observations.pop();
      observationBytes -= lengths.pop()!;
      evidence.omittedObservationCount++;
      if (!evidence.coverageReasons.includes('observations_omitted'))
        evidence.coverageReasons.push('observations_omitted');
    }
    const bytes = Buffer.from(JSON.stringify(evidence));
    parseManagedExecutionEvidence(bytes);
    const ref = await this.resources.publish(EXECUTION_DIAGNOSTICS_KIND, bytes);
    this.prepared.set(sourceEventId, { digest: originalDigest, ref });
    // 【補足】Map は挿入順を保持するので、keys().next() は最も古いエントリ。256 件を超えたら古い順に捨てる。
    if (this.prepared.size > 256)
      this.prepared.delete(this.prepared.keys().next().value!);
    return ref;
  }
}
