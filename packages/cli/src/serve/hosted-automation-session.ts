/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted ハーネスにおける「セッション単位のオートメーション（cron で定期的に
// モデルの Turn を起こす仕組み）」のファネル（funnel）実装 HostedAutomationSession。制御面（control plane）の
// スキャナーからの操作（定義の作成/改訂 define、退役 retire、発火 fire、取消 requestCancel、決着 settleRun）を受け、
// セッションのジャーナル（authority）に拡張レコード（schedule / automation_run ドメイン）として記録する。
// 特徴: すべての操作は導出したコマンド ID で冪等（再送されても同じ結果を返す）で、判断は常にコミット済みの
// チェーン（ジャーナル）を読んで行い、プロセスのメモリには頼らない。書き込みは serial() で直列化する。
// ゲート（gate）付き定義では fire 時に ./hosted-automation-gate.ts のプローブを先に走らせ、出力があったときだけ Turn を起こす。
// 主な呼び出し元: ./hosted-harness-session/session-open.ts（インスタンス生成）、automation-routes.ts（define など）、
// lifecycle-routes.ts（reconcileRuns）、wake-recovery.ts（settleRunFailedUnknown）、session-suspension.ts（hasPendingGateReleases）。

import { createHash } from 'node:crypto';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type {
  AutomationRun,
  Schedule,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-automation-record.js';
import {
  parseAutomationRunRecord,
  parseScheduleRecord,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-automation-record.js';
import {
  AUTOMATION_INPUT_SOURCE,
  AUTOMATION_RESOURCE_KINDS,
  AUTOMATION_RUN_TRIGGERS,
  MANAGED_AUTOMATION_LIMITS,
  assertAutomationDefinition,
  automationDefinitionDigest,
  automationInputId,
  automationRunClaimBody,
  automationRunDispatchBody,
  automationRunFailedUnknownBody,
  automationRunId,
  automationRunIdOfInput,
  automationRunSettleBody,
  automationTurnText,
  decodeAutomationGateOutput,
  encodeAutomationGateOutput,
  encodeAutomationInputEnvelope,
  scheduleOpenBody,
  scheduleRetireBody,
  scheduleRevisionBody,
  type AutomationDefinition,
  type AutomationGateOutput,
  type AutomationRunOutcome,
  type AutomationRunTrigger,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-automation-operations.js';
import {
  HostedAutomationGateHeld,
  type HostedAutomationGateResult,
  type HostedAutomationGateRunner,
} from './hosted-automation-gate.js';
import { isTerminalRunState } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import {
  CRON_GATE_OUTPUT_CAP_BYTES,
  gateStderrTail,
  sanitizeGateOutput,
} from '@qwen-code/qwen-code-core/services/cron-gate.js';
import type {
  CommittedExtensionOperation,
  LocalManagedSessionAuthority,
  ManagedSessionActor,
  ManagedSessionCommand,
  ManagedSessionInputRequest,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  MANAGED_SESSION_LIMITS,
  assertManagedSessionScheduleSessionModeEnabled,
  parseManagedSessionRecordJson,
  type ManagedSessionDomain,
  type ManagedSessionDurableRef,
  type ManagedSessionEvent,
  type ManagedSessionKey,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { wakeHasPriorAttempt } from './hosted-monitor-wake.js';

// H6b/H6c of #12827: the hosted funnel of a Session's automation
// definitions and runs. The control plane drives it through one operation
// route; every verb commits a record revision (or the run's dispatch with
// its input and wake) as facts arrive, replays by its derived command id,
// and reads the committed chain before acting — never its own memory. See
// docs/design/2026-10-07-managed-automation-runtime.md.
//
// 日本語
// #12827 の H6b/H6c: セッションのオートメーション定義と実行（run）を扱う Hosted のファネル。制御面は 1 つの
// 操作ルートを通じてこれを駆動する。各動詞（verb）は事実が届くたびにレコードのリビジョン（または入力・wake を伴う
// run のディスパッチ）をコミットし、導出したコマンド ID で再生（replay）し、行動する前に自分のメモリではなく
// コミット済みのチェーンを読む。docs/design/2026-10-07-managed-automation-runtime.md を参照。

/** The narrow Session slice a HostedAutomationSession commits through. （HostedAutomationSession がコミットに使う、セッションの必要最小限の部分。） */
// 【補足】ManagedSession 全体ではなく必要なメソッドだけを列挙したインターフェース。テストでは小さなスタブで代替できる。
// authority: ジャーナル（イベント列・拡張レコード・コミット済み操作）へのアクセス、resources: 耐久リソースストア、
// sink: トランスクリプトの投影（Turn の結果を読むため）。
export interface HostedAutomationStore {
  readonly authority: {
    readonly committedSequence: number;
    appendExecutionEvent: LocalManagedSessionAuthority['appendExecutionEvent'];
    eventsInSequenceRange(
      from: number,
      to: number,
    ): readonly ManagedSessionEvent[];
    extensionRecord(
      domain: ManagedSessionDomain,
      recordId: string,
    ):
      | {
          readonly record: unknown;
          readonly revision: number;
          readonly recordRef: ManagedSessionDurableRef;
        }
      | undefined;
    extensionRecordsInDomain(
      domain: ManagedSessionDomain,
    ): ReadonlyArray<{ readonly record: unknown }>;
    commitExtensionRecord(
      command: ManagedSessionCommand,
      request: {
        readonly domain: ManagedSessionDomain;
        readonly record: unknown;
        readonly input?: ManagedSessionInputRequest;
      },
      actor: ManagedSessionActor,
    ): Promise<unknown>;
    commitOperationReplayed(
      command: ManagedSessionCommand,
      request: {
        readonly domain: ManagedSessionDomain;
        readonly recordId: string;
        readonly revision: number;
        readonly recordRef: ManagedSessionDurableRef;
      },
      actor: ManagedSessionActor,
    ): Promise<unknown>;
    committedExtensionOperation(
      operation: string,
      commandId: string,
    ): CommittedExtensionOperation | undefined;
    committedExtensionOperationByCommandId(commandId: string):
      | {
          readonly operation: string;
          readonly result: CommittedExtensionOperation;
        }
      | undefined;
  };
  readonly resources: {
    publish(kind: string, bytes: Buffer): Promise<ManagedSessionDurableRef>;
    read(ref: ManagedSessionDurableRef): Promise<Buffer>;
  };
  readonly sink: {
    project(): Promise<ChatRecord[]>;
  };
}

export interface AutomationDefineParams {
  readonly scheduleId: string;
  /**
   * The relayed operation's identity. A retry of one request carries the
   * same one, and the committed commit under it answers with the original
   * revision — however the chain moved since.
   *
   * 日本語
   * 中継（relay）された操作の識別子。1 つのリクエストの再試行は同じ識別子を持ち、その下でコミット済みの
   * コミットは、以降チェーンがどう動いていても、元のリビジョンで答える。
   */
  readonly operationId: string;
  /** The request's definition fields; a revision may carry a subset. （リクエストの定義フィールド。改訂ではその一部だけでもよい。） */
  readonly definition: unknown;
}

export interface AutomationDefineResult {
  readonly schedule: Schedule;
  readonly revision: number;
  /** The committed definition already carried this content. （コミット済みの定義が既にこの内容を持っていた。） */
  readonly replayed: boolean;
}

// 【補足】fire の引数。occurrenceKey は cron の「どのスロットの発生か」を表すキーで、scheduleId と合わせて
// automationRunId が決定的に導出される（同じ発生の再送は同じ run になる）。
export interface AutomationFireParams {
  readonly scheduleId: string;
  readonly definitionRevision: number;
  readonly occurrenceKey: string;
  readonly trigger: AutomationRunTrigger;
  readonly firedAt: number;
}

/**
 * How the definition's gate decided one fire. `delivered` comes with the
 * run; every other outcome answers without one, and the control plane
 * records the occurrence as skipped with the outcome as its reason.
 *
 * 日本語
 * 定義のゲートが 1 回の発火をどう判断したか。`delivered` のときは run を伴う。それ以外の結果は run 無しで答え、
 * 制御面はその発生を、結果を理由とした skipped として記録する。
 */
export interface AutomationGateSummary {
  readonly outcome: 'delivered' | 'quiet' | 'failed' | 'blocked' | 'unknown';
  /** What went wrong, for the occurrence's `last_error`; absent when nothing did. （発生の `last_error` 用の問題内容。問題が無ければ存在しない。） */
  readonly detail?: string;
  readonly durationMs?: number;
}

export interface AutomationFireResult {
  /** Absent when the gate withheld the fire: nothing was claimed. （ゲートが発火を差し止めたときは存在しない: 何も確保（claim）されていない。） */
  readonly run?: AutomationRun;
  readonly inputId: string;
  readonly replayed: boolean;
  /** Present exactly for a gated definition. （ゲート付き定義のときに限り存在する。） */
  readonly gate?: AutomationGateSummary;
}

/** The definition names a gate this Session cannot run as its deployment
 * requires. （定義がゲートを指定しているが、このセッションはデプロイ要件上それを実行できない。） */
export class AutomationGateUnsupportedError extends Error {
  constructor(
    scheduleId: string,
    reason = "the Session's tool profile declares no Shell to run it",
  ) {
    super(`Automation ${scheduleId} names a gate, but ${reason}.`);
    this.name = 'AutomationGateUnsupportedError';
  }
}

/**
 * The probe's output as the model sees it, cut back to the output cap on a
 * character boundary: sanitizing may lengthen it (a defanged tag gains a
 * character), and the input budget and the resource limit assume no more
 * than the cap.
 *
 * 日本語
 * モデルが見る形にしたプローブの出力を、文字の境界で出力上限まで切り詰めたもの: サニタイズで長くなることがあり
 * （無害化したタグは 1 文字増える）、入力予算とリソース上限は上限を超えないことを前提にしているため。
 *
 * 【補足】UTF-8 では継続バイトが 0b10xxxxxx（`& 0xc0 === 0x80`）なので、上限位置から継続バイトでなくなるまで
 * 後退し、マルチバイト文字の途中で切らないようにしている。
 */
function sanitizedWithinCap(stdout: string): { stdout: string; cut: boolean } {
  const sanitized = sanitizeGateOutput(stdout);
  const bytes = Buffer.from(sanitized, 'utf8');
  if (bytes.length <= CRON_GATE_OUTPUT_CAP_BYTES) {
    return { stdout: sanitized, cut: false };
  }
  let end = CRON_GATE_OUTPUT_CAP_BYTES;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { stdout: bytes.subarray(0, end).toString('utf8'), cut: true };
}

/** How long a release nobody owes may hold up the fire that asks it. （誰も責任を負っていない解放が、それを求める発火を待たせてよい時間。） */
const COURTESY_RELEASE_WAIT_MS = 2_000;

/** Owed probe releases remembered at most, oldest forgotten first. （記憶しておく「借りになっているプローブ解放」の最大件数。古いものから忘れる。） */
const OWED_GATE_RELEASES_LIMIT = 1024;

/** Why a Session whose deployment pins a Hook catalog runs no gate. （デプロイが Hook カタログをピン留めしているセッションがゲートを実行しない理由。） */
const GATE_HOOKS_REASON =
  'the deployment pins a Hook catalog for this Session, and a probe does not run through its Hooks yet (PreToolUse and PermissionRequest would never see the gate command)';

export interface HostedAutomationSessionOptions {
  /** Runs a definition's gate; absent, every gated fire is `blocked`. （定義のゲートを実行する。無ければゲート付きの発火はすべて `blocked`。） */
  readonly gate?: HostedAutomationGateRunner;
  /**
   * Releases the derived Session of an occurrence's probe under a revision,
   * for a fire that ends without probing again; throws when it could not.
   *
   * 日本語
   * 再プローブせずに終わる発火のために、あるリビジョンでの発生のプローブ用派生セッションを解放する。解放できなければ例外を投げる。
   */
  readonly releaseGate?: (
    automationRunId: string,
    definitionRevision: number,
  ) => Promise<void>;
  /** Whether this Session's tool profile declares Shell, at define time. （定義時点で、このセッションのツールプロファイルが Shell を宣言しているか。） */
  readonly shellAvailable?: () => boolean;
  /**
   * Whether the deployment pins a Hook catalog for this Session. A gate
   * would run around its Hooks, so such a Session refuses and blocks gates;
   * the catalog's contents are not read for this (an empty one counts too),
   * which keeps the answer synchronous and off the Broker.
   *
   * 日本語
   * デプロイがこのセッションに Hook カタログをピン留めしているか。ゲートは Hook を迂回して実行されてしまうので、
   * そのようなセッションはゲートを拒否・ブロックする。判定にカタログの中身は読まない（空でも該当とみなす）。
   * これにより判定が同期的で、Broker に問い合わせずに済む。
   */
  readonly hooksConfigured?: () => boolean;
}

/** The definition moved since the caller read it; re-read and decide again. （呼び出し側が読んだ後に定義が変わった。読み直して判断し直すこと。） */
export class AutomationRevisionStaleError extends Error {
  constructor(scheduleId: string, committed: number, offered: number) {
    super(
      `Automation ${scheduleId} is at definition revision ${committed}; revision ${offered} admits nothing (automation_revision_stale).`,
    );
  }
}

/** The chain ended; it takes no revision and fires nothing. （チェーンが終了した。もうリビジョンを受け付けず、何も発火しない。） */
export class AutomationRetiredError extends Error {
  constructor(scheduleId: string) {
    super(`Automation ${scheduleId} is retired (automation_retired).`);
  }
}

// 【補足】以下のエラー群は ./hosted-harness-session/automation-routes.ts で instanceof により判別され、
// HTTP ステータスとエラーコード（例: AutomationNotFoundError → 404 automation_not_found）に変換される。
export class AutomationNotFoundError extends Error {
  constructor(scheduleId: string) {
    super(`Automation ${scheduleId} has no record (automation_not_found).`);
  }
}

export class AutomationQuotaError extends Error {
  constructor(limit: number) {
    super(
      `A Session holds at most ${limit} live automation definitions (automation_count_limit).`,
    );
  }
}

/**
 * A replayed operation names another target or another content than the
 * operation committed: the retry must be refused, never answered with a
 * different request's result.
 *
 * 日本語
 * 再生された操作が、その操作がコミットしたのとは別の対象や別の内容を指している: その再試行は拒否しなければならず、
 * 別リクエストの結果で答えてはならない。
 */
export class AutomationOperationConflictError extends Error {
  constructor(operationId: string, reason: string) {
    super(`Automation operation ${operationId} conflicts: ${reason}.`);
  }
}

// 【補足】ジャーナルへのコミット主体（actor）。ファネルは制御面から信頼された入口として書き込む。
const TRUSTED: ManagedSessionActor = { class: 'trusted_entry' };
const SCHEDULE_ID = /^asch_[0-9a-f]{32}$/;

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// 【補足】`value is AutomationRunTrigger` は型ガード（type predicate）。true を返した後の分岐では
// 呼び出し側で value がその型として扱われる（Java の instanceof 後のキャストを自動で行うイメージ）。
export function isAutomationTrigger(
  value: unknown,
): value is AutomationRunTrigger {
  return (AUTOMATION_RUN_TRIGGERS as readonly unknown[]).includes(value);
}

export function isAutomationScheduleId(value: unknown): value is string {
  return typeof value === 'string' && SCHEDULE_ID.test(value);
}

/** The longest gate detail the control plane keeps (`ma_schedule` and the
 * occurrence's `last_error` are 1024 characters). （制御面が保持するゲート詳細の最大長（`ma_schedule` と発生の `last_error` は 1024 文字）。） */
const AUTOMATION_GATE_DETAIL_MAX_CHARS = 1024;

/** The control plane's view of a probe that withheld the fire. （発火を差し止めたプローブを、制御面向けの要約にしたもの。） */
// 【補足】`Exclude<U, { kind: 'output' }>` はユニオン型から output を除いた型。output（＝発火する）は
// ここに来ないことを型で保証している。
function summarizeGate(
  result: Exclude<HostedAutomationGateResult, { kind: 'output' }>,
): AutomationGateSummary {
  switch (result.kind) {
    case 'quiet':
      return { outcome: 'quiet', durationMs: result.durationMs };
    case 'failed': {
      // A failed gate runs no turn, so its stderr has nowhere else to go:
      // its tail rides in the detail, cut so the whole detail fits what the
      // control plane keeps and its newest lines survive.
      // 失敗したゲートは Turn を実行しないので、その stderr には他に行き場がない: stderr の末尾を detail に載せる。
      // detail 全体が制御面の保持上限に収まり、最新の行が残るように切り詰める。
      const prefix = `${result.detail}; stderr: `;
      const tail = gateStderrTail(
        result.stderr,
        AUTOMATION_GATE_DETAIL_MAX_CHARS - prefix.length,
      );
      return {
        outcome: 'failed',
        detail: tail === '' ? result.detail : prefix + tail,
        durationMs: result.durationMs,
      };
    }
    case 'blocked':
      return { outcome: 'blocked', detail: result.reason };
    default:
      return { outcome: 'unknown', detail: result.reason };
  }
}

// 【補足】セッション 1 つ分のオートメーション・ファネル。状態は基本的にジャーナル側にあり、
// インスタンスが持つのは書き込みの直列化用 Promise と、解放の借り（owedGateReleases）だけ。
export class HostedAutomationSession {
  // 【補足】書き込み操作を 1 本の Promise チェーンにつなぎ、同時に来た操作を順番に実行する（serial() 参照）。
  private writes: Promise<void> = Promise.resolve();
  /**
   * Probes this process ran whose attempt ended without the Session's
   * release (`<runId>|<revision>`): the next fire of that occurrence owes it.
   * Bounded, oldest first: an occurrence the scanner gave up on never fires
   * again to settle its entry.
   *
   * 日本語
   * このプロセスが実行したプローブのうち、試行がセッションの解放なしに終わったもの（`<runId>|<revision>`）:
   * その発生の次の発火がそれを返す責任を負う。古い順に上限付きで保持する: スキャナーが諦めた発生は、
   * エントリを決着させるために再び発火することがないため。
   */
  private readonly owedGateReleases = new Set<string>();
  // 【補足】上限超過で借りを忘れたことがあるか。一度でも true になると hasPendingGateReleases が常に true になり、
  // session-suspension.ts はこのセッションの休止（suspend）を控える（解放漏れの可能性があるため）。
  private gateReleaseDebtOverflowed = false;

  constructor(
    private readonly store: HostedAutomationStore,
    private readonly key: ManagedSessionKey,
    private readonly options: HostedAutomationSessionOptions = {},
  ) {}

  get hasPendingGateReleases(): boolean {
    return this.gateReleaseDebtOverflowed || this.owedGateReleases.size > 0;
  }

  schedule(scheduleId: string): Schedule | undefined {
    const existing = this.store.authority.extensionRecord(
      'schedule',
      scheduleId,
    );
    return existing ? parseScheduleRecord(existing.record) : undefined;
  }

  schedules(): Schedule[] {
    return this.store.authority
      .extensionRecordsInDomain('schedule')
      .map((entry) => parseScheduleRecord(entry.record));
  }

  run(automationRunId: string): AutomationRun | undefined {
    const existing = this.store.authority.extensionRecord(
      'automation_run',
      automationRunId,
    );
    return existing ? parseAutomationRunRecord(existing.record) : undefined;
  }

  // 【補足】ジャーナルに、この Turn を対象とする cancel.requested イベントが既にあるか。
  cancelRequested(turnId: string): boolean {
    return this.store.authority
      .eventsInSequenceRange(1, this.store.authority.committedSequence)
      .some(
        (event) =>
          event.kind === 'cancel.requested' &&
          (event.payload['target'] as { turnId?: unknown } | undefined)
            ?.turnId === turnId,
      );
  }

  // 【補足】run の取消要求。手順: (1) まず Turn の結果があれば決着させる (2) 終端状態ならそのまま返す
  // (3) まだディスパッチ前（execution === 'intent'）なら run を直接 cancelled で確定 (4) ディスパッチ済みなら
  // Turn に対する cancel.requested イベントをジャーナルに追記する（コマンド ID 固定で冪等）。
  requestCancel(runId: string): Promise<AutomationRun> {
    return this.serial(async () => {
      const turnId = automationInputId(runId);
      await this.settleRunUnserialized(turnId);
      const run = this.run(runId);
      if (run === undefined) throw new AutomationNotFoundError(runId);
      if (isTerminalRunState(run.run.state)) return run;
      if (run.run.execution === 'intent') {
        const cancelled = automationRunSettleBody(run, 'cancelled', false);
        await this.commitRun(
          cancelled,
          this.revisionOf(runId) + 1,
          'settleRun',
        );
        return cancelled;
      }
      if (!this.cancelRequested(turnId)) {
        const commandId = `automation-cancel:${runId}`;
        await this.store.authority.appendExecutionEvent(
          {
            operation: 'requestCancel',
            commandId,
            contentDigest: digest(turnId),
            sessionKey: this.key,
          },
          (sequence) => ({
            v: 1,
            sequence,
            eventId: commandId,
            sessionKey: this.key,
            kind: 'cancel.requested',
            occurredAt: Date.now(),
            payload: {
              requestId: commandId,
              target: { turnId },
              reason: 'user',
              requestedBy: 'hosted',
            },
          }),
          TRUSTED,
        );
      }
      return run;
    });
  }

  runs(): AutomationRun[] {
    return this.store.authority
      .extensionRecordsInDomain('automation_run')
      .map((entry) => parseAutomationRunRecord(entry.record));
  }

  /** The prompt text a definition revision pinned. （定義リビジョンがピン留めしたプロンプト本文。） */
  async promptOf(schedule: Schedule): Promise<string> {
    return (await this.store.resources.read(schedule.promptRef)).toString(
      'utf8',
    );
  }

  /**
   * `defineSchedule`: opens a definition, or appends its next revision. An
   * unchanged definition appends nothing and answers the committed one; a
   * retired chain takes none. A retry of a committed operation is answered
   * with its original revision first of all, so a relay whose answer was
   * lost cannot rewrite a revision another request committed since.
   *
   * 日本語
   * `defineSchedule`: 定義を新規に開くか、次のリビジョンを追加する。内容が変わらない定義は何も追加せず、
   * コミット済みのものを返す。退役したチェーンは何も受け付けない。コミット済み操作の再試行には何よりも先に
   * 元のリビジョンで答えるので、応答を失った中継が、その後に別リクエストがコミットしたリビジョンを書き換えることはない。
   *
   * 【補足】処理順: 再生チェック → 退役チェック → 既存値をデフォルトに部分更新をマージして検証 → セッションモード・
   * Shell・Hook の可否チェック → 内容ダイジェストが同じなら「再生済み」マーカーだけコミット → 新規なら件数上限チェック →
   * プロンプトが変わったときだけリソースを公開 → レコードをコミット。
   */
  define(params: AutomationDefineParams): Promise<AutomationDefineResult> {
    return this.serial(async () => {
      const prior = await this.mutationReplay(
        'defineSchedule',
        params.operationId,
        params.scheduleId,
        params.definition,
      );
      if (prior !== undefined) return prior;
      const existing = this.schedule(params.scheduleId);
      if (existing !== undefined && isTerminalRunState(existing.run.state)) {
        throw new AutomationRetiredError(params.scheduleId);
      }
      const defaults: Partial<AutomationDefinition> =
        existing === undefined
          ? {}
          : {
              goal: existing.goal,
              cron: existing.cron,
              timezone: existing.timezone,
              prompt: await this.promptOf(existing),
              sessionMode: existing.sessionMode,
              overlap: existing.overlap,
              catchUp: existing.catchUp,
              catchUpLimit: existing.catchUpLimit,
              enabled: existing.enabled,
              gate: existing.gate,
            };
      const definition = assertAutomationDefinition(
        params.definition,
        defaults,
      );
      // A definition the authority's mode gate would refuse publishes
      // nothing: the pre-flight throws the same error before the prompt
      // resource, so a refused define leaves no orphan body behind.
      // authority のモードゲートが拒否する定義は何も公開しない: 事前チェックがプロンプトリソースの公開前に同じエラーを
      // 投げるので、拒否された define が孤立した本文を残すことはない。
      assertManagedSessionScheduleSessionModeEnabled(definition.sessionMode);
      // A gate runs as a Shell execution of this Session: a profile with
      // no Shell could never run it, so the definition is refused here
      // rather than blocked at every fire.
      // ゲートはこのセッションの Shell 実行として走る: Shell を持たないプロファイルでは決して実行できないので、
      // 発火のたびにブロックするのではなく、ここで定義自体を拒否する。
      if (
        definition.gate !== null &&
        this.options.shellAvailable !== undefined &&
        !this.options.shellAvailable()
      ) {
        throw new AutomationGateUnsupportedError(params.scheduleId);
      }
      if (definition.gate !== null && this.options.hooksConfigured?.()) {
        throw new AutomationGateUnsupportedError(
          params.scheduleId,
          GATE_HOOKS_REASON,
        );
      }
      const definitionDigest = automationDefinitionDigest(definition);
      if (
        existing !== undefined &&
        existing.definitionDigest === definitionDigest
      ) {
        // Honored without a revision: the decision is committed as a
        // marker, or its lost-answer retry would replay nothing after the
        // chain moved and re-apply this content over it.
        // リビジョンを追加せずに受理する: その判断はマーカーとしてコミットする。そうしないと、応答を失った再試行が
        // チェーンが動いた後に何も再生できず、この内容を上書きで再適用してしまう。
        const committed = this.store.authority.extensionRecord(
          'schedule',
          params.scheduleId,
        )!;
        await this.store.authority.commitOperationReplayed(
          {
            operation: 'defineSchedule',
            commandId: params.operationId,
            sessionKey: this.key,
            contentDigest: digest(existing),
          },
          {
            domain: 'schedule',
            recordId: params.scheduleId,
            revision: committed.revision,
            recordRef: committed.recordRef,
          },
          TRUSTED,
        );
        return {
          schedule: existing,
          revision: committed.revision,
          replayed: true,
        };
      }
      if (
        existing === undefined &&
        this.schedules().filter((each) => !isTerminalRunState(each.run.state))
          .length >= MANAGED_AUTOMATION_LIMITS.maxDefinitionsPerSession
      ) {
        throw new AutomationQuotaError(
          MANAGED_AUTOMATION_LIMITS.maxDefinitionsPerSession,
        );
      }
      const promptRef =
        existing !== undefined && definition.prompt === defaults.prompt
          ? existing.promptRef
          : await this.store.resources.publish(
              AUTOMATION_RESOURCE_KINDS.prompt,
              Buffer.from(definition.prompt, 'utf8'),
            );
      const record =
        existing === undefined
          ? scheduleOpenBody({
              scheduleId: params.scheduleId,
              ownerScopeId: this.key.sessionId,
              targetSessionId: this.key.sessionId,
              definition,
              promptRef,
              definitionDigest,
            })
          : scheduleRevisionBody(existing, {
              definition,
              promptRef,
              definitionDigest,
            });
      await this.commitSchedule(record, 'defineSchedule', params.operationId);
      return {
        schedule: record,
        revision: this.store.authority.extensionRecord(
          'schedule',
          params.scheduleId,
        )!.revision,
        replayed: false,
      };
    });
  }

  /** `retireSchedule`: the chain ends `cancelled` and freezes for good. （`retireSchedule`: チェーンを `cancelled` で終わらせ、恒久的に凍結する。） */
  retire(
    scheduleId: string,
    operationId: string,
  ): Promise<AutomationDefineResult> {
    return this.serial(async () => {
      const prior = await this.mutationReplay(
        'retireSchedule',
        operationId,
        scheduleId,
        null,
      );
      if (prior !== undefined) return prior;
      const existing = this.schedule(scheduleId);
      if (existing === undefined) throw new AutomationNotFoundError(scheduleId);
      const revisionOf = () =>
        this.store.authority.extensionRecord('schedule', scheduleId)!.revision;
      if (isTerminalRunState(existing.run.state)) {
        const committed = this.store.authority.extensionRecord(
          'schedule',
          scheduleId,
        )!;
        await this.store.authority.commitOperationReplayed(
          {
            operation: 'retireSchedule',
            commandId: operationId,
            sessionKey: this.key,
            contentDigest: digest(existing),
          },
          {
            domain: 'schedule',
            recordId: scheduleId,
            revision: committed.revision,
            recordRef: committed.recordRef,
          },
          TRUSTED,
        );
        return { schedule: existing, revision: revisionOf(), replayed: true };
      }
      const record = scheduleRetireBody(existing);
      await this.commitSchedule(record, 'retireSchedule', operationId);
      return { schedule: record, revision: revisionOf(), replayed: false };
    });
  }

  /**
   * `fireRun`: for a gated definition, the probe first — in the Workspace
   * Runtime, under identities derived from the occurrence, so a retried
   * fire meets the Broker's receipt and never runs the command twice —
   * and only an output claims; then the claim (revision 1) and, in one
   * transaction with the run's input and wake, the dispatch (revision 2).
   * A replay answers the committed run first — whatever the definition did
   * since — and completes a dispatch a crash left out: with the
   * definition's current prompt and the output the claim recorded while it
   * is live, or by cancelling the claim once it retired.
   *
   * 日本語
   * `fireRun`: ゲート付き定義では、まずプローブを行う — Workspace Runtime 上で、発生から導出した識別子の下で実行するので、
   * 再試行された発火は Broker のレシートに行き着き、コマンドを二度実行することはない — そして出力があった場合だけ確保（claim）する。
   * 次に claim（リビジョン 1）、そして run の入力と wake と同じトランザクションでディスパッチ（リビジョン 2）をコミットする。
   * 再生では、定義がその後どうなっていようと、まずコミット済みの run で答え、クラッシュで抜け落ちたディスパッチを補完する:
   * 定義が生きていれば現在のプロンプトと claim が記録した出力で、退役していれば claim を取り消すことで。
   *
   * 【補足】分岐の概要:
   *   - 既存 run あり: ディスパッチ済み/終端ならそのまま返す。claim のみ（intent）なら、定義が消えている/退役していれば cancelled、
   *     生きていれば dispatch() で補完する。
   *   - 既存 run なし: 定義が無い/退役/リビジョン不一致なら、プローブ用セッションを解放（借りがあれば必須、
   *     無ければ好意で短時間だけ待つ）してからエラー。
   *     ゲートがあればプローブし、output 以外ならゲート要約だけ返す（run は作らない）。output なら出力を
   *     リソースとして公開し、claim → dispatch。
   */
  fire(params: AutomationFireParams): Promise<AutomationFireResult> {
    return this.serial(async () => {
      const runId = automationRunId(params.scheduleId, params.occurrenceKey);
      const inputId = automationInputId(runId);
      const existing = this.run(runId);
      const gateOf = (
        run: AutomationRun,
      ): Pick<AutomationFireResult, 'gate'> =>
        run.gateOutputRef === null ? {} : { gate: { outcome: 'delivered' } };
      if (existing !== undefined) {
        if (
          existing.run.execution !== 'intent' ||
          isTerminalRunState(existing.run.state)
        ) {
          return {
            run: existing,
            inputId,
            replayed: true,
            ...gateOf(existing),
          };
        }
        const schedule = this.schedule(params.scheduleId);
        if (schedule === undefined || isTerminalRunState(schedule.run.state)) {
          // The definition ended before the claim dispatched: nothing of
          // this occurrence ever reached a turn.
          // claim がディスパッチされる前に定義が終わった: この発生のものは何も Turn に届いていない。
          const cancelled = automationRunSettleBody(
            existing,
            'cancelled',
            false,
          );
          await this.commitRun(cancelled, 2, 'fireRun');
          return {
            run: cancelled,
            inputId,
            replayed: true,
            ...gateOf(existing),
          };
        }
        return {
          run: await this.dispatch(existing, schedule, params, inputId),
          inputId,
          replayed: true,
          ...gateOf(existing),
        };
      }
      const schedule = this.schedule(params.scheduleId);
      const ending =
        schedule === undefined
          ? new AutomationNotFoundError(params.scheduleId)
          : isTerminalRunState(schedule.run.state)
            ? new AutomationRetiredError(params.scheduleId)
            : undefined;
      const stale =
        schedule !== undefined &&
        schedule.definitionRevision !== params.definitionRevision;
      if (ending !== undefined || stale) {
        // This occurrence is not probed under its pinned revision again,
        // so an earlier attempt's probe Session, which that attempt could
        // not release, is released here; while this process knows it owes
        // that release, the scanner retries the fire until it is done.
        // この発生がピン留めされたリビジョンの下で再びプローブされることはないので、以前の試行が解放できなかった
        // プローブ用セッションをここで解放する。このプロセスがその解放の借りを把握している間は、完了するまで
        // スキャナーが発火を再試行する。
        await this.releaseGateSession(runId, params.definitionRevision);
      }
      if (ending !== undefined) throw ending;
      if (schedule === undefined) {
        throw new AutomationNotFoundError(params.scheduleId);
      }
      if (stale) {
        throw new AutomationRevisionStaleError(
          params.scheduleId,
          schedule.definitionRevision,
          params.definitionRevision,
        );
      }
      let gateOutputRef: ManagedSessionDurableRef | null = null;
      let gate: AutomationGateSummary | undefined;
      if (schedule.gate !== null) {
        const result = await this.probe(
          schedule.gate,
          runId,
          params.definitionRevision,
        );
        if (result.kind !== 'output') {
          return { inputId, replayed: false, gate: summarizeGate(result) };
        }
        // Stored as the model sees it: raw control bytes would only grow
        // the resource (each escapes to six bytes) past its limit.
        // モデルが見る形で保存する: 生の制御バイトのままだと、リソースが上限を超えて膨らむだけ（各バイトが 6 バイトに
        // エスケープされる。例: `\u0001`）。
        const stored = sanitizedWithinCap(result.stdout);
        const output: AutomationGateOutput = {
          gate: schedule.gate,
          stdout: stored.stdout,
          truncated: result.truncated || stored.cut,
          durationMs: result.durationMs,
        };
        gateOutputRef = await this.store.resources.publish(
          AUTOMATION_RESOURCE_KINDS.gateOutput,
          encodeAutomationGateOutput(output),
        );
        gate = { outcome: 'delivered', durationMs: result.durationMs };
      }
      const claim = automationRunClaimBody({
        schedule,
        occurrenceKey: params.occurrenceKey,
        gateOutputRef,
      });
      await this.commitRun(claim, 1, 'fireRun');
      return {
        run: await this.dispatch(claim, schedule, params, inputId),
        inputId,
        replayed: false,
        ...(gate === undefined ? {} : { gate }),
      };
    });
  }

  /**
   * Releases the probe Session of `automationRunId` under `revision`, if any.
   * A probe this process left unreleased makes a failure retry the fire;
   * otherwise the release is a courtesy — most such fires never probed (an
   * ungated definition, a first attempt) and must not wait on the Broker.
   *
   * 日本語
   * `automationRunId` の `revision` でのプローブ用セッションがあれば解放する。このプロセスが解放せずに残したプローブなら、
   * 失敗時に発火を再試行させる。それ以外では解放は「ついでの好意（courtesy）」にすぎない — そうした発火の大半は
   * そもそもプローブしていない（ゲート無しの定義、最初の試行）ので、Broker を待ってはならない。
   */
  private async releaseGateSession(
    automationRunId: string,
    revision: number,
  ): Promise<void> {
    if (this.options.releaseGate === undefined) return;
    const owed = `${automationRunId}|${revision}`;
    if (!this.owedGateReleases.has(owed)) {
      // A courtesy waits briefly: a Broker that hangs must not hold up a
      // definition that needs no Broker, nor the funnel queued behind it.
      // 好意の解放は短時間だけ待つ: 応答しない Broker が、Broker を必要としない定義や、その後ろに並んだファネルを止めてはならない。
      // 【補足】Promise.race で「解放完了」と「2 秒タイマー」の早い方を待つ。timer.unref() はタイマーがプロセス終了を妨げないようにする。
      const release = this.options
        .releaseGate(automationRunId, revision)
        .catch(() => undefined);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        release,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, COURTESY_RELEASE_WAIT_MS);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      return;
    }
    try {
      await this.options.releaseGate(automationRunId, revision);
      this.owedGateReleases.delete(owed);
    } catch (cause) {
      throw new HostedAutomationGateHeld(
        cause instanceof Error ? cause.message : String(cause),
      );
    }
  }

  /** The gate probe of one occurrence; a funnel with no runner blocks it. （1 つの発生のゲートプローブ。ランナーを持たないファネルはブロックする。） */
  // 【補足】ランナーが失敗（例外）したら、その発生の解放を「借り」として owedGateReleases に記録して再送出する。
  // 成功時に以前の借りが残っていれば、ここで解放を試みる。
  private probe(
    gate: string,
    automationRunId: string,
    definitionRevision: number,
  ): Promise<HostedAutomationGateResult> {
    if (this.options.gate === undefined) {
      return Promise.resolve({
        kind: 'blocked',
        reason: 'this Session cannot run gate commands',
      });
    }
    if (this.options.hooksConfigured?.()) {
      return Promise.resolve({ kind: 'blocked', reason: GATE_HOOKS_REASON });
    }
    const owed = `${automationRunId}|${definitionRevision}`;
    return this.options
      .gate({
        automationRunId,
        definitionRevision,
        gate,
        // Never aborted, on purpose: a fire whose relay request timed out is
        // a lost reply, and its re-drive reads the probe's receipt, so the
        // probe must run on rather than be cancelled; a Session that closes
        // takes its Runtime, and the probe with it, down through the cascade.
        // 意図的に決して中断しない: 中継リクエストがタイムアウトした発火は「応答の喪失」であり、その再駆動はプローブの
        // レシートを読むので、プローブは取り消されずに走り続けなければならない。セッションが閉じれば、カスケードを通じて
        // その Runtime ごとプローブも停止する。
        signal: new AbortController().signal,
      })
      .then(
        async (result) => {
          // The runner released any Session this attempt may have held; one
          // an earlier attempt left behind is released here when this one
          // never came to hold it (a refusal before it acquired). A release
          // that fails retries the fire rather than settle it unreleased.
          // この試行が保持し得たセッションはランナーが解放済み。以前の試行が残したものは、この試行がそれを保持するに
          // 至らなかった場合（取得前の拒否）にここで解放する。解放に失敗したら、未解放のまま確定させず発火を再試行させる。
          if (this.owedGateReleases.has(owed)) {
            await this.releaseGateSession(automationRunId, definitionRevision);
          }
          return result;
        },
        (cause: unknown) => {
          this.owedGateReleases.delete(owed);
          this.owedGateReleases.add(owed);
          if (this.owedGateReleases.size > OWED_GATE_RELEASES_LIMIT) {
            // Forgetting a release key cannot prove its Runtime was released.
            // 解放キーを忘れても、その Runtime が解放されたことの証明にはならない（だからオーバーフローを記録する）。
            this.gateReleaseDebtOverflowed = true;
            this.owedGateReleases.delete(
              this.owedGateReleases.values().next().value!,
            );
          }
          throw cause;
        },
      );
  }

  /** Revision 2: the input and its wake, in one transaction with the run. （リビジョン 2: 入力とその wake を、run と同じトランザクションで。） */
  // 【補足】Turn の本文（スケジュール情報・プロンプト・ゲート出力を合成したテキスト）を入力エンベロープとして公開し、
  // run レコードのリビジョン 2（dispatch_started）と入力をまとめてコミットする。これによりセッションが wake され Turn が走る。
  private async dispatch(
    claim: AutomationRun,
    schedule: Schedule,
    params: AutomationFireParams,
    inputId: string,
  ): Promise<AutomationRun> {
    // The output the claim recorded, never a second probe: a replay after
    // a crash between the claim and this dispatch composes the same text.
    // claim が記録した出力を使い、二度目のプローブはしない: claim とこのディスパッチの間でクラッシュした後の再生でも、同じテキストを合成する。
    const gateOutput =
      claim.gateOutputRef === null
        ? null
        : decodeAutomationGateOutput(
            await this.store.resources.read(claim.gateOutputRef),
          );
    const text = automationTurnText({
      schedule,
      occurrenceKey: params.occurrenceKey,
      trigger: params.trigger,
      firedAt: params.firedAt,
      prompt: await this.promptOf(schedule),
      gateOutput,
    });
    const input: ManagedSessionInputRequest = {
      inputId,
      turnId: inputId,
      source: AUTOMATION_INPUT_SOURCE,
      contentRef: await this.store.resources.publish(
        AUTOMATION_RESOURCE_KINDS.input,
        encodeAutomationInputEnvelope({
          automationRunId: claim.automationRunId,
          scheduleId: params.scheduleId,
          definitionRevision: claim.definitionRevision,
          occurrenceKey: params.occurrenceKey,
          trigger: params.trigger,
          firedAt: params.firedAt,
          text,
        }),
      ),
      deadline: null,
      admissionRef: await this.store.resources.publish(
        'managed-admission',
        Buffer.from('{}', 'utf8'),
      ),
      wakeReason: 'input',
    };
    const dispatched = automationRunDispatchBody(claim);
    await this.commitRun(dispatched, 2, 'fireRun', input);
    return dispatched;
  }

  /**
   * The settle of one automation turn, read from the turn's own result:
   * completed settles the run, an error fails it, a cancel cancels it. A
   * turn that never ran (settled model-free on the close path) ends the
   * run with an execution proven not to have started.
   *
   * 日本語
   * オートメーション Turn 1 つの決着を、その Turn 自身の結果から読む: completed なら run を確定（settled）し、エラーなら失敗、
   * 取消なら取消にする。一度も実行されなかった Turn（close 経路でモデルを呼ばずに決着したもの）は、実行が開始されなかった
   * ことが証明された状態で run を終える。
   */
  settleRun(turnId: string): Promise<AutomationRun | undefined> {
    return this.serial(() => this.settleRunUnserialized(turnId));
  }

  /**
   * The turn an automation input was dispatched into stopped in a way the
   * journal proves neither way (the Harness crashed inside it and its
   * wake classifies as recovery): the run ends `failed` with an
   * `outcome_unknown` execution. Calling twice settles nothing more.
   *
   * 日本語
   * オートメーション入力がディスパッチされた Turn が、ジャーナル上ではどちらとも証明できない形で止まった（ハーネスが
   * Turn 内でクラッシュし、その wake が recovery に分類される）: run を `failed`、実行を `outcome_unknown` として終える。
   * 2 回呼んでも追加で何かを確定させることはない。
   *
   * 【補足】呼び出し元: ./hosted-harness-session/wake-recovery.ts。
   */
  settleRunFailedUnknown(turnId: string): Promise<AutomationRun | undefined> {
    return this.serial(async () => {
      const runId = automationRunIdOfInput(turnId);
      if (runId === undefined) return undefined;
      const run = this.run(runId);
      if (
        run === undefined ||
        isTerminalRunState(run.run.state) ||
        run.run.execution !== 'dispatch_started'
      ) {
        return undefined;
      }
      const settled = automationRunFailedUnknownBody(run);
      await this.commitRun(settled, this.revisionOf(runId) + 1, 'settleRun');
      return settled;
    });
  }

  private async settleRunUnserialized(
    turnId: string,
  ): Promise<AutomationRun | undefined> {
    const runId = automationRunIdOfInput(turnId);
    if (runId === undefined) return undefined;
    const run = this.run(runId);
    if (
      run === undefined ||
      isTerminalRunState(run.run.state) ||
      run.run.execution !== 'dispatch_started'
    ) {
      return undefined;
    }
    const projected = await this.store.sink.project();
    // The journal's own settle of the turn is the authority; the sink's
    // turn result stands in only for a turn whose settle the journal does
    // not carry (the wake runner's error path writes the sink alone).
    // ジャーナル自身の Turn 決着（turn.settled）が正。sink の turn_result は、ジャーナルが決着を持たない Turn の代わりに
    // 限って使う（wake ランナーのエラー経路は sink にしか書かないため）。
    const { authority } = this.store;
    const journalSettle = authority
      .eventsInSequenceRange(1, authority.committedSequence)
      .findLast(
        (event) =>
          event.kind === 'turn.settled' && event.payload['turnId'] === turnId,
      );
    const result = projected.findLast(
      (entry) =>
        entry.type === 'system' &&
        entry.subtype === 'turn_result' &&
        (entry.systemPayload as { promptId?: unknown } | undefined)
          ?.promptId === turnId,
    );
    const state =
      journalSettle?.payload['outcome'] ??
      (result?.systemPayload as { state?: unknown } | undefined)?.state;
    const outcome: AutomationRunOutcome | undefined =
      state === undefined
        ? undefined
        : state === 'completed'
          ? 'settled'
          : state === 'cancelled'
            ? 'cancelled'
            : 'failed';
    if (outcome === undefined) return undefined;
    // 【補足】Turn が実際に開始されたか。開始されていないのに completed になった（モデル無しで決着）場合は、
    // run を settled ではなく cancelled として扱う。
    const started = wakeHasPriorAttempt(projected, turnId);
    const settled = automationRunSettleBody(
      run,
      outcome === 'settled' && !started ? 'cancelled' : outcome,
      started,
    );
    await this.commitRun(settled, this.revisionOf(runId) + 1, 'settleRun');
    return settled;
  }

  /**
   * Every dispatched run whose turn settled gets its settle revision: the
   * open path's reconciliation of the settle → settle-revision crash
   * window, and the close path's follow-up to its model-free settlement.
   *
   * 日本語
   * Turn が決着したディスパッチ済みの run すべてに、決着リビジョンを与える: open 経路では「Turn の決着 → 決着リビジョン」の
   * 間でクラッシュした隙間の整合（reconciliation）として、close 経路ではモデル無しの決着の後始末として使われる。
   */
  async reconcileRuns(): Promise<string[]> {
    const settled: string[] = [];
    for (const run of this.runs()) {
      if (
        isTerminalRunState(run.run.state) ||
        run.run.execution !== 'dispatch_started'
      )
        continue;
      if (
        (await this.settleRun(automationInputId(run.automationRunId))) !==
        undefined
      )
        settled.push(run.automationRunId);
    }
    return settled;
  }

  // 【補足】run レコードの現在のリビジョン（無ければ 0）。次のコミットは +1 したリビジョンで行う。
  private revisionOf(runId: string): number {
    return (
      this.store.authority.extensionRecord('automation_run', runId)?.revision ??
      0
    );
  }

  /**
   * The result a mutation's operation identity already landed, if any: the
   * committed revision, or the honored no-op marker. The replay verifies
   * the operation's target and, for defines, its content — another request
   * under the same identity is a conflict, never an answer.
   *
   * 日本語
   * 変更操作の操作 ID で既に確定した結果があれば返す: コミット済みのリビジョン、または受理済みの no-op マーカー。
   * 再生では操作の対象を検証し、define なら内容も検証する — 同じ識別子の下の別リクエストは衝突であり、決して回答にはしない。
   *
   * 【補足】prior.kind === 'record' はリビジョンをコミットした操作、それ以外は commitOperationReplayed で
   * 記録した no-op マーカー。同じ commandId が別の操作名で使われていれば即衝突とする。
   */
  private async mutationReplay(
    operation: 'defineSchedule' | 'retireSchedule',
    operationId: string,
    scheduleId: string,
    definition: unknown | null,
  ): Promise<AutomationDefineResult | undefined> {
    const prior = this.store.authority.committedExtensionOperation(
      operation,
      operationId,
    );
    if (prior === undefined) {
      const other =
        this.store.authority.committedExtensionOperationByCommandId(
          operationId,
        );
      if (other !== undefined && other.operation !== operation) {
        throw new AutomationOperationConflictError(
          operationId,
          `it answers for ${other.operation}, not ${operation}`,
        );
      }
      return undefined;
    }
    // 【補足】戻り値型 `never` は「必ず例外を投げて戻らない」ことを表す。
    const conflict = (reason: string): never => {
      throw new AutomationOperationConflictError(operationId, reason);
    };
    if (prior.kind === 'record') {
      if (prior.result.recordId !== scheduleId)
        conflict(`it answers for ${prior.result.recordId}, not ${scheduleId}`);
      const record = await this.scheduleOf(prior.result.recordRef);
      await this.assertReplayContent(operationId, definition, record, conflict);
      return {
        schedule: record,
        revision: prior.result.revision,
        replayed: true,
      };
    }
    if (prior.recordId !== scheduleId)
      conflict(`it answers for ${prior.recordId}, not ${scheduleId}`);
    const record = await this.scheduleOf(prior.recordRef);
    await this.assertReplayContent(operationId, definition, record, conflict);
    return {
      schedule: record,
      revision: prior.revision,
      replayed: true,
    };
  }

  /**
   * The replayed define must ask for what the operation committed, and
   * nothing else: the requested fields merged over the committed
   * definition must digest as that definition.
   *
   * 日本語
   * 再生された define は、その操作がコミットした内容そのものを求めていなければならない: 要求フィールドをコミット済み定義に
   * マージした結果のダイジェストが、その定義のダイジェストと一致しなければならない。
   */
  private async assertReplayContent(
    operationId: string,
    definition: unknown | null,
    recorded: Schedule,
    conflict: (reason: string) => never,
  ): Promise<void> {
    if (definition === null) return;
    // Read the committed prompt outside the validation try: a store HTTP
    // or transport fault here is infrastructure, not a conflict — the
    // route keeps it retryable as a 503, it is never the request's shape.
    // コミット済みプロンプトの読み込みは検証の try の外で行う: ここでのストアの HTTP 障害や通信障害はインフラの問題で
    // あって衝突ではない — ルートはそれを再試行可能な 503 として扱い、リクエストの形の問題にはしない。
    const prompt = await this.promptOf(recorded);
    let merged: AutomationDefinition;
    try {
      merged = assertAutomationDefinition(definition, {
        goal: recorded.goal,
        cron: recorded.cron,
        timezone: recorded.timezone,
        prompt,
        sessionMode: recorded.sessionMode,
        overlap: recorded.overlap,
        catchUp: recorded.catchUp,
        catchUpLimit: recorded.catchUpLimit,
        enabled: recorded.enabled,
        gate: recorded.gate,
      });
    } catch (error) {
      conflict(`its definition does not stand (${(error as Error).message})`);
    }
    if (automationDefinitionDigest(merged!) !== recorded.definitionDigest) {
      conflict('its definition is not the one the operation committed');
    }
  }

  /** The record body a committed operation carries, read from its ref. （コミット済み操作が持つレコード本文を、その参照から読む。） */
  private async scheduleOf(
    recordRef: ManagedSessionDurableRef,
  ): Promise<Schedule> {
    const bytes = await this.store.resources.read(recordRef);
    return parseScheduleRecord(
      parseManagedSessionRecordJson(
        bytes.toString('utf8'),
        MANAGED_SESSION_LIMITS.maxEventBytes,
      ),
    );
  }

  private async commitSchedule(
    record: Schedule,
    operation: string,
    operationId: string,
  ): Promise<void> {
    await this.store.authority.commitExtensionRecord(
      {
        operation,
        commandId: operationId,
        sessionKey: this.key,
        contentDigest: digest(record),
      },
      { domain: 'schedule', record },
      TRUSTED,
    );
  }

  // 【補足】run レコードをコミットする。コマンド ID は `<runId>:<revision>` で、同じリビジョンの再コミットは
  // authority 側で冪等に扱われる【推測】。input を渡すと、入力（と wake）が同じトランザクションでコミットされる。
  private async commitRun(
    record: AutomationRun,
    revision: number,
    operation: string,
    input?: ManagedSessionInputRequest,
  ): Promise<void> {
    await this.store.authority.commitExtensionRecord(
      {
        operation,
        commandId: `${record.automationRunId}:${revision}`,
        sessionKey: this.key,
        contentDigest: digest(record),
      },
      {
        domain: 'automation_run',
        record,
        ...(input === undefined ? {} : { input }),
      },
      TRUSTED,
    );
  }

  // 【補足】直列化ヘルパー。前の操作の完了を待ってから work を実行し、その結果を呼び出し元へ返す。
  // チェーン（this.writes）側は成功・失敗とも undefined に変換し、ある操作の失敗が後続の操作を巻き込まないようにする。
  // JavaScript はシングルスレッドだが await を挟むと処理が交互に進むため、レコードの読み→書きを守るのに必要。
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writes.then(work);
    this.writes = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
