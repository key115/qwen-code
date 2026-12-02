/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import {
  CRON_GATE_OUTPUT_CAP_BYTES,
  buildGatedFirePrompt,
  gateCommandError,
} from '../services/cron-gate.js';
import {
  AUTOMATION_RUN_KIND,
  SCHEDULE_CATCH_UP_POLICIES,
  SCHEDULE_GATE_MAX_BYTES,
  SCHEDULE_KIND,
  SCHEDULE_OVERLAP_POLICIES,
  SCHEDULE_SESSION_MODES,
  parseAutomationRunRecord,
  parseScheduleRecord,
  type AutomationRun,
  type Schedule,
  type ScheduleCatchUpPolicy,
  type ScheduleOverlapPolicy,
  type ScheduleSessionMode,
} from './managed-automation-record.js';
import type { ExtensionRun } from './managed-extension-record.js';
import {
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';

// H6b/H6c of #12827: the pure construction side of the automation runtime
// — the identities the control plane and the Harness derive alike, the
// definition digest, the input envelope, the turn text, and every revision
// body the automation funnel commits. Writers go through the verb funnel
// (packages/cli/src/serve/hosted-automation-session.ts), which serializes
// these builders onto `commitExtensionRecord`. See
// docs/design/2026-10-07-managed-automation-runtime.md.
//
// 日本語
// #12827 の H6b/H6c: 自動実行（automation）ランタイムのうち、純粋な（副作用のない）組み立て側。
// コントロールプレーンとハーネスが同じように導出する識別子、定義のダイジェスト、入力エンベロープ、ターンのテキスト、
// そして自動実行の窓口（funnel）がコミットするすべての改訂本体を作る。書き込みは動詞ごとの窓口
// （packages/cli/src/serve/hosted-automation-session.ts）を経由し、そこでこれらのビルダーが
// `commitExtensionRecord` へ直列化される。docs/design/2026-10-07-managed-automation-runtime.md を参照。
//
// 【補足】このファイルの役割: スケジュール定義（AutomationDefinition）の検証、Schedule / AutomationRun レコードの
// 各改訂（開始・改訂・退役 / claim・dispatch・決着）の本体生成、実行時にモデルへ渡すターンテキストの生成を行う。
// レコード形式そのものの検証は managed-automation-record.ts に委ねる。
// 主な利用元: packages/cli/src/serve/hosted-automation-session.ts、hosted-cron-session.ts、
// hosted-harness-session/automation-routes.ts・wake-scheduler.ts・wake-recovery.ts。
// レコードの状態遷移（AutomationRun）: claim（admitted / intent）→ dispatch（running / dispatch_started）
// → settle（settled / failed / cancelled）または failedUnknown（failed / outcome_unknown）。

/**
 * A definition's gate the shell checks refuse. The Harness answers it before
 * anything commits, so the control plane releases the caller's idempotency
 * key instead of burning it on a request it could not accept.
 *
 * 日本語
 * シェルのチェックが拒否する、定義のゲート（の不正）。ハーネスは何かをコミットする前にこれを返すので、
 * コントロールプレーンは受け付けられなかった要求で呼び出し側の冪等キー（idempotency key）を消費せず、解放できる。
 * 【補足】ManagedSessionRecordError のサブクラスにすることで、通常の定義エラーと区別しつつ同じ扱いもできる。
 */
export class AutomationGateInvalidError extends ManagedSessionRecordError {
  constructor(message: string) {
    super(message);
    this.name = 'AutomationGateInvalidError';
  }
}

// 【補足】自動実行定義の各種上限値。
export const MANAGED_AUTOMATION_LIMITS = Object.freeze({
  /** The raw prompt bound; the real budget is the final input's. （生のプロンプトの上限。実際の予算は最終的な入力の大きさで決まる） */
  maxPromptBytes: 64 * 1024,
  /** The largest instant `Date` can render; `firedAt` beyond it unwedges no run. （`Date` が表現できる最大の時刻。これを超える `firedAt` は詰まった実行を解消しない） */
  maxFiredAtMs: 8_640_000_000_000_000,
  /**
   * The bound of the wrapped execution input, matching the inline
   * resource bound of the hosted Session store (`http-managed-session-store.ts`'s
   * `maxInlineResourceBytes`). A definition whose worst-case input envelope
   * exceeds it fires into an unpublishable resource and strands the run, so
   * it is refused at admission instead.
   *
   * 日本語
   * ラップ後の実行入力の上限。ホスト側セッションストアのインラインリソース上限
   * （`http-managed-session-store.ts` の `maxInlineResourceBytes`）と一致させている。最悪ケースの入力エンベロープが
   * これを超える定義は、公開できないリソースに向けて発火し、実行が立ち往生してしまうので、受付時点で拒否する。
   */
  maxInputBytes: 64 * 1024,
  maxGoalBytes: 4096,
  /**
   * The declared cron bound the control plane's mirror column carries
   * (V57 `cron VARCHAR(400)`) and the public contract publishes
   * (`maxLength: 400`): a longer cron would commit a definition the
   * mirror can never hold, so it is refused at admission.
   *
   * 日本語
   * コントロールプレーンのミラー列（V57 `cron VARCHAR(400)`）と公開契約（`maxLength: 400`）が宣言する cron の上限。
   * それより長い cron は、ミラーが決して保持できない定義をコミットしてしまうので、受付時点で拒否する。
   */
  maxCronBytes: 400,
  maxDefinitionsPerSession: 32,
} as const);

/** The `source` of every automation input, as the wake scheduler admits it. （すべての自動実行入力の `source`。wake スケジューラはこの値で受け付ける） */
export const AUTOMATION_INPUT_SOURCE = 'automation';

// 【補足】自動実行で使うセッションリソースの種別名（prompt: 定義のプロンプト、input: 実行ごとの入力エンベロープ）。
export const AUTOMATION_RESOURCE_KINDS = Object.freeze({
  prompt: 'managed-automation-prompt',
  input: 'managed-input',
  /** The stdout of the gate probe that admitted a run, read by its dispatch. （実行を許可したゲート確認の stdout。その実行のディスパッチが読む） */
  gateOutput: 'managed-automation-gate-output',
} as const);

// 【補足】実行のきっかけ: scheduled（定刻）、manual（手動）、catch_up（取りこぼしの追いつき）。
export const AUTOMATION_RUN_TRIGGERS = Object.freeze([
  'scheduled',
  'manual',
  'catch_up',
] as const);
export type AutomationRunTrigger = (typeof AUTOMATION_RUN_TRIGGERS)[number];

/** Model-facing control sentence, the Legacy scheduled-run wording. （モデル向けの制御文。従来（Legacy）の定期実行と同じ文言） */
// 【補足】モデルに「これは定期実行である。指示を今すぐ実行し、明示されない限りスケジュールを作成・変更しないこと」と伝え、
// 定期実行の中で新たな定期実行を作ってしまう暴走を防ぐ。
export const AUTOMATION_RUN_INSTRUCTION =
  'This is a scheduled task run. Execute the instructions below now. Do not create or modify a schedule unless the instructions explicitly ask you to.';

// 【補足】SEPARATOR: ハッシュ入力の区切り（NUL。値に含まれないことを assertNoSeparator で保証し、
// 'a'+'bc' と 'ab'+'c' が同じハッシュにならないようにする）。RUN_ID_PREFIX / INPUT_SUFFIX: ID の接頭辞・接尾辞。
const SEPARATOR = '\u0000';
const RUN_ID_PREFIX = 'arun_';
const INPUT_SUFFIX = ':input';

function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

// 【補足】文字列配列を NUL 区切りで連結して SHA-256（16 進）を返す。
function sha256(parts: readonly string[]): string {
  return createHash('sha256')
    .update(parts.join(SEPARATOR), 'utf8')
    .digest('hex');
}

function assertNoSeparator(value: string, label: string): string {
  if (value.length === 0 || value.includes(SEPARATOR)) {
    fail(`${label} must be non-empty and hold no NUL.`);
  }
  return value;
}

/**
 * The run identity of one occurrence of one definition: derived, so two
 * claimants collide on the record key (decision 2). The Java scanner
 * derives the same value (`ManagedAutomationService.automationRunId`).
 *
 * 日本語
 * ある定義の 1 回の発生に対する実行 ID: 導出値なので、2 つの claim 主体はレコードキーで衝突する（決定 2）。
 * Java のスキャナーも同じ値を導出する（`ManagedAutomationService.automationRunId`）。
 * 【補足】同じ scheduleId と occurrenceKey からは常に同じ ID になるため、複数のスキャナーが同じ発生を
 * 同時に claim しようとしてもレコードの作成で片方しか成功せず、二重実行が防がれる。
 */
export function automationRunId(
  scheduleId: string,
  occurrenceKey: string,
): string {
  return `${RUN_ID_PREFIX}${sha256([
    assertNoSeparator(scheduleId, 'scheduleId'),
    assertNoSeparator(occurrenceKey, 'occurrenceKey'),
  ])}`;
}

/** The input (and turn) of a run: one per run, derived from its id. （実行の入力（およびターン）: 実行ごとに 1 つで、実行 ID から導出される） */
export function automationInputId(runId: string): string {
  return `${runId}${INPUT_SUFFIX}`;
}

/** The run an automation input belongs to, or undefined for other inputs. （自動実行入力が属する実行 ID。それ以外の入力なら undefined） */
export function automationRunIdOfInput(inputId: string): string | undefined {
  return inputId.startsWith(RUN_ID_PREFIX) && inputId.endsWith(INPUT_SUFFIX)
    ? inputId.slice(0, -INPUT_SUFFIX.length)
    : undefined;
}

/** The definition fields a request carries, before they are pinned. （固定（pin）される前の、要求が運ぶ定義フィールド） */
// 【補足】API 要求で渡される「人間が書く」形の定義。prompt は本文そのもの（レコードでは promptRef で参照される）。
export interface AutomationDefinition {
  readonly goal: string;
  readonly cron: string;
  readonly timezone: string;
  readonly prompt: string;
  readonly sessionMode: ScheduleSessionMode;
  readonly overlap: ScheduleOverlapPolicy;
  readonly catchUp: ScheduleCatchUpPolicy;
  readonly catchUpLimit: number | null;
  readonly enabled: boolean;
  /** The gate command, or null for a definition that fires every slot. （ゲートコマンド。すべての枠で発火する定義なら null） */
  readonly gate: string | null;
}

// 【補足】プレーンな JSON オブジェクト（プロトタイプが Object.prototype）であることを確認する。
function plainObject(value: unknown, label: string): Record<string, unknown> {
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    fail(`${label} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail(`${label} must be one of: ${allowed.join(', ')}.`);
  }
  return value as T;
}

/**
 * A definition as a request carries it. Every contract rule (cron grammar,
 * timezone shape, goal bound, the catch-up limit pairing) is applied by
 * building the record body it would pin and parsing it; the prompt bound is
 * this module's own.
 *
 * 日本語
 * 要求が運ぶ形の定義を検証する。契約上のすべてのルール（cron の文法、タイムゾーンの形、goal の上限、
 * catch-up の上限値との組み合わせ）は、その定義が固定するレコード本体を組み立てて解析することで適用する。
 * プロンプトの上限はこのモジュール独自のもの。
 * 【補足】defaults には既存（コミット済み）の定義を渡し、更新要求で省略されたフィールドを補う
 * （部分更新＝PATCH 的な動作）。新規作成時は空で、各既定値（catchUp='none'、sessionMode='persistent'、
 * overlap='skip'、enabled=true、gate=null）が使われる。`Partial<T>` は T の全プロパティを省略可能にした型。
 * 処理の流れ: 未知のフィールド拒否 → prompt / goal / catchUp / gate の検証 → 定義の組み立て →
 * goal・cron のバイト長検証 → ダミー ID でレコード本体を作って parseScheduleRecord で契約検証 →
 * 最悪ケースの入力サイズが上限内か検証（ゲートが原因なら AutomationGateInvalidError）。
 */
export function assertAutomationDefinition(
  value: unknown,
  defaults: Partial<AutomationDefinition> = {},
): AutomationDefinition {
  const record = plainObject(value, 'Automation definition');
  const known = [
    'goal',
    'cron',
    'timezone',
    'prompt',
    'sessionMode',
    'overlap',
    'catchUp',
    'catchUpLimit',
    'enabled',
    'gate',
  ];
  for (const key of Object.keys(record)) {
    if (!known.includes(key)) {
      fail(`Automation definition has an unknown field ${key}.`);
    }
  }
  const prompt = record['prompt'] ?? defaults.prompt;
  if (typeof prompt !== 'string' || prompt.length === 0) {
    fail('Automation definition prompt must be non-empty text.');
  }
  const goal = record['goal'] ?? defaults.goal;
  if (typeof goal !== 'string') {
    fail('Automation definition goal must be non-empty text.');
  }
  if (
    Buffer.byteLength(prompt, 'utf8') > MANAGED_AUTOMATION_LIMITS.maxPromptBytes
  ) {
    fail(
      `Automation definition prompt exceeds ${MANAGED_AUTOMATION_LIMITS.maxPromptBytes} UTF-8 bytes.`,
    );
  }
  const catchUp = oneOf(
    record['catchUp'] ?? defaults.catchUp ?? 'none',
    SCHEDULE_CATCH_UP_POLICIES,
    'Automation definition catchUp',
  );
  // A named gate (even null) is taken as given; an unnamed one keeps the
  // committed definition's. The shape rule is the scheduled-task gate's:
  // a non-empty command within the cap, with no part backgrounded.
  // 明示されたゲート（null も含む）はそのまま採用し、指定されていなければコミット済み定義のものを引き継ぐ。
  // 形のルールは定期タスク（scheduled-task）のゲートと同じ: 上限内の空でないコマンドで、どの部分もバックグラウンド実行しないこと。
  // 【補足】`'gate' in record` はキーの存在確認。値が null でも「明示された」とみなすため `??` ではなく in を使っている。
  const gateValue = 'gate' in record ? record['gate'] : (defaults.gate ?? null);
  let gate: string | null = null;
  if (gateValue !== null) {
    const gateError = gateCommandError(gateValue);
    if (gateError !== null) {
      throw new AutomationGateInvalidError(
        `Automation definition gate ${gateError}.`,
      );
    }
    // The record bounds a gate in UTF-8 bytes, as the Server does; the
    // shared check counts characters, which a multi-byte gate can stay
    // under while the record refuses it.
    // レコードはサーバー（Java）と同じくゲートを UTF-8 バイト数で制限するが、共通チェック（gateCommandError）は
    // 文字数で数えるため、マルチバイト文字のゲートはそちらを通過してもレコードで拒否され得る。（そのためここでも確認する）
    if (
      Buffer.byteLength((gateValue as string).trim(), 'utf8') >
      SCHEDULE_GATE_MAX_BYTES
    ) {
      throw new AutomationGateInvalidError(
        `Automation definition gate must be at most ${SCHEDULE_GATE_MAX_BYTES} UTF-8 bytes.`,
      );
    }
    gate = (gateValue as string).trim();
  }
  const definition: AutomationDefinition = {
    goal,
    cron: (record['cron'] ?? defaults.cron) as string,
    timezone: (record['timezone'] ?? defaults.timezone) as string,
    prompt,
    sessionMode: oneOf(
      record['sessionMode'] ?? defaults.sessionMode ?? 'persistent',
      SCHEDULE_SESSION_MODES,
      'Automation definition sessionMode',
    ),
    overlap: oneOf(
      record['overlap'] ?? defaults.overlap ?? 'skip',
      SCHEDULE_OVERLAP_POLICIES,
      'Automation definition overlap',
    ),
    catchUp,
    // A named limit (even null) is taken as given; an unnamed one follows
    // the policy: kept while catch-up stays bounded, cleared otherwise, so
    // a revision back to none or latest needs no explicit null.
    // 明示された上限（null も含む）はそのまま採用し、指定されていなければポリシーに従う: catch-up が bounded のままなら
    // 引き継ぎ、それ以外ならクリアする。そのため none や latest へ戻す改訂で明示的に null を送る必要はない。
    catchUpLimit: ('catchUpLimit' in record
      ? record['catchUpLimit']
      : catchUp === 'bounded'
        ? (defaults.catchUpLimit ?? null)
        : null) as number | null,
    enabled: (record['enabled'] ?? defaults.enabled ?? true) as boolean,
    gate,
  };
  if (
    Buffer.byteLength(definition.goal, 'utf8') >
    MANAGED_AUTOMATION_LIMITS.maxGoalBytes
  ) {
    fail(
      `Automation definition goal exceeds ${MANAGED_AUTOMATION_LIMITS.maxGoalBytes} UTF-8 bytes.`,
    );
  }
  if (
    typeof definition.cron === 'string' &&
    Buffer.byteLength(definition.cron, 'utf8') >
      MANAGED_AUTOMATION_LIMITS.maxCronBytes
  ) {
    fail(
      `Automation definition cron exceeds ${MANAGED_AUTOMATION_LIMITS.maxCronBytes} UTF-8 bytes.`,
    );
  }
  // The contract validators decide the rest; a placeholder prompt
  // reference and identity make a body that only the definition can fail.
  // 残りは契約の検証器が判定する: プロンプト参照と識別子をダミー値にすることで、定義の内容だけが失敗原因になり得る本体を作る。
  parseScheduleRecord(
    scheduleOpenBody({
      scheduleId: 'asch_probe',
      ownerScopeId: 'probe',
      targetSessionId: 'probe',
      definition,
      promptRef: PROBE_REF,
      definitionDigest: '0'.repeat(64),
    }),
  );
  if (
    automationInputBudgetBytes(definition) >
    MANAGED_AUTOMATION_LIMITS.maxInputBytes
  ) {
    const message = `Automation definition's final execution input would exceed ${MANAGED_AUTOMATION_LIMITS.maxInputBytes} bytes once wrapped; shorten the prompt.`;
    // A prompt that fits without the gate's output block is refused because
    // of the gate: a gate refusal, answered before anything commits.
    // ゲートの出力ブロックが無ければ収まるプロンプトは、ゲートのせいで拒否されたことになる:
    // 何かをコミットする前に返す、ゲートの拒否として扱う。
    if (
      definition.gate !== null &&
      automationInputBudgetBytes({ ...definition, gate: null }) <=
        MANAGED_AUTOMATION_LIMITS.maxInputBytes
    ) {
      throw new AutomationGateInvalidError(
        `${message} A gate reserves room for its output, so a gated definition's prompt must be about 32 KiB shorter.`,
      );
    }
    fail(message);
  }
  return Object.freeze(definition);
}

// 【補足】定義検証用のダミーのプロンプト参照（実在しないリソース）。
const PROBE_REF: ManagedSessionDurableRef = Object.freeze({
  resourceId: 'probe',
  kind: AUTOMATION_RESOURCE_KINDS.prompt,
  schemaVersion: 1,
  byteLength: 1,
  digest: '0'.repeat(64),
});

/**
 * The digest of a definition's content at a revision: the pinned fields
 * and the prompt's bytes, in one fixed key order. An unchanged definition
 * resubmitted under a new key digests the same, so it appends nothing.
 *
 * 日本語
 * ある改訂時点での定義内容のダイジェスト: 固定されるフィールドとプロンプトのバイト列を、固定のキー順で並べたもの。
 * 変更のない定義を新しい冪等キーで再送しても同じダイジェストになるので、何も追記されない。
 */
export function automationDefinitionDigest(
  definition: AutomationDefinition,
): string {
  const promptDigest = createHash('sha256')
    .update(definition.prompt, 'utf8')
    .digest('hex');
  return createHash('sha256')
    .update(
      JSON.stringify([
        definition.goal,
        definition.cron,
        definition.timezone,
        promptDigest,
        definition.sessionMode,
        definition.overlap,
        definition.catchUp,
        definition.catchUpLimit,
        definition.enabled,
        // A gate joins the pre-image only when set: an ungated definition
        // digests exactly as the pinned pre-image without one.
        // ゲートは設定されているときだけハッシュ入力に加わる: ゲートの無い定義は、ゲート導入前に固定された
        // ハッシュ入力とまったく同じダイジェストになる（後方互換性の維持）。
        ...(definition.gate === null ? [] : [definition.gate]),
      ]),
      'utf8',
    )
    .digest('hex');
}

// 【補足】実行系のフィールドがすべて null の「論理的な」ライフサイクル（Schedule レコード用）を作る。
function logicalRun(state: ExtensionRun['state']): ExtensionRun {
  return Object.freeze({
    state,
    reason: null,
    definition: null,
    executionCallId: null,
    effectId: null,
    dispatchId: null,
    deliveryId: null,
    execution: null,
    runtime: null,
    delivery: null,
  });
}

// 【補足】定義から Schedule レコードの可変フィールド部分を作る（開始・改訂の両方で共用）。
function scheduleFields(
  definition: AutomationDefinition,
  promptRef: ManagedSessionDurableRef,
  definitionDigest: string,
) {
  return {
    goal: definition.goal,
    cron: definition.cron,
    timezone: definition.timezone,
    definitionDigest,
    promptRef,
    sessionMode: definition.sessionMode,
    overlap: definition.overlap,
    catchUp: definition.catchUp,
    catchUpLimit: definition.catchUpLimit,
    enabled: definition.enabled,
    gate: definition.gate,
  };
}

/** Revision 1 of a definition: its logical run opens `admitted`. （定義の改訂 1: その論理的な run は `admitted` で始まる） */
// 【補足】persistent モードでのみ targetSessionId を設定し、per_run なら null にする。
export function scheduleOpenBody(params: {
  readonly scheduleId: string;
  readonly ownerScopeId: string;
  readonly targetSessionId: string;
  readonly definition: AutomationDefinition;
  readonly promptRef: ManagedSessionDurableRef;
  readonly definitionDigest: string;
}): Schedule {
  return Object.freeze({
    kind: SCHEDULE_KIND,
    scheduleId: params.scheduleId,
    ownerScopeId: params.ownerScopeId,
    ...scheduleFields(
      params.definition,
      params.promptRef,
      params.definitionDigest,
    ),
    definitionRevision: 1,
    targetSessionId:
      params.definition.sessionMode === 'persistent'
        ? params.targetSessionId
        : null,
    run: logicalRun('admitted'),
  });
}

/** The next definition revision; the run stays where it is. （次の定義改訂。run の状態はそのまま） */
// 【補足】対象モード（sessionMode）は開始後に変更できない。`...previous` のスプレッド構文で既存の値をコピーし、
// 後に書いたフィールドで上書きする（Java ならビルダーやコピーコンストラクタで書く処理）。
export function scheduleRevisionBody(
  previous: Schedule,
  params: {
    readonly definition: AutomationDefinition;
    readonly promptRef: ManagedSessionDurableRef;
    readonly definitionDigest: string;
  },
): Schedule {
  if (params.definition.sessionMode !== previous.sessionMode) {
    fail(
      `Schedule ${previous.scheduleId} cannot change its target mode after it opened.`,
    );
  }
  return Object.freeze({
    ...previous,
    ...scheduleFields(
      params.definition,
      params.promptRef,
      params.definitionDigest,
    ),
    definitionRevision: previous.definitionRevision + 1,
  });
}

/** The terminal revision: the chain ends `cancelled` and freezes. （終端の改訂: 改訂の連鎖は `cancelled` で終わり凍結される） */
export function scheduleRetireBody(previous: Schedule): Schedule {
  return Object.freeze({
    ...previous,
    definitionRevision: previous.definitionRevision + 1,
    enabled: false,
    run: logicalRun('cancelled'),
  });
}

/**
 * Revision 1 of a run: the claim. Its id is the derivation of its own
 * identity, its dispatch is named from the start, nothing is dispatched.
 *
 * 日本語
 * 実行の改訂 1: claim。その ID は自身の識別情報から導出され、ディスパッチは最初から名前が決まっているが、
 * まだ何もディスパッチされていない。
 */
export function automationRunClaimBody(params: {
  readonly schedule: Schedule;
  readonly occurrenceKey: string;
  /** The published probe output that admitted this run; null when ungated. （この実行を許可した、公開済みのゲート確認出力。ゲート無しなら null） */
  readonly gateOutputRef?: ManagedSessionDurableRef | null;
}): AutomationRun {
  const runId = automationRunId(
    params.schedule.scheduleId,
    params.occurrenceKey,
  );
  // The intent names the effect it will have — the one input of this run,
  // derived from the same identity — so the H0b rule that an execution
  // names a call or an effect holds from the claim on.
  // intent はそれがもたらす効果 — 同じ識別情報から導出される、この実行のただ 1 つの入力 — を名指しする。
  // これにより「実行は呼び出しか効果を名指しする」という H0b のルールが claim の時点から成り立つ。
  return parseAutomationRunRecord({
    kind: AUTOMATION_RUN_KIND,
    automationRunId: runId,
    scheduleId: params.schedule.scheduleId,
    definitionRevision: params.schedule.definitionRevision,
    occurrenceKey: params.occurrenceKey,
    sessionMode: params.schedule.sessionMode,
    targetSessionId: params.schedule.targetSessionId,
    gateOutputRef: params.gateOutputRef ?? null,
    run: {
      state: 'admitted',
      reason: null,
      definition: null,
      executionCallId: null,
      effectId: automationInputId(runId),
      dispatchId: runId,
      deliveryId: null,
      execution: 'intent',
      runtime: null,
      delivery: null,
    },
  });
}

/** Revision 2: the input is admitted, so the dispatch started. （改訂 2: 入力が受理されたので、ディスパッチが開始された） */
// 【補足】`'running' as const` はリテラル型として扱わせるための指定（付けないと string 型に広がり、型が合わなくなる）。
export function automationRunDispatchBody(
  previous: AutomationRun,
): AutomationRun {
  return Object.freeze({
    ...previous,
    run: Object.freeze({
      ...previous.run,
      state: 'running' as const,
      execution: 'dispatch_started' as const,
    }),
  });
}

/**
 * The terminal revision of a run the Harness stopped inside its turn:
 * whether any execution happened is unknowable from the journal, so the
 * execution ends `outcome_unknown` rather than guessed either way.
 *
 * 日本語
 * ハーネスがターンの途中で停止した実行の終端改訂: 実行が行われたかどうかはジャーナルからは分からないので、
 * どちらかに推測するのではなく、execution は `outcome_unknown` で終わる。
 */
export function automationRunFailedUnknownBody(
  previous: AutomationRun,
): AutomationRun {
  return Object.freeze({
    ...previous,
    run: Object.freeze({
      ...previous.run,
      state: 'failed' as const,
      execution: 'outcome_unknown' as const,
    }),
  });
}

export type AutomationRunOutcome = 'settled' | 'failed' | 'cancelled';

/**
 * The terminal revision. A turn that ran ended the execution; an input
 * settled model-free never started one.
 *
 * 日本語
 * 終端の改訂。実行されたターンは execution を終えている（settled）。モデルを使わずに決着した入力は、
 * そもそも execution を開始していない（not_started_proven）。
 * 【補足】started=false で outcome='settled'（成功）は矛盾するので拒否する。
 */
export function automationRunSettleBody(
  previous: AutomationRun,
  outcome: AutomationRunOutcome,
  started: boolean,
): AutomationRun {
  if (outcome === 'settled' && !started) {
    fail('An automation run cannot settle an execution that never started.');
  }
  return Object.freeze({
    ...previous,
    run: Object.freeze({
      ...previous.run,
      state: outcome,
      execution: started
        ? ('settled' as const)
        : ('not_started_proven' as const),
    }),
  });
}

/** The `contentRef` body of an automation input. （自動実行入力の `contentRef` が指す本体） */
// 【補足】managed-input リソースとして保存され、wake スケジューラが読んでターンを開始する。
export interface AutomationInputEnvelope {
  readonly automationRunId: string;
  readonly scheduleId: string;
  readonly definitionRevision: number;
  readonly occurrenceKey: string;
  readonly trigger: AutomationRunTrigger;
  /** Epoch ms when the scanner fired the occurrence. （スキャナーがその発生を発火させた時刻（エポックミリ秒）） */
  readonly firedAt: number;
  /** The turn's text, so the wake pump reads it like any notification. （ターンのテキスト。wake ポンプが他の通知と同じように読めるようにする） */
  readonly text: string;
}

export function encodeAutomationInputEnvelope(
  envelope: AutomationInputEnvelope,
): Buffer {
  return Buffer.from(JSON.stringify(envelope), 'utf8');
}

// 【補足】入力エンベロープの JSON を解析・検証して凍結済みオブジェクトで返す（エンコードは単純な JSON 化）。
// text / count は関数内で定義したローカルなアロー関数（クロージャで record を参照する）。
export function decodeAutomationInputEnvelope(
  bytes: Buffer,
): AutomationInputEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('Automation input envelope must be JSON.');
  }
  const record = plainObject(parsed, 'Automation input envelope');
  const text = (label: string): string => {
    const value = record[label];
    if (typeof value !== 'string' || value.length === 0) {
      fail(`Automation input envelope ${label} must be text.`);
    }
    return value;
  };
  const count = (label: string): number => {
    const value = record[label];
    if (!Number.isSafeInteger(value) || (value as number) < 0) {
      fail(`Automation input envelope ${label} must be a count.`);
    }
    return value as number;
  };
  return Object.freeze({
    automationRunId: text('automationRunId'),
    scheduleId: text('scheduleId'),
    definitionRevision: count('definitionRevision'),
    occurrenceKey: text('occurrenceKey'),
    trigger: oneOf(
      record['trigger'],
      AUTOMATION_RUN_TRIGGERS,
      'Automation input envelope trigger',
    ),
    firedAt: count('firedAt'),
    text: text('text'),
  });
}

// The Legacy run framing strips terminal control and bidi override marks
// from the metadata lines, so a goal cannot restyle or reorder the frame.
// 従来の実行フレームは、メタデータ行から端末制御文字と双方向（bidi）上書き記号を取り除く。
// これにより goal の文字列でフレームの見た目を変えたり、表示順を入れ替えたりできないようにする（プロンプト偽装対策）。
const BIDI_MARKS = /[؜‎‏‪-‮⁦-⁩]/g;

// 【補足】ANSI エスケープ・制御文字・bidi 記号を除去し、空白を 1 つにまとめて 1 行にする。
function cleanLine(value: string): string {
  return stripAnsiAndControl(value)
    .replace(BIDI_MARKS, '')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * What the gate probe printed for one run, published as a
 * `managed-automation-gate-output` resource beside the claim so the
 * dispatch — or its replay after a crash — composes the turn text without
 * running the probe again.
 *
 * 日本語
 * ある実行についてゲート確認が出力した内容。claim の横に `managed-automation-gate-output` リソースとして公開され、
 * ディスパッチ — あるいはクラッシュ後のその再実行 — が確認を再実行せずにターンのテキストを組み立てられるようにする。
 */
export interface AutomationGateOutput {
  /** The command as the definition carried it when the probe ran. （確認を実行した時点で定義が持っていたコマンド） */
  readonly gate: string;
  readonly stdout: string;
  /** The stdout was cut at the gate's output cap. （stdout がゲートの出力上限で切り詰められたか） */
  readonly truncated: boolean;
  readonly durationMs: number;
}

export function encodeAutomationGateOutput(
  output: AutomationGateOutput,
): Buffer {
  return Buffer.from(JSON.stringify(output), 'utf8');
}

// 【補足】ゲート出力の JSON を解析・検証する（エンコードは単純な JSON 化）。
export function decodeAutomationGateOutput(
  bytes: Buffer,
): AutomationGateOutput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('Automation gate output must be JSON.');
  }
  const record = plainObject(parsed, 'Automation gate output');
  if (typeof record['gate'] !== 'string' || record['gate'].length === 0) {
    fail('Automation gate output gate must be text.');
  }
  if (typeof record['stdout'] !== 'string') {
    fail('Automation gate output stdout must be text.');
  }
  if (typeof record['truncated'] !== 'boolean') {
    fail('Automation gate output truncated must be boolean.');
  }
  if (
    !Number.isSafeInteger(record['durationMs']) ||
    (record['durationMs'] as number) < 0
  ) {
    fail('Automation gate output durationMs must be a count.');
  }
  return Object.freeze({
    gate: record['gate'],
    stdout: record['stdout'],
    truncated: record['truncated'],
    durationMs: record['durationMs'] as number,
  });
}

/**
 * The text an automation turn runs: the Legacy run framing plus the prompt,
 * followed for a gated run by the probe's output marked as data, in the
 * scheduled-task gate's framing.
 *
 * 日本語
 * 自動実行のターンが実行するテキスト: 従来の実行フレームとプロンプト、ゲート付きの実行ではその後に、
 * 定期タスクのゲートと同じフレームで「データとして」マークされた確認の出力が続く。
 * 【補足】生成例:
 *   Scheduled automation: <goal>
 *   Automation ID: <scheduleId>
 *   Schedule: <cron> (<timezone>)
 *   Occurrence: schedule:2026-01-01T00:00:00Z
 *   Triggered at: <ISO 時刻>
 *   Trigger: scheduled
 *   （空行）AUTOMATION_RUN_INSTRUCTION（空行）
 *   <prompt、またはゲート出力付きプロンプト（buildGatedFirePrompt、services/cron-gate.ts）>
 * `Pick<T, K>` は T から K のプロパティだけを取り出した型。
 */
export function automationTurnText(params: {
  readonly schedule: Pick<
    Schedule,
    'scheduleId' | 'goal' | 'cron' | 'timezone'
  >;
  readonly occurrenceKey: string;
  readonly trigger: AutomationRunTrigger;
  readonly firedAt: number;
  readonly prompt: string;
  readonly gateOutput?: AutomationGateOutput | null;
}): string {
  if (
    !Number.isSafeInteger(params.firedAt) ||
    params.firedAt < 0 ||
    params.firedAt > MANAGED_AUTOMATION_LIMITS.maxFiredAtMs
  ) {
    fail(
      `Automation run firedAt must be an epoch instant between 0 and ${MANAGED_AUTOMATION_LIMITS.maxFiredAtMs}.`,
    );
  }
  return [
    `Scheduled automation: ${cleanLine(params.schedule.goal) || params.schedule.scheduleId}`,
    `Automation ID: ${params.schedule.scheduleId}`,
    `Schedule: ${cleanLine(params.schedule.cron)} (${cleanLine(params.schedule.timezone)})`,
    `Occurrence: ${params.occurrenceKey}`,
    `Triggered at: ${new Date(params.firedAt).toISOString()}`,
    `Trigger: ${params.trigger}`,
    '',
    AUTOMATION_RUN_INSTRUCTION,
    '',
    params.gateOutput
      ? buildGatedFirePrompt(
          {
            id: params.schedule.scheduleId,
            cronExpr: params.schedule.cron,
            prompt: params.prompt,
            gate: params.gateOutput.gate,
          },
          {
            kind: 'output',
            stdout: params.gateOutput.stdout,
            truncated: params.gateOutput.truncated,
            durationMs: params.gateOutput.durationMs,
          },
          params.firedAt,
        )
      : params.prompt,
  ].join('\n');
}

/**
 * The byte size of the largest execution input this definition could
 * produce: the real turn text under the largest identity fields the
 * operations route admits (identity ids and number fields are longest
 * here; an occurrence key is at most 512 chars, each of which may JSON-escape
 * to six). Admission compares it against
 * {@link MANAGED_AUTOMATION_LIMITS.maxInputBytes}, so a definition never
 * commits whose `fire` could not publish the input.
 *
 * 日本語
 * この定義が生成し得る最大の実行入力のバイトサイズ: 操作ルートが受け付ける最大の識別フィールドの下での実際のターンテキスト
 * （識別 ID と数値フィールドはここで最長にしてある。発生キーは最大 512 文字で、各文字が JSON エスケープで 6 バイトになり得る）。
 * 受付処理はこれを {@link MANAGED_AUTOMATION_LIMITS.maxInputBytes} と比較するので、`fire` が入力を公開できないような
 * 定義は決してコミットされない。
 * 【補足】実際にエンコードして長さを測る「最悪ケースの模擬」方式。計算式で見積もるより実装とのずれが起きにくい。
 */
export function automationInputBudgetBytes(
  definition: Pick<
    AutomationDefinition,
    'goal' | 'cron' | 'timezone' | 'prompt'
  > & { readonly gate?: string | null },
): number {
  const scheduleId = `asch_${'0'.repeat(32)}`;
  // The latest representable instant, whose ISO text is longest.
  // 表現可能な最も遅い時刻。その ISO 表記が最も長い。
  const firedAt = MANAGED_AUTOMATION_LIMITS.maxFiredAtMs;
  // Escapes maximally under JSON: control chars cost six bytes each.
  // JSON で最大限エスケープされる: 制御文字は 1 文字あたり 6 バイト（\u0001 の形）になる。
  const occurrenceKey = '\u0001'.repeat(512);
  return encodeAutomationInputEnvelope({
    automationRunId: `arun_${'0'.repeat(64)}`,
    scheduleId,
    definitionRevision: Number.MAX_SAFE_INTEGER,
    occurrenceKey,
    trigger: 'scheduled',
    firedAt,
    text: automationTurnText({
      schedule: {
        scheduleId,
        goal: definition.goal,
        cron: definition.cron,
        timezone: definition.timezone,
      },
      occurrenceKey,
      trigger: 'scheduled',
      firedAt,
      prompt: definition.prompt,
      // A gated fire adds the probe's output block under a full cap: the
      // widest block the framing can produce — sanitization keeps every
      // quote, and JSON escapes each to two bytes — so the prompt budget of
      // a gated definition is smaller by exactly that much.
      // ゲート付きの発火では、上限いっぱいの確認出力ブロックが加わる: フレームが生成し得る最も幅の広いブロック —
      // サニタイズはすべての引用符（"）を残し、JSON は各引用符を 2 バイトにエスケープする — なので、
      // ゲート付き定義のプロンプト予算はちょうどその分だけ小さくなる。
      gateOutput: definition.gate
        ? {
            gate: definition.gate,
            stdout: '"'.repeat(CRON_GATE_OUTPUT_CAP_BYTES),
            truncated: true,
            durationMs: Number.MAX_SAFE_INTEGER,
          }
        : null,
    }),
  }).byteLength;
}
