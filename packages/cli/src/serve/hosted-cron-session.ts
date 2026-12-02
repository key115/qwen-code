/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_AUTOMATION_LIMITS,
  assertAutomationDefinition,
  type AutomationDefinition,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-automation-operations.js';
import { ManagedSessionRecordError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { nextFireTime } from '@qwen-code/qwen-code-core/utils/cronParser.js';
import type {
  ManagedAutomationDefinitionInput,
  ManagedAutomationPage,
  ManagedAutomationResult,
  ManagedPublicAutomation,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type {
  HostedLoopClassifier,
  HostedLoopSession,
} from './hosted-loop-session.js';

// The fixed-interval arm of /loop for Managed Sessions: cron_create creates
// an H6 definition through the control plane's internal Session-scoped route
// (never the funnel alone — the scanner only reads the mirror row), and the
// union cron_list/cron_delete cover both the definitions and the self-paced
// sibling's pending wakeup. See docs/design/2026-11-10-managed-loop-schedule.md.
//
// 日本語
// Managed Session 向け /loop の「固定間隔」側の実装。cron_create はコントロールプレーンの
// Session スコープ内部ルートを通じて H6 定義を作成する（funnel 単独では作らない —
// スキャナーはミラー行しか読まないため）。cron_list/cron_delete は和集合（union）として、
// 定義と、自己ペース型の兄弟機能（loop_wakeup）の保留中ウェイクアップの両方を扱う。
// docs/design/2026-11-10-managed-loop-schedule.md を参照。
//
// 【補足】このファイルの役割: モデルが呼ぶ cron_create / cron_list / cron_delete ツールの
// ホスト側実装 HostedCronSession を提供する。
// - 生成元: packages/cli/src/serve/hosted-harness-session/session-open.ts（session.crons）
// - 呼び出し元: packages/cli/src/serve/hosted-workspace-tool-turn.ts（各 cron ツールの実行処理）
// - 兄弟機能: packages/cli/src/serve/hosted-loop-session.ts（一回限りの loop_wakeup）
// 作成時には (1) 引数の検証、(2) cron 式が実際に発火するかの確認、(3) 権限分類器
// （classifier）による審査、を経てからコントロールプレーンへ登録する。

/** The narrow store-channel slice the cron funnel commits through. （cron funnel がコミットに使う、ストアチャネルの最小限の部分） */
export interface HostedCronStore {
  automationsCreate(
    definition: ManagedAutomationDefinitionInput,
    idempotencyKey: string,
  ): Promise<ManagedAutomationResult>;
  automationsList(
    cursor?: string,
    limit?: number,
  ): Promise<ManagedAutomationPage>;
  automationsRetire(
    automationId: string,
    idempotencyKey: string,
  ): Promise<ManagedAutomationResult>;
}

/** The local cron_create tool's arguments, mapped onto the definition. （ローカルの cron_create ツールの引数。定義へマッピングされる） */
export interface HostedCronCreateParams {
  readonly cron: string;
  readonly prompt: string;
  readonly recurring?: boolean;
  readonly durable?: boolean;
  readonly timezone?: string;
  readonly gate?: string;
}

/** A refusal the model can act on, carrying the typed message. （モデルが対処できる拒否。型付きのメッセージを運ぶ） */
// 【補足】この例外のメッセージはツール結果としてモデルに返され、モデルが引数を直して
// 再試行できるようにする。それ以外の例外はインフラ側の失敗として扱われる【推測】。
export class HostedCronError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostedCronError';
  }
}

export interface HostedCronSessionOptions {
  /** The active turn's permission classifier (the sibling's decision 9). （実行中 Turn の権限分類器。兄弟設計の決定 9） */
  readonly classify: HostedLoopClassifier;
  /** Whether the Session's profile declares a Shell lane. A gate probes
   * through the Shell lane, so a gated create on a files-only profile is
   * refused here — before the classifier runs — instead of after the control
   * plane's 409. Defaults to true for callers without a profile surface.
   * （Session のプロファイルが Shell レーンを宣言しているか。gate は Shell レーン経由で
   * 判定コマンドを実行するため、ファイル操作のみのプロファイルで gate 付き作成をすると、
   * コントロールプレーンの 409 を受ける前に、分類器の実行よりも先にここで拒否する。
   * プロファイル情報を持たない呼び出し元では既定値 true。） */
  readonly shellAvailable?: boolean;
  /** Whether the Session's profile declares loop_wakeup, the one-shot
   * fallback the refusal text may name. Defaults to true.
   * （Session のプロファイルが loop_wakeup を宣言しているか。拒否メッセージが代替として
   * 案内しうる一回限りの手段。既定値 true。） */
  readonly loopWakeupAvailable?: boolean;
}

/** The union list answer: the bound Session's definitions plus the pending
 * unfired wakeup, each wakeup id rendered as cron_delete accepts it.
 * （和集合としての一覧応答: 紐づく Session の定義と、未発火の保留ウェイクアップ。
 * 各ウェイクアップ ID は cron_delete が受け付ける形式で表される。） */
export interface HostedCronList {
  readonly definitions: readonly ManagedPublicAutomation[];
  readonly wakeups: ReadonlyArray<{
    id: string;
    fireAt: number | null;
    prompt: string;
  }>;
}

/** A delete answer routed by id: a definition retire or a wakeup cancel. （ID によって振り分けられる削除応答: 定義の廃止（retire）またはウェイクアップの取り消し） */
// 【補足】`kind` を判別子とする判別共用体（discriminated union）。呼び出し側は
// `if (x.kind === 'definition')` と分岐すると、TypeScript が自動で result/cancelled の
// どちらが存在するかを絞り込む（Java の sealed interface + パターンマッチに近い）。
export type HostedCronDelete =
  | { readonly kind: 'definition'; readonly result: ManagedAutomationResult }
  | { readonly kind: 'wakeup'; readonly cancelled: boolean };

/** The page size covers the per-Session capacity (decision 2); the walk still
 * drains every page so a larger future capacity cannot truncate the union.
 * （ページサイズは Session ごとの容量（決定 2）をカバーする。それでも全ページを読み切るので、
 * 将来容量が増えても和集合が切り詰められることはない。） */
const LIST_PAGE_LIMIT = 100;
const LIST_MAX_PAGES = 64;

export class HostedCronSession {
  constructor(
    private readonly store: HostedCronStore,
    private readonly loops: HostedLoopSession | undefined,
    private readonly options: HostedCronSessionOptions,
  ) {}

  /**
   * Creates a durable recurring definition bound to this Session. The
   * Idempotency-Key derives from the tool execution's identity so a re-drive
   * meets the claim or the replay instead of minting a second definition.
   *
   * 日本語
   * この Session に紐づく永続的な繰り返し定義を作成する。Idempotency-Key はツール実行の
   * 識別子から導出されるため、再実行（re-drive）しても 2 つ目の定義を作らず、
   * 既存の確保（claim）またはリプレイ結果に行き着く。
   *
   * 【補足】処理手順:
   * 1. recurring=false / durable=false / gate 付きだが Shell 無し / 空プロンプト を拒否
   * 2. assertAutomationDefinition で定義を検証（失敗は HostedCronError に変換）
   * 3. nextFireTime で「一度も発火しない cron 式」を拒否
   * 4. 分類器でプロンプトと gate コマンドを審査
   * 5. ワイヤー形式（snake_case）に変換し、`loop:<executionCallId>:create` を冪等キーとして登録
   */
  async create(
    params: HostedCronCreateParams,
    executionCallId: string,
  ): Promise<ManagedAutomationResult> {
    // The deployment gate (automation.enabled) is enforced by the control
    // plane's create route, which answers automation_mode_disabled; list and
    // retire stay available with the gate off (design decision 2).
    // （デプロイ単位のゲート（automation.enabled）はコントロールプレーンの作成ルートが
    // 強制し、automation_mode_disabled を返す。ゲートがオフでも一覧と廃止は利用できる
    // （設計決定 2）。）
    if (params.recurring === false) {
      throw new HostedCronError(
        'A Managed cron schedule must be recurring; one-shot schedules are not supported.' +
          (this.options.loopWakeupAvailable === false
            ? ''
            : ' Use loop_wakeup for a single future wakeup.'),
      );
    }
    if (params.durable === false) {
      throw new HostedCronError(
        'A Managed cron schedule is always durable; durable:false is not supported. Omit durable to keep the schedule until it is cancelled.',
      );
    }
    // A gate probes through the Shell lane; a files-only profile has none.
    // Refuse before the classifier runs so the model gets a profile-named
    // refusal it can act on, not the control plane's re-drivable 409.
    // （gate は Shell レーン経由で判定するが、ファイル操作のみのプロファイルには Shell レーンが無い。
    // 分類器の実行前に拒否し、モデルが対処できる「プロファイル名を挙げた拒否」を返す。
    // コントロールプレーンの再実行可能な 409 にはしない。）
    // 【補足】`!= null` は null と undefined の両方を除外する JavaScript の慣用表現。
    if (params.gate != null && this.options.shellAvailable === false) {
      throw new HostedCronError(
        'A gate requires a Shell lane, which this Session profile does not declare. Create the schedule without a gate.',
      );
    }
    const prompt = params.prompt.trim();
    if (prompt.length === 0) {
      throw new HostedCronError('Cron schedule prompt must not be empty.');
    }
    // The goal is a display label derived from the prompt, bounded
    // independently of the prompt's own (larger) budget.
    // （goal はプロンプトから導出した表示用ラベルで、プロンプト自体の（より大きな）
    // 上限とは独立にバイト数を制限する。）
    const goal = byteTruncate(prompt, MANAGED_AUTOMATION_LIMITS.maxGoalBytes);
    let definition: AutomationDefinition;
    try {
      definition = assertAutomationDefinition({
        goal,
        cron: params.cron,
        timezone: params.timezone ?? 'UTC',
        prompt,
        sessionMode: 'persistent',
        gate: params.gate ?? null,
      });
    } catch (cause) {
      if (cause instanceof ManagedSessionRecordError) {
        throw new HostedCronError(cause.message);
      }
      throw cause;
    }

    // Refuse an expression that parses but can never match a real date
    // (e.g. "0 0 30 2 *"): otherwise the definition commits, occupies one of
    // the 32 live slots, and silently never fires. The daemon's own cron_create
    // applies the same check; it belongs at create time, never per scanner tick.
    // （構文上は正しいが実在の日付に一致しない式（例: "0 0 30 2 *" = 2 月 30 日）を拒否する。
    // さもないと定義がコミットされ、32 個ある有効スロットの 1 つを占有したまま黙って
    // 一度も発火しない。デーモン自身の cron_create も同じ確認をする。この確認は作成時に
    // 行うべきもので、スキャナーの tick ごとに行うものではない。）
    try {
      nextFireTime(definition.cron, new Date());
    } catch {
      throw new HostedCronError(
        `Cron schedule "${definition.cron}" has no matching fire time; it would never run.`,
      );
    }

    // Arm-time review (decision 4): scheduling future model input is
    // side-effectful, so the continuation and the gate command are vetted
    // before the definition is admitted.
    // （設定時の審査（決定 4）: 将来のモデル入力をスケジュールすることは副作用を伴うため、
    // 定義を受け入れる前に継続プロンプトと gate コマンドを審査する。）
    const classifierText =
      definition.gate === null
        ? definition.prompt
        : `${definition.prompt}\nGate command: ${definition.gate}`;
    const verdict = await this.options.classify({
      delaySeconds: 0,
      prompt: classifierText,
      reason: 'cron schedule arm-time review',
    });
    if (!verdict.allowed) {
      throw new HostedCronError(
        `Cron schedule admission denied: ${verdict.reason ?? 'classifier refused the continuation.'}`,
      );
    }

    const wire: ManagedAutomationDefinitionInput = {
      cron: definition.cron,
      prompt: definition.prompt,
      goal: definition.goal,
      timezone: definition.timezone,
      session_mode: 'persistent',
      gate: definition.gate,
    };
    return this.store.automationsCreate(wire, `loop:${executionCallId}:create`);
  }

  /**
   * The union list: every live definition of the bound Session (walking every
   * ledger page; retired definitions are history, not capacity) plus the
   * pending unfired loop wakeup. A create mirrors before it answers, so a
   * list after a create is consistent.
   *
   * 日本語
   * 和集合の一覧: 紐づく Session の有効な定義すべて（台帳の全ページを走査する。
   * 廃止済みの定義は履歴であって容量ではない）と、未発火の保留 loop ウェイクアップ。
   * create は応答前にミラーへ反映するので、create 直後の list は一貫している。
   *
   * 【補足】ページ走査は最大 LIST_MAX_PAGES（64）ページで打ち切る（無限ループ防止）。
   */
  async list(): Promise<HostedCronList> {
    const definitions: ManagedPublicAutomation[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < LIST_MAX_PAGES; page += 1) {
      const answer: ManagedAutomationPage = await this.store.automationsList(
        cursor,
        LIST_PAGE_LIMIT,
      );
      definitions.push(...answer.data);
      if (!answer.hasMore || answer.nextCursor === null) break;
      cursor = answer.nextCursor;
    }
    const wakeups = this.loops ? await this.loops.list() : [];
    return { definitions, wakeups };
  }

  /**
   * Routes by id: a `loop:<wakeupId>` id cancels the pending wakeup through
   * the sibling's journal-only consume; any other id retires the definition
   * (a retired id answers the replay). The retire key derives from the
   * execution identity like the create key.
   *
   * 日本語
   * ID で振り分ける: `loop:<wakeupId>` 形式の ID は兄弟機能のジャーナル専用 consume を
   * 通じて保留ウェイクアップを取り消し、それ以外の ID は定義を廃止する（廃止済み ID には
   * リプレイ結果が返る）。廃止用の冪等キーも create と同様に実行の識別子から導出される。
   */
  async delete(id: string, executionCallId: string): Promise<HostedCronDelete> {
    if (id.startsWith('loop:')) {
      const cancelled = this.loops ? await this.loops.cancel(id) : false;
      return { kind: 'wakeup', cancelled };
    }
    const result = await this.store.automationsRetire(
      id,
      `loop:${executionCallId}:retire`,
    );
    return { kind: 'definition', result };
  }
}

/** A byte-safe truncation for a display label. The cut lands on a code-point
 * boundary so the result re-encodes within the bound: a split sequence would
 * decode to U+FFFD (3 bytes) and could overrun the very limit it truncates to.
 * （表示ラベル用のバイト安全な切り詰め。切断位置はコードポイント境界に合わせるため、
 * 結果を再エンコードしても上限内に収まる。マルチバイト列を途中で切ると U+FFFD
 * （3 バイト）にデコードされ、切り詰め先の上限そのものを超えかねない。）
 * 【補足】packages/cli/src/serve/hosted-workspace-tool-turn.ts からも import されている。 */
export function byteTruncate(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.byteLength <= maxBytes) return value;
  let end = maxBytes;
  // bytes[end] is the first excluded byte; while it is a UTF-8 continuation
  // byte (10xxxxxx) the cut would split a code point, so back up to its start.
  // （bytes[end] は除外される最初のバイト。それが UTF-8 の継続バイト（10xxxxxx）である間は
  // 切断がコードポイントを分割してしまうので、そのコードポイントの先頭まで戻る。）
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}
