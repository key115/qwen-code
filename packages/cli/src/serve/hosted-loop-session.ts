/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed（Hosted）セッションにおける /loop の「自己ペース型」
// 起床（wakeup）を管理する HostedLoopSession を提供する。起床は独立したスケジューラではなく、
// セッションのジャーナル（イベントログ）に source='loop'・notBefore（発火時刻）付きの入力として
// 登録され、ウェイクポンプ（hosted-harness-session/wake-scheduler.ts）が時刻到来後に配信する。
// 主な利用箇所:
// - hosted-harness-session/session-open.ts: セッションごとに new HostedLoopSession(...) を生成
// - hosted-workspace-tool-turn.ts: モデルのツール呼び出し（loop_wakeup / cron_list / cron_delete）
//   から arm() / list() / cancel() を呼ぶ
// - hosted-cron-session.ts: cron 一覧・削除で list() / cancel() を併用
// - hosted-harness-session/wake-scheduler.ts: 発火時に expandFireText() / markLoopDelivered()
import { createHash, randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  clampWakeupSeconds,
  WAKEUP_MAX_SECONDS,
  WAKEUP_MIN_SECONDS,
} from '@qwen-code/qwen-code-core/services/cronScheduler.js';
import {
  LoopTickResolver,
  detectLoopSentinel,
  detectAutonomousSentinel,
  type LoopTickResult,
} from '@qwen-code/qwen-code-core/skills/bundled/loop/loop-tick-resolver.js';
import {
  keepAliveRearm,
  CRON_REARM,
  AUTONOMOUS_SENTINEL_DYNAMIC,
} from '@qwen-code/qwen-code-core/skills/bundled/loop/autonomous-loop.js';
import type {
  LocalManagedSessionAuthority,
  ManagedSessionInputRequest,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { MANAGED_AUTOMATION_LIMITS } from '@qwen-code/qwen-code-core/managed-runtime/managed-automation-operations.js';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
  type ManagedSessionEvent,
  type ManagedSessionKey,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { pendingSessionInputs } from './hosted-wake-intake.js';
import { wakeHasPriorAttempt } from './hosted-monitor-wake.js';

// The self-paced arm of /loop for Managed Sessions: a wakeup is a Session
// journal input (source `loop`, `notBefore` fire time), never a schedule
// record or a second scheduler. This funnel owns the local tool's semantics
// — clamp, default heartbeat, single unfired pending, replacement, the 24h
// chain cap, cancel — made durable and atomic on the journal. See
// docs/design/2026-11-10-managed-loop-wakeup.md.
//
// 日本語
// Managed セッション向け /loop の自己ペース型の部分: 起床はセッションのジャーナル入力
// （source は `loop`、`notBefore` に発火時刻）であり、スケジュールレコードでも第二のスケジューラでも
// ない。この集約点（funnel）がローカルツールの意味論 —— 待ち時間のクランプ、既定のハートビート、
// 未発火の保留を常に 1 件だけにすること、置き換え、24 時間のチェーン上限、キャンセル —— を担い、
// それらをジャーナル上で永続的かつアトミックに実現する。
// 詳細は docs/design/2026-11-10-managed-loop-wakeup.md を参照。

/** The `source` of every loop wakeup input, as the wake pump admits it. （ウェイクポンプが受け付ける、すべてのループ起床入力の `source` 値） */
export const LOOP_INPUT_SOURCE = 'loop';
/** The local tool's prompt schema cap. （ローカルツールのプロンプトスキーマ上の最大文字数） */
export const LOOP_PROMPT_MAX_CHARS = 10000;
/** The local wakeup chain budget (WAKEUP_CHAIN_MAX_AGE_MS). （ローカル版と同じ起床チェーンの持続上限 = 24 時間） */
export const LOOP_CHAIN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The deployment gate (decision 8), `qwen.managed-agent.loop.enabled`. It
 * gates arming only and defaults off until the acceptance evidence lands:
 * an already-armed wakeup still fires and stays listable/cancellable, since
 * the pump delivers journal inputs regardless of the tool surface.
 *
 * 日本語
 * デプロイ単位のゲート（設計判断 8）`qwen.managed-agent.loop.enabled`。これは「起床の登録（arm）」
 * だけを制御し、受け入れ検証の証拠が揃うまでは既定でオフ。既に登録済みの起床は引き続き発火し、
 * 一覧・キャンセルも可能なまま。ポンプはツールの公開状態に関係なくジャーナル入力を配信するため。
 * 【補足】環境変数 QWEN_MANAGED_AGENT_LOOP_ENABLED が文字列 'true' のときだけ有効。
 */
export function isHostedLoopArmingEnabled(): boolean {
  return process.env['QWEN_MANAGED_AGENT_LOOP_ENABLED'] === 'true';
}

/** The arm-time classifier review (decision 9): scheduling future model
 * input is side-effectful, so the continuation is vetted before it is
 * admitted, and the verdict rides the arm's admission resource.
 *
 * 日本語
 * 登録時の分類器（classifier）レビュー（設計判断 9）: 将来のモデル入力を予約することは副作用を
 * 伴うため、継続プロンプトは受け入れ前に審査され、その判定結果は登録時のアドミッション
 * リソースに記録される。
 * 【補足】以下 3 つの型は「分類器への入力」「判定結果」「分類器関数そのもの」を表す。
 */
export interface HostedLoopClassifierInput {
  readonly delaySeconds: number;
  readonly prompt: string;
  readonly reason: string;
}
export interface HostedLoopClassifierVerdict {
  readonly allowed: boolean;
  readonly reason: string | null;
  /** A transient classifier outage, distinct from an explicit denial: a
   * fire-time re-review treats it as a no-op re-arm tick (the loop survives)
   * rather than settling the loop dead.
   *
   * 日本語
   * 分類器の一時的な障害を示す（明示的な拒否とは区別する）。発火時の再審査では、ループを
   * 終了させるのではなく「何もせず再登録するだけのティック」として扱い、ループを存続させる。 */
  readonly unavailable?: boolean;
}
// 【補足】分類器は「入力を受け取り判定を Promise で返す関数」の型エイリアス（Java の関数型インターフェース相当）。
export type HostedLoopClassifier = (
  input: HostedLoopClassifierInput,
) => Promise<HostedLoopClassifierVerdict>;

// 【補足】HostedLoopSession が依存するストアの最小インターフェース。テストで差し替えやすいよう、
// 実体（LocalManagedSessionAuthority など）から必要なメソッドだけを抜き出している。
// - authority: ジャーナル（イベントログ）への入力投入・実行イベント追記・イベント読み出し
//   `LocalManagedSessionAuthority['submitInput']` はインデックスアクセス型で、元クラスのメソッド型を流用する
// - resources: 永続リソース（入力本文・アドミッション記録・ターン結果）の保存と読み出し
// - sink.project(): ジャーナルを投影したチャット記録（トランスクリプト）を取得する
export interface HostedLoopStore {
  readonly authority: {
    readonly committedSequence: number;
    submitInput: LocalManagedSessionAuthority['submitInput'];
    appendExecutionEvent: LocalManagedSessionAuthority['appendExecutionEvent'];
    eventsInSequenceRange(
      from: number,
      to: number,
    ): readonly ManagedSessionEvent[];
  };
  readonly resources: {
    publish(kind: string, bytes: Buffer): Promise<ManagedSessionDurableRef>;
    read(ref: ManagedSessionDurableRef): Promise<Buffer>;
  };
  readonly sink: {
    project(): Promise<ChatRecord[]>;
  };
}

// 【補足】HostedLoopSession のオプション。classify は登録時の分類器、cwd は作業ディレクトリ、
// now はテストで時刻を固定するための注入ポイント（省略時は Date.now）。
export interface HostedLoopSessionOptions {
  readonly classify: HostedLoopClassifier;
  readonly cwd: string;
  readonly now?: () => number;
  /**
   * Fire-time re-review of the resolved sentinel content (decision 5). The
   * arm-time classifier reviewed the sentinel constant, not the file text, so
   * a fire whose resolved content is a full (first/changed) delivery is
   * re-reviewed before it runs; a denial settles the input
   * `loop_admission_denied`. Omitted → a full delivery is refused rather than
   * run unreviewed (fail closed). Steady-state short reminders are not
   * re-reviewed.
   *
   * 日本語
   * 解決後のセンチネル（sentinel）内容に対する発火時の再審査（設計判断 5）。登録時の分類器は
   * センチネル定数を審査しただけでファイル本文は見ていないため、解決結果が完全配信（初回または
   * 内容変更あり）となる発火は実行前に再審査する。拒否されたら入力を `loop_admission_denied` で
   * 確定する。省略時は、完全配信を未審査で実行せず拒否する（フェイルクローズ）。
   * 定常状態の短いリマインダーは再審査しない。
   */
  readonly classifyFire?: HostedLoopClassifier;
}

/** Transient loop.md read failures that owe a no-op re-arm tick, not a thrown
 * turn (mirrors the interactive resolver's transient set).
 *
 * 日本語
 * loop.md 読み込み時の一時的な失敗コード。これらはターンを例外終了させず、何もせず再登録する
 * ティックで扱う（対話モードのリゾルバーの一時エラー集合と同じ）。 */
const LOOP_TRANSIENT_FS_CODES: readonly string[] = [
  'EACCES',
  'EIO',
  'EBUSY',
  'EPERM',
  'EISDIR',
  'ENOTDIR',
];

/** The outcome of a successful arm, mirroring the local tool's answer. （登録成功時の結果。ローカルツールの応答と同じ形） */
export interface LoopWakeupArm {
  /** The input/turn id, `loop:<wakeupId>`; cron_delete routes it back. （入力/ターン ID。cron_delete はこの ID で対象を指定する） */
  readonly id: string;
  readonly fireAt: number;
  readonly clampedDelaySeconds: number;
  readonly wasClamped: boolean;
  /** The unfired input this arm replaced, or null. （この登録で置き換えた未発火入力の ID。なければ null） */
  readonly replacedId: string | null;
}

/** An arm refusal the model can act on (empty/oversized prompt, denied
 * admission, or an exhausted chain).
 *
 * 日本語
 * モデルが対処可能な登録拒否（空/長すぎるプロンプト、受け入れ拒否、チェーン上限到達）。
 * 【補足】ツール実行側（hosted-workspace-tool-turn.ts）はこの例外だけを捕捉し、メッセージを
 * エラーのツール結果（convertToFunctionErrorResponse）としてモデルへ返す。 */
export class LoopWakeupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LoopWakeupError';
  }
}

// 【補足】値を JSON 化して SHA-256 の 16 進文字列にする。コマンドの contentDigest
// （冪等性チェック用の内容ハッシュ）に使う。
function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// 【補足】1 セッション分のループ起床を管理するクラス。
// 公開 API（arm / cancel / list）は serial() で直列化され、ジャーナルの読み取り→判断→書き込みが
// 並行実行で競合しないようにしている。
export class HostedLoopSession {
  // 【補足】直列化用の Promise チェーンの末尾。新しい処理はこの後ろに繋がれる（簡易的な非同期ミューテックス）。
  private writes: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  // Per-Session fire-time resolver: its delivered-content cache scopes to this
  // conversation, so a fresh Session (restart) re-delivers the full guidance
  // and resetResolverCache() (compaction) does the same.
  // 日本語: セッション単位の発火時リゾルバー。配信済み内容のキャッシュはこの会話に閉じるので、
  // 新しいセッション（再起動）では完全なガイダンスが再配信され、resetResolverCache()（履歴圧縮時）
  // でも同様になる。
  private loopResolver: LoopTickResolver | undefined;

  // 【補足】コンストラクタ引数に `private readonly` を付けると、TypeScript ではそのまま同名の
  // フィールド宣言＋代入になる（パラメータプロパティ）。Java のようにフィールドを別途書く必要がない。
  constructor(
    private readonly store: HostedLoopStore,
    private readonly key: ManagedSessionKey,
    private readonly options: HostedLoopSessionOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  // 【補足】LoopTickResolver を遅延生成して返す。QWEN_HOME が設定されていれば
  // グローバル Qwen ディレクトリ、なければ OS のホームディレクトリをホームとして渡す。
  private resolver(): LoopTickResolver {
    if (!this.loopResolver) {
      const homeQwenDir = Storage.getGlobalQwenDir();
      const qwenHome = process.env['QWEN_HOME'];
      const homeDir = os.homedir();
      this.loopResolver = new LoopTickResolver({
        projectRoot: this.options.cwd,
        homeDir:
          (qwenHome ? homeQwenDir : homeDir) || path.dirname(homeQwenDir),
        homeQwenDir,
        // A Hosted Workspace is not a trusted folder (the Hosted trust model
        // pins workspaceTrusted false), so the repo-controlled project
        // `.qwen/loop.md` is never read; only the user-owned home/global file
        // or the absent-file tick. An untrusted workspace's project loop.md
        // must not feed the model.
        // 日本語: Hosted ワークスペースは信頼済みフォルダではない（Hosted の信頼モデルは
        // workspaceTrusted を false に固定する）ため、リポジトリ側が制御できるプロジェクトの
        // `.qwen/loop.md` は決して読まない。読むのはユーザー所有のホーム/グローバルのファイルか、
        // ファイルが無い場合のティックだけ。信頼されていないワークスペースの loop.md をモデルに
        // 渡してはならない（プロンプトインジェクション対策）。
        allowProjectFile: () => false,
      });
    }
    return this.loopResolver;
  }

  /** Forget the delivered-content cache so the next fire re-delivers the full
   * guidance — called when the Session history is compacted (fresh context).
   *
   * 日本語
   * 配信済み内容のキャッシュを破棄し、次回の発火で完全なガイダンスを再配信させる。
   * セッション履歴が圧縮（コンパクション）され、コンテキストが新しくなったときに呼ばれる
   * （例: hosted-harness-session/takeover-routes.ts）。 */
  resetResolverCache(): void {
    this.loopResolver?.resetCache();
  }

  /** Commit the last expanded tick once it has reached the model, so a tick
   * aborted between expansion and delivery cannot poison the cache into a
   * dangling short reminder.
   *
   * 日本語
   * 直近に展開したティックがモデルに届いた時点でキャッシュに確定させる。展開から配信の間に
   * 中断されたティックがキャッシュを汚し、本文が未配信なのに短いリマインダーだけが送られる
   * 状態にならないようにするため（wake-scheduler.ts から呼ばれる）。 */
  markLoopDelivered(): void {
    this.loopResolver?.markDelivered();
  }

  /**
   * Fire-time sentinel expansion (decision 5). A non-sentinel prompt passes
   * through untouched (`expanded: false`, so the delivery does not commit the
   * resolver cache). A `loop.md` / autonomous sentinel is expanded by the
   * shared resolver (trust-gated, byte-capped, absent→autonomous,
   * transient→no-op re-arm). A full (first/changed) delivery is re-reviewed
   * by the fire-time classifier before it runs: an explicit denial settles
   * the input `loop_admission_denied` and returns null so the pump skips it
   * (ending the loop), while a transient classifier outage delivers a no-op
   * re-arm tick so the loop survives to retry on the next fire.
   *
   * 日本語
   * 発火時のセンチネル展開（設計判断 5）。センチネルでないプロンプトはそのまま通す
   * （`expanded: false` なので配信してもリゾルバーキャッシュは確定しない）。`loop.md` /
   * 自律（autonomous）センチネルは共有リゾルバーで展開する（信頼ゲート・バイト上限あり、
   * ファイル無し→自律モード、一時エラー→何もしない再登録）。完全配信（初回/変更あり）は
   * 実行前に発火時分類器で再審査する。明示的に拒否されたら入力を `loop_admission_denied` で
   * 確定して null を返し、ポンプはそれをスキップする（ループ終了）。分類器の一時障害なら
   * 何もしない再登録ティックを配信し、次の発火で再試行できるようループを存続させる。
   * 【補足】戻り値: { text: 実際にモデルへ送る文字列, expanded: キャッシュ確定対象か } または null。
   */
  async expandFireText(
    turnId: string,
    text: string,
  ): Promise<{ text: string; expanded: boolean } | null> {
    // 【補足】まず loop.md 型センチネルを判定し、該当しなければ自律型センチネルを判定する。
    // どちらでもなければ通常プロンプトとして素通しする。
    const loopMode = detectLoopSentinel(text);
    const autonomousMode = loopMode ? null : detectAutonomousSentinel(text);
    if (!loopMode && !autonomousMode) return { text, expanded: false };
    const resolver = this.resolver();
    let tick: LoopTickResult;
    if (loopMode) {
      try {
        tick = await resolver.resolve(loopMode, false);
      } catch (cause) {
        // 【補足】dynamic モードで一時的な FS エラー（権限・I/O など）なら例外にせず
        // 「一時エラー用ティック」を作って続行する。それ以外のエラーは再スローする。
        const code = (cause as NodeJS.ErrnoException).code ?? 'unknown';
        if (loopMode === 'dynamic' && LOOP_TRANSIENT_FS_CODES.includes(code)) {
          tick = resolver.buildTransientErrorTick(loopMode, false, code);
        } else {
          throw cause;
        }
      }
    } else {
      // 【補足】`!` は非 null アサーション。loopMode が null の分岐なので autonomousMode は必ず値を持つ。
      tick = resolver.resolveAutonomous(autonomousMode!);
    }
    // Re-review only a full delivery: steady-state unchanged content (the
    // short reminder) was already reviewed when it first delivered full.
    // 日本語: 再審査するのは完全配信のときだけ。定常状態の変化なし内容（短いリマインダー）は
    // 最初に完全配信したときに審査済みだから。
    // 【補足】classifyFire が無い場合は「拒否」とみなす（フェイルクローズ）。
    if (tick.full) {
      const verdict = this.options.classifyFire
        ? await this.options.classifyFire({
            delaySeconds: 0,
            prompt: tick.modelText,
            reason: 'loop fire-time sentinel re-review',
          })
        : {
            allowed: false,
            reason: 'No fire-time classifier for loop expansion.',
          };
      if (!verdict.allowed) {
        if (verdict.unavailable) {
          // A transient outage must not end the loop: deliver a no-op re-arm
          // tick so the next fire re-reviews and retries. The re-arm sentinel
          // matches the loop's family (loop.md vs autonomous). The guidance
          // was NOT delivered, so the resolver cache must not be committed
          // (expanded: false) — otherwise the next fire would send a dangling
          // short reminder for content the model never received.
          // 日本語: 一時障害でループを終わらせてはならない。何もしない再登録ティックを配信し、
          // 次の発火で再審査・再試行させる。再登録用センチネルはループの系統（loop.md か
          // 自律型か）に合わせる。ガイダンスは配信されていないのでリゾルバーキャッシュを確定しては
          // ならない（expanded: false）。さもないと、モデルが一度も受け取っていない内容について
          // 次回の発火で宙ぶらりんの短いリマインダーを送ってしまう。
          const rearmText = loopMode
            ? resolver.buildClassifierOutageTick(loopMode).modelText
            : (() => {
                // Match the autonomous family's pacing: a cron-paced loop must
                // not be told to self-arm the dynamic sentinel (that would
                // change its pacing); the recurring cron fires the next tick.
                // 日本語: 自律系のペース配分に合わせる。cron ペースのループに dynamic センチネルの
                // 自己登録を指示してはならない（ペース配分が変わってしまう）。次のティックは
                // 定期 cron が発火する。
                const heading = `# Autonomous loop tick${
                  autonomousMode === 'dynamic' ? ' (dynamic pacing)' : ''
                }`;
                const rearm =
                  autonomousMode === 'cron'
                    ? CRON_REARM
                    : keepAliveRearm(AUTONOMOUS_SENTINEL_DYNAMIC);
                return `${heading}\nThe fire-time classifier is temporarily unavailable. Treat this as a no-op tick. ${rearm}`;
              })();
          return { text: rearmText, expanded: false };
        }
        // 【補足】明示的な拒否: 入力を cancelled として確定し、null でポンプにスキップさせる。
        await this.settleLoopTurn(turnId, 'loop_admission_denied');
        return null;
      }
    }
    return { text: tick.modelText, expanded: true };
  }

  /**
   * Arms (or re-arms) the single unfired wakeup. A re-arm replaces the
   * unfired pending input in the same transaction that commits the new one;
   * a firing input (its turn already started) is never replaced. An arm
   * past the 24h chain budget is refused AND drops the unfired pending, so
   * a rejected re-arm leaves nothing behind (the local drop-before-check).
   *
   * 日本語
   * 単一の未発火起床を登録（または再登録）する。再登録では、新しい入力をコミットするのと同じ
   * トランザクションで未発火の保留入力を置き換える。発火中の入力（ターンが既に開始済み）は
   * 置き換えない。24 時間のチェーン予算を超える登録は拒否され、さらに未発火の保留も破棄するので、
   * 拒否された再登録は何も残さない（ローカル版と同じ「確認前に破棄」方式）。
   */
  arm(params: {
    delaySeconds: number;
    prompt: string;
    reason?: string;
  }): Promise<LoopWakeupArm> {
    return this.serial(() => this.armUnserialized(params));
  }

  /**
   * Cancels a pending wakeup by its `loop:<wakeupId>` id. Idempotent: an id
   * that is not pending answers false. A wakeup whose turn already started
   * belongs to recovery and is refused (false), never settled model-free.
   *
   * 日本語
   * `loop:<wakeupId>` 形式の ID で保留中の起床をキャンセルする。冪等: 保留中でない ID には
   * false を返す。ターンが既に開始された起床はリカバリー処理の管轄なので拒否（false）し、
   * モデルを介さずに確定させることはしない。
   */
  cancel(id: string): Promise<boolean> {
    return this.serial(() => this.cancelUnserialized(id));
  }

  /**
   * The pending unfired loop wakeups for the union cron_list surface: id,
   * fire time, and the continuation prompt read from the input envelope.
   * The fixed-interval sibling's cron jobs join this list when it lands.
   *
   * 日本語
   * cron_list の統合一覧に出す、保留中かつ未発火のループ起床: ID、発火時刻、入力エンベロープから
   * 読んだ継続プロンプト。固定間隔版（兄弟機能）の cron ジョブは、それが実装された時点でこの一覧に
   * 加わる。
   * 【補足】未発火の保留は常に最大 1 件なので、戻り値は空配列か 1 要素の配列になる。
   */
  list(): Promise<
    Array<{ id: string; fireAt: number | null; prompt: string }>
  > {
    return this.serial(async () => {
      const events = this.store.authority.eventsInSequenceRange(
        1,
        this.store.authority.committedSequence,
      );
      const projected = await this.store.sink.project();
      const unfired = this.unfiredPending(projected, events);
      if (unfired === undefined) return [];
      let prompt = '';
      if (unfired.contentRef !== undefined) {
        try {
          const ref = assertManagedSessionDurableRef(
            unfired.contentRef,
            'loop wakeup input',
          );
          const bytes = await this.store.resources.read(ref);
          const body = JSON.parse(bytes.toString('utf8')) as {
            text?: unknown;
          };
          if (typeof body.text === 'string') prompt = body.text;
        } catch {
          // A wakeup whose envelope cannot be read still lists by id and
          // fire time; the prompt is display-only.
          // 日本語: エンベロープを読めない起床でも ID と発火時刻で一覧には出す。
          // プロンプトは表示専用なので空でよい。
          prompt = '';
        }
      }
      return [{ id: unfired.turnId, fireAt: unfired.notBefore, prompt }];
    });
  }

  private async armUnserialized(params: {
    delaySeconds: number;
    prompt: string;
    reason?: string;
  }): Promise<LoopWakeupArm> {
    // 【補足】登録処理の手順:
    // 1. デプロイゲートとプロンプト（空・長さ）を検証
    // 2. 待ち秒数をクランプ（最小/最大に丸める）し、クランプされたかを記録
    // 3. 分類器で継続プロンプトを審査（拒否なら例外）
    // 4. 入力エンベロープのサイズ上限を確認
    // 5. 24 時間チェーン上限を確認（超過なら未発火分を破棄して例外）
    // 6. 入力本文とアドミッション記録をリソースとして保存し、置き換え対象と共に submitInput で
    //    アトミックにジャーナルへ書き込む
    if (!isHostedLoopArmingEnabled()) {
      throw new LoopWakeupError(
        'Loop wakeups are disabled on this deployment (set QWEN_MANAGED_AGENT_LOOP_ENABLED=true in the Harness environment).',
      );
    }
    const prompt = params.prompt.trim();
    if (prompt.length === 0) {
      throw new LoopWakeupError('Loop wakeup prompt must not be empty.');
    }
    if (prompt.length > LOOP_PROMPT_MAX_CHARS) {
      throw new LoopWakeupError(
        `Loop wakeup prompt exceeds ${LOOP_PROMPT_MAX_CHARS} characters.`,
      );
    }
    // 【補足】clampWakeupSeconds は core の cronScheduler.ts と共通のクランプ処理。
    // wasClamped は「丸め後の値が範囲外、または非有限値（NaN/Infinity）だった」ことを示す。
    const clampedDelaySeconds = clampWakeupSeconds(params.delaySeconds);
    const roundedDelaySeconds = Number.isFinite(params.delaySeconds)
      ? Math.round(params.delaySeconds)
      : params.delaySeconds;
    const wasClamped =
      !Number.isFinite(params.delaySeconds) ||
      roundedDelaySeconds < WAKEUP_MIN_SECONDS ||
      roundedDelaySeconds > WAKEUP_MAX_SECONDS;
    const reason = params.reason?.trim() ?? '';

    // Decision 9: nothing fires that was not admitted. The verdict rides
    // the admission resource so a fire-time sentinel re-review can compare.
    // 日本語: 設計判断 9 —— 受け入れられていないものは何も発火しない。判定結果はアドミッション
    // リソースに記録され、発火時のセンチネル再審査で比較できるようにする。
    const verdict = await this.options.classify({
      delaySeconds: clampedDelaySeconds,
      prompt,
      reason,
    });
    if (!verdict.allowed) {
      throw new LoopWakeupError(
        `Loop wakeup admission denied: ${verdict.reason ?? 'classifier refused the continuation.'}`,
      );
    }

    const envelope = Buffer.from(JSON.stringify({ text: prompt }), 'utf8');
    if (envelope.byteLength > MANAGED_AUTOMATION_LIMITS.maxInputBytes) {
      throw new LoopWakeupError(
        'Loop wakeup envelope exceeds the input size limit.',
      );
    }

    const now = this.now();
    const fireAt = now + clampedDelaySeconds * 1000;
    const events = this.store.authority.eventsInSequenceRange(
      1,
      this.store.authority.committedSequence,
    );
    // 【補足】チェーンの起点（anchor）は最初のループ入力の受付時刻。まだ無ければ今を起点にする。
    const anchor = firstLoopInputOccurredAt(events) ?? now;
    const projected = await this.store.sink.project();
    const unfired = this.unfiredPending(projected, events);

    // Drop-before-check: a refused re-arm must leave no unfired wakeup, or
    // the stale one (its fire time now past) would fire one iteration past
    // the 24h limit. A firing input is never dropped.
    // 日本語: 確認前に破棄 —— 拒否された再登録は未発火の起床を残してはならない。残すと、
    // 古い起床（発火時刻が既に過去）が 24 時間制限を 1 回分超えて発火してしまう。
    // 発火中の入力は決して破棄しない。
    if (fireAt > anchor + LOOP_CHAIN_MAX_AGE_MS) {
      if (unfired !== undefined) {
        await this.settleLoopTurn(unfired.turnId, 'loop_chain_expired');
      }
      throw new LoopWakeupError(
        'Loop wakeup chain exceeded the 24h session limit. ' +
          'Omit loop_wakeup to end this loop, or start a new session.',
      );
    }

    const wakeupId = randomUUID();
    const id = `${LOOP_INPUT_SOURCE}:${wakeupId}`;
    const contentRef = await this.store.resources.publish(
      'managed-input',
      envelope,
    );
    const admissionRef = await this.store.resources.publish(
      'managed-admission',
      Buffer.from(
        JSON.stringify({
          requestedDelaySeconds: params.delaySeconds,
          clampedDelaySeconds,
          reason,
          classifier: { allowed: verdict.allowed, reason: verdict.reason },
        }),
        'utf8',
      ),
    );
    // 【補足】inputId と turnId を同じ `loop:<uuid>` にし、notBefore で発火時刻を指定する。
    // ウェイクポンプは notBefore を過ぎるまでこの入力を配信しない。
    const input: ManagedSessionInputRequest = {
      inputId: id,
      turnId: id,
      source: LOOP_INPUT_SOURCE,
      contentRef,
      deadline: null,
      admissionRef,
      wakeReason: 'input',
      notBefore: fireAt,
    };
    let replacement:
      | {
          turnId: string;
          stopReason: string;
          resultRef: ManagedSessionDurableRef;
        }
      | undefined;
    if (unfired !== undefined) {
      replacement = {
        turnId: unfired.turnId,
        stopReason: 'loop_replaced',
        resultRef: await this.publishCancelledResult(
          unfired.turnId,
          'loop_replaced',
        ),
      };
    }
    // 【補足】新規入力の投入と既存未発火入力の置き換え（loop_replaced での確定）を
    // 1 回の submitInput で行い、ジャーナル上でアトミックにする。
    await this.store.authority.submitInput(
      {
        operation: 'submitInput',
        commandId: `loop-arm:${wakeupId}`,
        sessionKey: this.key,
        contentDigest: digest({ id, fireAt, prompt, reason }),
      },
      input,
      replacement,
    );
    return {
      id,
      fireAt,
      clampedDelaySeconds,
      wasClamped,
      replacedId: unfired?.turnId ?? null,
    };
  }

  // 【補足】キャンセル本体: ジャーナル上で保留中の loop 入力を探し、トランスクリプトに
  // 実行試行の痕跡（wakeHasPriorAttempt）が無ければ loop_cancelled で確定する。
  private async cancelUnserialized(id: string): Promise<boolean> {
    const events = this.store.authority.eventsInSequenceRange(
      1,
      this.store.authority.committedSequence,
    );
    const pending = pendingSessionInputs(events).find(
      (input) => input.turnId === id && input.source === LOOP_INPUT_SOURCE,
    );
    if (pending === undefined) return false;
    const projected = await this.store.sink.project();
    if (wakeHasPriorAttempt(projected, id)) return false;
    await this.settleLoopTurn(id, 'loop_cancelled');
    return true;
  }

  /**
   * The single unfired pending loop input: pending on the journal and with
   * no prior attempt in the transcript. A firing input (prior attempt) is
   * excluded — it belongs to its running turn and the recovery fleet.
   *
   * 日本語
   * 単一の未発火保留ループ入力: ジャーナル上で保留中であり、かつトランスクリプトに過去の実行試行が
   * ないもの。発火中の入力（過去の試行あり）は除外する —— それは実行中のターンとリカバリー処理の
   * 管轄だから。
   */
  private unfiredPending(
    projected: ReadonlyArray<{ readonly daemonPromptId?: string }>,
    events: readonly ManagedSessionEvent[],
  ) {
    return pendingSessionInputs(events)
      .filter((input) => input.source === LOOP_INPUT_SOURCE)
      .find((input) => !wakeHasPriorAttempt(projected, input.turnId));
  }

  /** A model-free cancelled settle, committed by the authority (no
   * activation fence), with the reader-facing turn-result body the fence
   * demands. The fixed turn:<turnId> event id refuses a turn already
   * settled.
   *
   * 日本語
   * モデルを介さない「cancelled」での確定。authority がコミットし（アクティベーションフェンス無し）、
   * フェンスが要求する読み手向けのターン結果本文を添える。イベント ID を `turn:<turnId>` に固定して
   * いるため、既に確定済みのターンは二重確定が拒否される。
   * 【補足】ジャーナルに 'turn.settled' イベントを追記する。stopReason は
   * loop_admission_denied / loop_chain_expired / loop_cancelled のいずれか。 */
  private async settleLoopTurn(
    turnId: string,
    stopReason: string,
  ): Promise<void> {
    const resultRef = await this.publishCancelledResult(turnId, stopReason);
    await this.store.authority.appendExecutionEvent(
      {
        operation: 'settleLoopTurn',
        commandId: `loop-settle:${randomUUID()}`,
        sessionKey: this.key,
        contentDigest: resultRef.digest,
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: `turn:${turnId}`,
        sessionKey: this.key,
        kind: 'turn.settled',
        occurredAt: this.now(),
        payload: {
          turnId,
          outcome: 'cancelled',
          stopReason,
          resultRef,
          usageRef: null,
          pendingOwnersRef: null,
        },
      }),
      { class: 'authority' },
    );
  }

  // 【補足】キャンセルされたターンの結果（system/turn_result 形式の ChatRecord）を
  // 'managed-turn-result' リソースとして保存し、その参照を返す。
  private publishCancelledResult(
    turnId: string,
    stopReason: string,
  ): Promise<ManagedSessionDurableRef> {
    const settle: ChatRecord = {
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: this.key.sessionId,
      timestamp: new Date(this.now()).toISOString(),
      type: 'system',
      cwd: this.options.cwd,
      version: 'hosted-harness/1',
      subtype: 'turn_result',
      systemPayload: {
        promptId: turnId,
        state: 'cancelled',
        stopReason,
        endedAt: this.now(),
      },
    };
    return this.store.resources.publish(
      'managed-turn-result',
      Buffer.from(JSON.stringify(settle), 'utf8'),
    );
  }

  // 【補足】非同期処理を直列化するヘルパー（ジェネリクス <T> は Java と同様の型引数）。
  // 前の処理が成功しても失敗しても次の処理を実行し、チェーン自体は失敗で途切れないよう
  // writes には結果を握りつぶした Promise を保存する。呼び出し元には work の結果/例外をそのまま返す。
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writes.then(work);
    this.writes = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

/** The chain anchor: the occurredAt of the first committed loop input,
 * stable across restarts; a cancel does not reset it.
 *
 * 日本語
 * チェーンの起点: 最初にコミットされたループ入力の occurredAt。再起動しても変わらず、
 * キャンセルしてもリセットされない。 */
function firstLoopInputOccurredAt(
  events: readonly ManagedSessionEvent[],
): number | undefined {
  for (const event of events) {
    if (
      event.kind === 'input.accepted' &&
      event.payload['source'] === LOOP_INPUT_SOURCE
    ) {
      return event.occurredAt;
    }
  }
  return undefined;
}
