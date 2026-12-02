/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isExtensionRunStart,
  isExtensionRunSuccessor,
  parseExtensionRun,
  type ExtensionRun,
  type ExtensionRunState,
} from './managed-extension-record.js';
import {
  assertManagedSessionDigest,
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  boundedString,
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// The `managed-schedule` and `managed-automation_run` record bodies,
// schema version 1 (H6 of #12827): a Schedule definition and its
// AutomationRuns, the durable occurrence ledger the scanner claims against
// (docs/design/2026-10-04-managed-automation.md, decisions 1, 2, 6 and 7).
// The shared fixtures in contracts/managed-automation-record-v1.fixtures.json
// pin both bodies, and ManagedExtensionRecords in
// packages/managed-agent-server replays the same cases.
//
// 日本語
// `managed-schedule` と `managed-automation_run` レコード本体のスキーマ版 1（#12827 の H6）: スケジュール定義と
// その AutomationRun 群。AutomationRun はスキャナーが発火の権利を取得（claim）する対象となる、
// 永続的な発生台帳（occurrence ledger）である
// （docs/design/2026-10-04-managed-automation.md の決定 1, 2, 6, 7）。
// 共有フィクスチャ contracts/managed-automation-record-v1.fixtures.json が両方の本体を固定しており、
// packages/managed-agent-server の ManagedExtensionRecords（Java 側）も同じケースを再生する。
//
// 【補足】このファイルの役割: 定期実行（cron スケジュール）機能のレコード形式の検証器（パーサー）と、
// 「あるレコード改訂の次に来てよい改訂か」を判定する後継ルール（successor rule）を提供する。
// 主な利用元: managed-extension-projection.ts（isScheduleStart / isScheduleSuccessor / isAutomationRunStart 等を
// 拡張レコード種別ごとの検証ルールとして登録）、managed-session-authority.ts、
// packages/cli/src/serve/hosted-automation-session.ts（スケジュールの作成・スキャン・実行）。
// TS と Java の両実装で同じ判定になるよう、検証は純粋に字句的（tz データベース等の環境依存なし）に作られている。

// 【補足】拡張レコードの種別名（kind フィールドの値）。

export const SCHEDULE_KIND = 'schedule';
export const AUTOMATION_RUN_KIND = 'automation_run';

/** The overlap policies a Schedule picks exactly one of (H6 decision 4). （スケジュールがちょうど 1 つ選ぶ重複実行ポリシー（H6 決定 4）） */
// 【補足】skip（既定）: 前回の実行が終端でなければ今回の発生を捨て、スキップとして記録する。
// queue_one: 最大 1 件だけ待機させる（実行中＋待機中があれば次はスキップ）。allow: 重複を許可（並行数クォータの範囲内）。
// （docs/design/2026-10-04-managed-automation.md の決定 4）
// Object.freeze + `as const` で実行時にも型上も変更不可のタプルにしている。
export const SCHEDULE_OVERLAP_POLICIES = Object.freeze([
  'skip',
  'queue_one',
  'allow',
] as const);
/** The catch-up policies; unbounded catch-up has no name here (decision 5). （取りこぼし分の追いつき実行ポリシー。無制限の追いつきはここに名前がない＝許可しない（決定 5）） */
// 【補足】none（既定）: 取りこぼしは記録のみで実行しない、latest: 最新の 1 回だけ、
// bounded: 新しい方から catchUpLimit 件まで（古い順に発火）。
export const SCHEDULE_CATCH_UP_POLICIES = Object.freeze([
  'none',
  'latest',
  'bounded',
] as const);
/** The two target modes, frozen into each run's intent (decision 6). （2 つの対象モード。各実行の意図（intent）に凍結される（決定 6）） */
// 【補足】persistent: 決まった 1 つのセッションで毎回実行、per_run: 実行ごとに新しいセッションを作る。
export const SCHEDULE_SESSION_MODES = Object.freeze([
  'persistent',
  'per_run',
] as const);

// 【補足】`(typeof 配列)[number]` で配列要素のユニオン型（例: 'skip' | 'queue_one' | 'allow'）を導出する。
// 値の一覧と型を一箇所で定義できる TS の定番イディオム。
export type ScheduleOverlapPolicy = (typeof SCHEDULE_OVERLAP_POLICIES)[number];
export type ScheduleCatchUpPolicy = (typeof SCHEDULE_CATCH_UP_POLICIES)[number];
export type ScheduleSessionMode = (typeof SCHEDULE_SESSION_MODES)[number];

/** The body of a `managed-schedule` schema version 1. （`managed-schedule` スキーマ版 1 の本体） */
// 【補足】ownerScopeId はスケジュールの所有範囲、goal は目的の説明文、run は拡張レコード共通の
// ライフサイクル（ExtensionRun。ここでは純粋に論理的な状態のみ）。
export interface Schedule {
  readonly kind: typeof SCHEDULE_KIND;
  readonly scheduleId: string;
  readonly ownerScopeId: string;
  readonly goal: string;
  /** A five-field schedule: minute hour day-of-month month day-of-week. （5 フィールドのスケジュール: 分 時 日 月 曜日） */
  readonly cron: string;
  /** The IANA timezone the cron fields read in. （cron フィールドを解釈する IANA タイムゾーン。例: Asia/Tokyo） */
  readonly timezone: string;
  /** The definition revision this record revision carries, from 1 up. （このレコード改訂が持つ定義の改訂番号。1 から増える） */
  readonly definitionRevision: number;
  /** The digest of the definition content at this revision. （この改訂時点の定義内容のダイジェスト） */
  readonly definitionDigest: string;
  /** The prompt resource revision the runs of this definition fire with. （この定義の実行が使うプロンプトリソースの版） */
  readonly promptRef: ManagedSessionDurableRef;
  readonly sessionMode: ScheduleSessionMode;
  /** The bound Session of a persistent schedule; else null. （persistent スケジュールの紐付け先セッション。それ以外は null） */
  readonly targetSessionId: string | null;
  readonly overlap: ScheduleOverlapPolicy;
  readonly catchUp: ScheduleCatchUpPolicy;
  /** The newest missed occurrences bounded catch-up fires; else null. （bounded の追いつき実行で発火させる、取りこぼした発生の新しい方からの件数。それ以外は null） */
  readonly catchUpLimit: number | null;
  readonly enabled: boolean;
  /**
   * The shell command the Runtime runs at each fire before any run is
   * claimed: silence skips the fire, output wakes the target Session with
   * the output attached, a failure is recorded and counted. Null for a
   * definition that fires every slot. See
   * docs/design/2026-10-22-managed-automation-gate.md.
   *
   * 日本語
   * 各発火時、実行を claim する前にランタイムが実行するシェルコマンド（ゲート）: 出力が無ければその発火をスキップし、
   * 出力があればその出力を添付して対象セッションを起こし、失敗は記録・計数される。すべての枠で発火する定義では null。
   * docs/design/2026-10-22-managed-automation-gate.md を参照。
   */
  readonly gate: string | null;
  readonly run: ExtensionRun;
}

/** The body of a `managed-automation_run` schema version 1. （`managed-automation_run` スキーマ版 1 の本体。スケジュールの 1 回分の実行） */
export interface AutomationRun {
  readonly kind: typeof AUTOMATION_RUN_KIND;
  readonly automationRunId: string;
  readonly scheduleId: string;
  /** The definition revision this run fired with; frozen at intent. （この実行が発火したときの定義の改訂番号。intent の時点で凍結される） */
  readonly definitionRevision: number;
  /**
   * `schedule:<slot>` for a timer occurrence (the UTC instant, seconds,
   * canonical), `manual:<commandId>` for a manual run. `webhook:<eventId>`
   * stays reserved until the webhook ingress slice lands and is refused.
   *
   * 日本語
   * タイマーによる発生は `schedule:<slot>`（UTC の時刻、秒単位、正規形）、手動実行は `manual:<commandId>`。
   * `webhook:<eventId>` は webhook 受信機能が入るまで予約されており、拒否される。
   * 【補足】同じ発生キーで 2 回実行しない（重複発火の防止）ための一意キーとして使われる。
   */
  readonly occurrenceKey: string;
  readonly sessionMode: ScheduleSessionMode;
  /** The frozen target of a persistent run; else null (decision 6). （persistent 実行の凍結された対象。それ以外は null（決定 6）） */
  readonly targetSessionId: string | null;
  /**
   * The published output of the gate probe that admitted this run, which
   * the dispatch reads so a replay never probes again; null for a run of a
   * definition without a gate. Fixed from the claim on.
   *
   * 日本語
   * この実行を許可したゲート確認の公開済み出力。ディスパッチがこれを読むので、再実行（replay）時にゲートを
   * 再度実行することはない。ゲートの無い定義の実行では null。claim 以降は固定される。
   */
  readonly gateOutputRef: ManagedSessionDurableRef | null;
  readonly run: ExtensionRun;
}

// 【補足】レコード本体が持つべきキーの完全な一覧（closed() で過不足を検証する）。
const SCHEDULE_KEYS = [
  'catchUp',
  'catchUpLimit',
  'cron',
  'definitionDigest',
  'definitionRevision',
  'enabled',
  'gate',
  'goal',
  'kind',
  'overlap',
  'ownerScopeId',
  'promptRef',
  'run',
  'scheduleId',
  'sessionMode',
  'targetSessionId',
  'timezone',
] as const;
/** The fields that no revision of a Schedule may change. （スケジュールのどの改訂でも変更してはならないフィールド） */
const SCHEDULE_FIXED_KEYS = ['kind', 'ownerScopeId', 'scheduleId'] as const;
const AUTOMATION_RUN_KEYS = [
  'automationRunId',
  'definitionRevision',
  'gateOutputRef',
  'kind',
  'occurrenceKey',
  'run',
  'scheduleId',
  'sessionMode',
  'targetSessionId',
] as const;
/** The fields that no revision of an AutomationRun may change. （AutomationRun のどの改訂でも変更してはならないフィールド。実質 run 以外すべて） */
const AUTOMATION_RUN_FIXED_KEYS = [
  'automationRunId',
  'definitionRevision',
  'gateOutputRef',
  'kind',
  'occurrenceKey',
  'scheduleId',
  'sessionMode',
  'targetSessionId',
] as const;

/** The longest gate command a definition may carry, in UTF-8 bytes. （定義が持てるゲートコマンドの最大長。UTF-8 のバイト数） */
export const SCHEDULE_GATE_MAX_BYTES = 2048;
const TERMINAL_RUN_STATES: readonly ExtensionRunState[] = [
  'settled',
  'failed',
  'cancelled',
];
/** The digit atoms each cron field accepts, with their value bounds. （各 cron フィールドが受け付ける数値要素とその値の範囲） */
// 【補足】曜日が 0〜7 なのは、一般的な cron の慣習で 0 と 7 の両方が日曜日を表すため。
// 以下の正規表現: CRON_PART は 1 要素に使える文字、CRON_DIGITS は数値、TIMEZONE は IANA 名の形
// （例: 'UTC', 'Asia/Tokyo', 'America/Argentina/Buenos_Aires'）、SLOT は 'YYYY-MM-DDTHH:MM:SSZ'。
// MAX_COUNT は Number.MAX_SAFE_INTEGER - 1（JS で正確に扱える整数の上限付近）。
const CRON_BOUNDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day-of-week', min: 0, max: 7 },
] as const;
const CRON_PART = /^[0-9*,/-]{1,64}$/;
const CRON_DIGITS = /^[0-9]{1,10}$/;
const TIMEZONE = /^[A-Za-z][A-Za-z0-9_+-]{0,63}(\/[A-Za-z0-9_+-]{1,64}){0,2}$/;
const SLOT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const MAX_COUNT = 9007199254740990;

// 【補足】戻り値型 `never` は「決して正常に戻らない（必ず例外を投げる）」ことを表す。これにより
// fail() の後の行では TS が型を絞り込んでくれる。
function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

// 【補足】値がプレーンなオブジェクト（プロトタイプ汚染等を避けるため Object.prototype か null のもの）で、
// キーがちょうど keys と一致する（余分も不足もない）ことを検証し、浅いコピーを返す。
function closed<Key extends string>(
  label: string,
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
    fail(`${label} must have exactly the keys ${keys.join(', ')}.`);
  return { ...value } as Record<Key, ManagedSessionJsonValue>;
}

function id(value: ManagedSessionJsonValue, label: string): string {
  return assertManagedSessionStableId(value, label);
}

function text(value: ManagedSessionJsonValue, label: string): string {
  return boundedString(value, label, MANAGED_SESSION_LIMITS.maxTextBytes);
}

/** A gate command: bounded text under its own, tighter cap. （ゲートコマンド: 専用のより厳しい上限を持つ長さ制限付きテキスト） */
function gate(value: ManagedSessionJsonValue): string {
  return boundedString(value, 'gate', SCHEDULE_GATE_MAX_BYTES);
}

// 【補足】以下は各フィールド型の検証ヘルパー: count（min〜MAX_COUNT の整数）、boolean、ref（永続参照、凍結して返す）、
// nullable（null ならそのまま、そうでなければ parse を適用）、oneOf（許可された文字列のいずれか）。
function count(
  value: ManagedSessionJsonValue,
  label: string,
  min: number,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > MAX_COUNT
  ) {
    fail(`${label} must be an integer from ${min} to ${MAX_COUNT}.`);
  }
  return value;
}

function boolean(value: ManagedSessionJsonValue, label: string): boolean {
  if (typeof value !== 'boolean') {
    fail(`${label} must be boolean.`);
  }
  return value;
}

function ref(value: ManagedSessionJsonValue, label: string) {
  return Object.freeze(assertManagedSessionDurableRef(value, label));
}

function nullable<T>(
  value: ManagedSessionJsonValue,
  parse: (value: ManagedSessionJsonValue) => T,
): T | null {
  return value === null ? null : parse(value);
}

function oneOf<T extends string>(
  value: ManagedSessionJsonValue,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail(`${label} must be one of: ${allowed.join(', ')}.`);
  }
  return value as T;
}

// 【補足】検証関数を「真偽値で答える判定関数」に変換する。レコード検証エラーは false に読み替え、
// それ以外の予期しない例外（プログラムのバグ等）はそのまま投げる。
function accepts(check: () => boolean): boolean {
  try {
    return check();
  } catch (error) {
    if (error instanceof ManagedSessionRecordError) return false;
    throw error;
  }
}

// 【補足】JSON 文字列化による構造比較（キー順が同じ前提の簡易比較）。
function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// One cron field: comma-separated atoms, each `*`, `*/n`, a digit value or
// a range `a-b`, any of them carrying a `/n` step. Values stay inside the
// field's bounds, steps are positive and a range never wraps — the same
// lexical checks both validators run, so no tz database is consulted here.
//
// 日本語
// cron の 1 フィールド: カンマ区切りの要素で、各要素は `*`、`*/n`、数値、範囲 `a-b` のいずれかで、
// どれも `/n` のステップを付けられる。値はフィールドの範囲内、ステップは正、範囲は折り返さない（a < b）—
// 両方の検証器（TS と Java）が実行するのと同じ字句チェックなので、ここでは tz データベースを参照しない。
// 【補足】例: minute フィールドの '*/15'、'0,30'、'9-17/2' は可。'17-9'（折り返し）、'5-5'、'*/0' は不可。
function cronField(
  field: string,
  name: string,
  min: number,
  max: number,
): void {
  for (const atom of field.split(',')) {
    const [base, stepText, ...rest] = atom.split('/');
    if (
      rest.length > 0 ||
      base === undefined ||
      base === '' ||
      !CRON_PART.test(atom)
    ) {
      fail(`cron ${name} field must use digit, range, list or step atoms.`);
    }
    if (stepText !== undefined) {
      if (!CRON_DIGITS.test(stepText)) {
        fail(`cron ${name} field must use digit, range, list or step atoms.`);
      }
      const step = Number(stepText);
      if (step < 1 || step > max) {
        fail(`cron ${name} field steps must stay within 1-${max}.`);
      }
    }
    if (base === '*') {
      continue;
    }
    const range = base.split('-');
    if (range.length > 2 || range.some((end) => !CRON_DIGITS.test(end))) {
      fail(`cron ${name} field must use digit, range, list or step atoms.`);
    }
    const [from, to] = range.map(Number);
    if (from === undefined || from < min || from > max) {
      fail(`cron ${name} field values must stay within ${min}-${max}.`);
    }
    if (to !== undefined) {
      if (to < min || to > max) {
        fail(`cron ${name} field values must stay within ${min}-${max}.`);
      }
      if (from >= to) {
        fail(`cron ${name} field ranges must not wrap.`);
      }
    }
  }
}

// 【補足】cron 式全体の検証: 半角スペース 1 つ区切りでちょうど 5 フィールド（連続スペース等は join し直した
// 文字列と一致しないため弾かれる）で、各フィールドが cronField の規則に合うこと。
function cron(value: ManagedSessionJsonValue): string {
  const expression = text(value, 'cron');
  const fields = expression.split(' ');
  if (expression !== fields.join(' ') || fields.length !== 5) {
    fail('cron must have exactly five fields.');
  }
  CRON_BOUNDS.forEach(({ name, min, max }, index) =>
    cronField(fields[index]!, name, min, max),
  );
  return expression;
}

// A timezone name is shape-checked only: host tz databases disagree about
// which names resolve, so resolving here would let the same bytes commit
// on one host and refuse on another. Resolution happens when the H6b
// admission and scanner evaluate the definition on a pinned database.
//
// 日本語
// タイムゾーン名は形だけを検査する: ホストの tz データベースはどの名前が解決できるかについて食い違うため、
// ここで解決すると同じバイト列があるホストではコミットされ、別のホストでは拒否されてしまう。
// 解決は、H6b の受付処理とスキャナーが固定されたデータベース上で定義を評価するときに行う。
function timezone(value: ManagedSessionJsonValue): string {
  const name = text(value, 'timezone');
  if (!TIMEZONE.test(name)) {
    fail('timezone must have the IANA timezone name form.');
  }
  return name;
}

/** A purely logical lifecycle: no execution, delivery or physical identity. （純粋に論理的なライフサイクル: 実行・配信・物理的な識別子を一切持たない） */
// 【補足】スケジュール定義自体は何も実行しないので、ExtensionRun の実行系フィールドがすべて null であることを要求する。
function logicalRun(value: unknown, label: string) {
  const run = parseExtensionRun(value, `${label}.run`);
  if (
    run.executionCallId !== null ||
    run.effectId !== null ||
    run.dispatchId !== null ||
    run.deliveryId !== null ||
    run.definition !== null ||
    run.execution !== null ||
    run.runtime !== null ||
    run.delivery !== null
  ) {
    fail(`${label} run must stay a purely logical lifecycle.`);
  }
  return run;
}

// 【補足】persistent モードのときだけ targetSessionId が非 null であることを確認する（per_run なら null 必須）。
// `(A) !== (B)` は真偽値の排他的論理和（XOR）で、「片方だけ真」を検出している。
function targetSession(
  sessionMode: ScheduleSessionMode,
  targetSessionId: string | null,
  label: string,
): void {
  if ((sessionMode === 'persistent') !== (targetSessionId !== null)) {
    fail(
      `${label} targetSessionId is frozen exactly for the persistent target mode.`,
    );
  }
}

// 【補足】Schedule レコードを検証して凍結済みオブジェクトとして返す（不正なら ManagedSessionRecordError）。
// フィールド間の整合性（persistent ⇔ targetSessionId、bounded ⇔ catchUpLimit）もここで検証する。
export function parseScheduleRecord(value: unknown): Schedule {
  const body = closed('Schedule', value, SCHEDULE_KEYS);
  if (body.kind !== SCHEDULE_KIND) {
    fail(`Schedule kind must be 'schedule' in schema version 1.`);
  }
  const run = logicalRun(body.run, 'Schedule');
  const sessionMode = oneOf(
    body.sessionMode,
    SCHEDULE_SESSION_MODES,
    'sessionMode',
  );
  const targetSessionId = nullable(body.targetSessionId, (each) =>
    id(each, 'targetSessionId'),
  );
  targetSession(sessionMode, targetSessionId, 'Schedule');
  const catchUp = oneOf(body.catchUp, SCHEDULE_CATCH_UP_POLICIES, 'catchUp');
  const catchUpLimit = nullable(body.catchUpLimit, (each) =>
    count(each, 'catchUpLimit', 1),
  );
  if ((catchUp === 'bounded') !== (catchUpLimit !== null)) {
    fail('Schedule catchUpLimit is set exactly for bounded catch-up.');
  }
  return Object.freeze({
    kind: SCHEDULE_KIND,
    scheduleId: id(body.scheduleId, 'scheduleId'),
    ownerScopeId: id(body.ownerScopeId, 'ownerScopeId'),
    goal: text(body.goal, 'goal'),
    cron: cron(body.cron),
    timezone: timezone(body.timezone),
    definitionRevision: count(body.definitionRevision, 'definitionRevision', 1),
    definitionDigest: assertManagedSessionDigest(
      body.definitionDigest,
      'definitionDigest',
    ),
    promptRef: ref(body.promptRef, 'promptRef'),
    sessionMode,
    targetSessionId,
    overlap: oneOf(body.overlap, SCHEDULE_OVERLAP_POLICIES, 'overlap'),
    catchUp,
    catchUpLimit,
    enabled: boolean(body.enabled, 'enabled'),
    gate: nullable(body.gate, gate),
    run,
  });
}

/**
 * Whether `value` may open a Schedule: its purely logical run opens. A
 * definition revision's fields are free to move later; its identity is
 * not.
 *
 * 日本語
 * `value` がスケジュールの最初の改訂になれるか: その純粋に論理的な run が開始状態であること。
 * 定義の改訂のフィールドは後で自由に変えられるが、識別子（ID）は変えられない。
 */
export function isScheduleStart(value: unknown): boolean {
  return accepts(() => {
    const record = parseScheduleRecord(value);
    return isExtensionRunStart(record.run);
  });
}

/**
 * Whether `next` may follow `previous` as a later revision of one
 * Schedule: its identity is fixed, its run moves forward, its definition
 * revision advances by exactly one with each new record revision —
 * append-only, as the AgentDefinition contract is — and once the run is
 * terminal the definition is frozen for good.
 *
 * 日本語
 * `next` が同じスケジュールの後続改訂として `previous` の次に来てよいか: 識別子は固定、run は前に進み、
 * 定義の改訂番号はレコード改訂ごとにちょうど 1 ずつ増える — AgentDefinition の契約と同様に追記のみ —
 * そして run が終端状態になったら、定義は永久に凍結される。
 * 【補足】実装上、終端後は「run 以外が完全に同一」を要求するが、同時に definitionRevision が +1 であることも
 * 要求しているため、終端状態の改訂の後には後続改訂が事実上存在できない（＝完全に凍結）。
 */
export function isScheduleSuccessor(previous: unknown, next: unknown): boolean {
  return accepts(() => {
    const before = parseScheduleRecord(previous);
    const after = parseScheduleRecord(next);
    if (
      SCHEDULE_FIXED_KEYS.some((key) => !same(before[key], after[key])) ||
      !isExtensionRunSuccessor(before.run, after.run) ||
      after.definitionRevision !== before.definitionRevision + 1
    ) {
      return false;
    }
    if (TERMINAL_RUN_STATES.includes(before.run.state)) {
      return same({ ...before, run: null }, { ...after, run: null });
    }
    return true;
  });
}

// 【補足】発生キーの検証: 'schedule:<UTC 秒精度の正規形時刻>' か 'manual:<commandId>' のみ許可。
// schedule は Date で解釈して toISOString() と比較することで、'2026-02-30T...' のような存在しない日付や
// 非正規形を弾く（toISOString はミリ秒 .000 を含むので末尾を補って比較している）。webhook は予約済みで拒否。
function occurrenceKey(value: ManagedSessionJsonValue): string {
  const key = text(value, 'occurrenceKey');
  const separator = key.indexOf(':');
  const kind = separator < 0 ? '' : key.slice(0, separator);
  const valuePart = separator < 0 ? '' : key.slice(separator + 1);
  if (kind === 'schedule') {
    const parsed = Number.isNaN(Date.parse(valuePart))
      ? null
      : new Date(valuePart);
    if (
      !SLOT.test(valuePart) ||
      parsed === null ||
      parsed.toISOString() !== `${valuePart.slice(0, 19)}.000Z`
    ) {
      fail(
        'AutomationRun occurrenceKey slot must be a canonical UTC instant to the second.',
      );
    }
    return key;
  }
  if (kind === 'manual') {
    id(valuePart, 'occurrenceKey commandId');
    return key;
  }
  if (kind === 'webhook') {
    fail(
      'AutomationRun webhook occurrences are reserved until their slice lands.',
    );
  }
  fail(
    'AutomationRun occurrenceKey must be schedule:<slot> or manual:<commandId>.',
  );
}

// 【補足】AutomationRun レコードを検証して凍結済みオブジェクトとして返す。
export function parseAutomationRunRecord(value: unknown): AutomationRun {
  const body = closed('AutomationRun', value, AUTOMATION_RUN_KEYS);
  if (body.kind !== AUTOMATION_RUN_KIND) {
    fail(`AutomationRun kind must be 'automation_run' in schema version 1.`);
  }
  const run = parseExtensionRun(body.run, 'AutomationRun.run');
  // One occurrence, claimed under one durable dispatch: the scanner is no
  // tool call of this Session, the run names its effect only when the
  // dispatch has one, and it never carries its own definition pin — the
  // definition it fired with freezes on the body.
  // 1 つの発生は 1 つの永続的なディスパッチの下で claim される: スキャナーはこのセッションのツール呼び出しではなく
  // （executionCallId は null）、run は効果（effect）を、ディスパッチがそれを持つ場合にのみ名指しし、
  // 自身の定義ピンを決して持たない — 発火に使った定義（definitionRevision）は本体側に凍結される。
  if (
    run.executionCallId !== null ||
    run.dispatchId === null ||
    run.definition !== null
  ) {
    fail(
      'AutomationRun run must name its dispatch, no call and no definition.',
    );
  }
  // The delivery of a settled run reconciles on Channel rules, but the
  // run's model work is never retried for it (decision 7): a delivery
  // line beyond its plan exists only after the run ended.
  // 決着した実行の配信はチャネルのルールに従って調整（reconcile）されるが、そのために実行のモデル処理が
  // 再試行されることは決してない（決定 7）: 計画（planned）を超えた配信の行は、実行が終わった後にしか存在しない。
  if (
    run.delivery !== null &&
    run.delivery.state !== 'planned' &&
    !TERMINAL_RUN_STATES.includes(run.state)
  ) {
    fail('AutomationRun delivery moves past its plan only once the run ended.');
  }
  const sessionMode = oneOf(
    body.sessionMode,
    SCHEDULE_SESSION_MODES,
    'sessionMode',
  );
  const targetSessionId = nullable(body.targetSessionId, (each) =>
    id(each, 'targetSessionId'),
  );
  targetSession(sessionMode, targetSessionId, 'AutomationRun');
  return Object.freeze({
    kind: AUTOMATION_RUN_KIND,
    automationRunId: id(body.automationRunId, 'automationRunId'),
    scheduleId: id(body.scheduleId, 'scheduleId'),
    definitionRevision: count(body.definitionRevision, 'definitionRevision', 1),
    occurrenceKey: occurrenceKey(body.occurrenceKey),
    sessionMode,
    targetSessionId,
    gateOutputRef: nullable(body.gateOutputRef, (each) =>
      ref(each, 'gateOutputRef'),
    ),
    run,
  });
}

/** Whether `value` may open an AutomationRun: its run opens. （`value` が AutomationRun の最初の改訂になれるか: run が開始状態であること） */
export function isAutomationRunStart(value: unknown): boolean {
  return accepts(() => {
    const record = parseAutomationRunRecord(value);
    return isExtensionRunStart(record.run);
  });
}

/**
 * Whether `next` may follow `previous` as a later revision of one
 * AutomationRun: the occurrence identity, the pinned definition revision
 * and the frozen target never change, so only its run moves, under the
 * shared block's rules — a run that ended changes only its delivery,
 * which reconciles and never re-fires the model.
 *
 * 日本語
 * `next` が同じ AutomationRun の後続改訂として `previous` の次に来てよいか: 発生の識別子、固定された定義の改訂番号、
 * 凍結された対象は決して変わらないので、動くのは run だけで、それは共通ブロック（ExtensionRun）のルールに従う —
 * 終わった実行が変えられるのは配信だけであり、それは調整されるのみでモデルを再発火させることはない。
 */
export function isAutomationRunSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  return accepts(() => {
    const before = parseAutomationRunRecord(previous);
    const after = parseAutomationRunRecord(next);
    return (
      AUTOMATION_RUN_FIXED_KEYS.every((key) => same(before[key], after[key])) &&
      isExtensionRunSuccessor(before.run, after.run)
    );
  });
}
