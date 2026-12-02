/**
 * cron_create tool — creates a new cron job (in-session or durable).
 *
 * 日本語
 * cron_create ツール ―― 新しい cron ジョブ（セッション内限定、または永続（durable））を作成する。
 */

// 【補足】このファイルの役割: モデルが「X 時にリマインドして」「5 分ごとに確認して」のような依頼を
// 受けたときに、将来のある時刻にプロンプトをキュー投入する定期/単発ジョブを登録するツール。
// - 登録: packages/core/src/config/config.ts で isCronEnabled() のときに遅延登録される。
// - 実際のスケジューリングは packages/core/src/services/cronScheduler.ts の CronScheduler
//   （create() / createDurable()）が行い、永続ジョブは packages/core/src/services/cronTasksFile.ts のファイルに書かれる。
// - 「現在の会話に束縛」モード（sessionMode: 'current'）では、`qwen serve` デーモン経由で
//   packages/cli/src/acp-integration/session/Session.ts が登録する作成関数を使う。
// - ゲート（gate）は発火のたびにモデル外で実行されるシェルコマンドで、詳細は
//   packages/core/src/services/cron-gate.ts。無人実行されるため権限確認（Monitor ツールと同じ exec ダイアログ）が重要。
// - 関連ツール: cron-list.ts（一覧）、cron-delete.ts（削除）。

import type {
  ToolCallConfirmationDetails,
  ToolConfirmationOutcome,
  ToolConfirmationPayload,
  ToolExecuteConfirmationDetails,
  ToolInvocation,
  ToolResult,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { buildPermissionCheckContext } from '../core/permission-helpers.js';
import type { PermissionDecision } from '../permissions/types.js';
import { parseCron, nextFireTime } from '../utils/cronParser.js';
import { humanReadableCron } from '../utils/cronDisplay.js';
import { CRON_TASKS_DISPLAY_PATH } from '../services/cronTasksFile.js';
import {
  CRON_GATE_TIMEOUT_MS,
  gateCommandError,
} from '../services/cron-gate.js';
import { promptIdContext } from '../utils/promptIdContext.js';
import { getErrorMessage } from '../utils/errors.js';
import {
  buildShellExecWarnings,
  getCommandRoot,
  normalizeMonitorCommand,
} from '../utils/shell-utils.js';
import { extractCommandRules } from '../utils/shellAstParser.js';

/** "1 day" / "7 days" / "0.5 days". Callers handle the Infinity case. （日数を "1 day" / "7 days" / "0.5 days" の形に整形する。Infinity（無期限）の場合の扱いは呼び出し側の責任） */
function formatDays(days: number): string {
  return days === 1 ? '1 day' : `${days} days`;
}

/**
 * Expiry paragraph for the tool description. The max age comes from config
 * (settings / QWEN_CODE_CRON_MAX_AGE_DAYS) at construction time —
 * changing it requires a restart, so baking it into the static
 * description is safe. Infinity (setting 0) disables expiry.
 *
 * 日本語
 * ツール説明文に入れる「有効期限」の段落。最大日数はツール生成時に設定
 * （settings / 環境変数 QWEN_CODE_CRON_MAX_AGE_DAYS）から取る ―― 変更には再起動が必要なので、
 * 静的な説明文に埋め込んでも安全。Infinity（設定値 0）は期限切れを無効にする。
 * 【補足】この文はモデルに「ユーザーに期限を伝えよ」と指示するプロンプトの一部になる。
 */
function recurringExpiryBlurb(maxAgeDays: number): string {
  if (!Number.isFinite(maxAgeDays)) {
    return (
      'Recurring tasks never auto-expire in this configuration — they keep ' +
      'firing until deleted with CronDelete. Tell the user the job runs ' +
      'until cancelled when scheduling recurring jobs.'
    );
  }
  const span = formatDays(maxAgeDays);
  return (
    `Recurring tasks auto-expire after ${span} — they fire one final time, ` +
    'then are deleted. This bounds how long a forgotten schedule keeps ' +
    `firing. Tell the user about the ${span} limit when scheduling ` +
    'recurring jobs.'
  );
}

// 【補足】モデルから渡される引数。cron は 5 フィールドの cron 式（ローカル時刻）、prompt は発火時に
// キュー投入する指示文、recurring は既定 true（定期）、durable は既定 false（メモリのみ）、
// sessionMode は文字列リテラルのユニオン型（'unbound' | 'current' のどちらかしか取れない。Java の enum に近い）。
export interface CronCreateParams {
  cron: string;
  prompt: string;
  recurring?: boolean;
  durable?: boolean;
  sessionMode?: 'unbound' | 'current';
  /** Shell command run at each fire, outside the model; see cron-gate.ts. （発火のたびにモデル外で実行されるシェルコマンド。cron-gate.ts 参照） */
  gate?: string;
}

// 【補足】1 回の cron_create 呼び出し。ツールスケジューラから権限判定（getDefaultPermission）→
// 必要なら確認ダイアログ（getConfirmationDetails）→ 実行（execute）の順に呼ばれる。
class CronCreateInvocation extends BaseToolInvocation<
  CronCreateParams,
  ToolResult
> {
  /** The exec dialog for the gate was answered with a proceed outcome. （ゲート用の exec ダイアログに「続行」系の回答があったか） */
  private gateConfirmed = false;

  constructor(
    private config: Config,
    params: CronCreateParams,
  ) {
    super(params);
  }

  getDescription(): string {
    const gate = this.params.gate ? ` [gate: ${this.params.gate}]` : '';
    return `${this.params.cron}: ${this.params.prompt}${gate}`;
  }

  /**
   * A gate is a shell command that will run unattended, so its dialog is
   * the exec dialog `Monitor` shows for the same command — the command, its
   * root and `Monitor(...)` rules — so that "always allow" saves a rule that
   * also lets the scheduler run it after a restart. The command shown is the
   * string the scheduler persists and runs, not Monitor's re-spelled spawn
   * command. Without a gate the generic info dialog stands.
   *
   * 日本語
   * ゲートは無人で実行されるシェルコマンドなので、その確認ダイアログは同じコマンドに対して `Monitor` が
   * 出す exec ダイアログ（コマンド、そのルートコマンド、`Monitor(...)` ルール）と同じにする。こうすると
   * 「常に許可」で保存されるルールが、再起動後にスケジューラがそのコマンドを実行することも許可する。
   * 表示するコマンドは、スケジューラが保存して実行する文字列そのものであり、Monitor が書き直した
   * 起動用コマンドではない。ゲートが無ければ汎用の情報ダイアログのままにする。
   * 【補足】手順: 1) ゲートを正規化 2) シェル AST から権限ルール候補を抽出（失敗時はコマンド全体を 1 ルールに）
   * 3) 警告（無人実行である旨 + 危険なシェル構文の警告）を付けた exec ダイアログを返す
   * 4) onConfirm で proceed_* が選ばれたら gateConfirmed を立てる（後で assertGateApproved() が参照）。
   */
  override async getConfirmationDetails(
    abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    const gate = this.params.gate?.trim();
    if (!gate) return super.getConfirmationDetails(abortSignal);
    const normalized = normalizeMonitorCommand(gate);
    let permissionRules: string[] = [];
    try {
      permissionRules = [
        ...new Set(await extractCommandRules(normalized.safetyCommand)),
      ].map((rule) => `Monitor(${rule})`);
    } catch {
      // Conservative fallback below: a rule for the whole command.
      // 下で保守的なフォールバックを行う: コマンド全体に対する 1 つのルール。
    }
    if (permissionRules.length === 0) {
      permissionRules = [`Monitor(${normalized.safetyCommand})`];
    }
    const details: ToolExecuteConfirmationDetails = {
      type: 'exec',
      title: 'Schedule a gated task',
      command: gate,
      rootCommand: getCommandRoot(normalized.safetyCommand) ?? gate,
      permissionRules,
      warnings: [
        `Runs unattended on this schedule (${humanReadableCron(this.params.cron)}) without further approval; the task prompt runs only when the command prints output.`,
        ...(buildShellExecWarnings(normalized.safetyCommand, gate) ?? []),
      ],
      onConfirm: async (
        outcome: ToolConfirmationOutcome,
        _payload?: ToolConfirmationPayload,
      ) => {
        // Every approving outcome is a `proceed_*` value; cancel is not.
        // 承認系の結果はすべて `proceed_*` という値で、キャンセルはそうではない。
        if (String(outcome).startsWith('proceed_')) this.gateConfirmed = true;
      },
    };
    return details;
  }

  /**
   * An explicit deny of the gate as a `monitor` command refuses the task in
   * every mode and over the dialog: the runner checks deny before anything
   * else at each fire, so such a task could only ever be blocked.
   *
   * Otherwise a bare `cron_create` allow rule, saved when this tool could
   * not run shell commands, must not approve a gate on its own. When no
   * dialog ran and the mode would have asked, the gate has to pass as a
   * `monitor` command: a saved `Monitor(...)`/`Bash(...)` rule or the
   * read-only check.
   *
   * Yolo mode confirms nothing, and the gate runs unattended in yolo mode
   * anyway. Auto mode's safety net is the classifier, which sees the gate in
   * its input — unless that bare allow rule took the allow fast path around
   * it, in which case nobody has looked at the command and it is held to the
   * default-mode check.
   *
   * 日本語
   * ゲートを `monitor` コマンドとして明示的に拒否（deny）するルールがあれば、どのモードでも、ダイアログでの
   * 承認があってもタスクを拒否する: ランナーは毎回の発火時に何よりも先に deny をチェックするので、
   * そのようなタスクは必ずブロックされるだけになる。
   *
   * それ以外の場合、このツールがシェルコマンドを実行できなかった頃に保存された素の `cron_create` 許可ルールが、
   * 単独でゲートを承認してはならない。ダイアログが出ず、かつそのモードなら確認を求めていたはずの場合、
   * ゲートは `monitor` コマンドとして通る必要がある: 保存済みの `Monitor(...)`/`Bash(...)` ルール、
   * または読み取り専用チェックによって。
   *
   * Yolo モードは何も確認せず、いずれにせよ Yolo モードではゲートは無人実行される。Auto モードの安全網は
   * 分類器（classifier）で、分類器は入力にゲートを含めて判断する ―― ただし、素の許可ルールが分類器を
   * 迂回する「許可の高速経路」を通った場合は誰もコマンドを見ていないので、既定モードと同じチェックを課す。
   *
   * 【補足】判定順: deny → ダイアログ承認済み → YOLO → AUTO（cron_create 自体が allow ルールで
   * 高速通過していなければ分類器が見たので OK）→ monitor として allow なら OK → それ以外は例外。
   * `this.config.getPermissionManager?.()` の `?.()` は「メソッドが存在すれば呼ぶ」オプショナル呼び出し。
   */
  private async assertGateApproved(gate: string): Promise<void> {
    const pm = this.config.getPermissionManager?.();
    const cwd = this.config.getTargetDir();
    const decision = await pm?.evaluate({
      toolName: ToolNames.MONITOR,
      command: gate,
      cwd,
    });
    if (decision === 'deny') {
      throw new Error(
        'The gate command is denied by a permission rule, so the task would be blocked at every fire. Remove that deny rule or choose another command.',
      );
    }
    if (this.gateConfirmed) return;
    const mode = this.config.getApprovalMode();
    if (mode === ApprovalMode.YOLO) return;
    if (mode === ApprovalMode.AUTO) {
      // The same context the permission flow evaluated for this call, so a
      // rule that took the allow fast path there — bare, or scoped to these
      // parameters (`cron_create(prompt:…)`) — is seen here too.
      // この呼び出しで権限フローが評価したのと同じコンテキストを使う。こうすると、そこで許可の高速経路を
      // 通ったルール ―― 素のルールでも、これらのパラメータに絞ったルール（`cron_create(prompt:…)`）でも ――
      // がここでも見える。
      // 【補足】`as unknown as Record<string, unknown>` は型の互換性がない変換を強制する二段階キャスト。
      const toolDecision = await pm?.evaluate(
        buildPermissionCheckContext(
          ToolNames.CRON_CREATE,
          this.params as unknown as Record<string, unknown>,
          cwd,
        ),
      );
      if (toolDecision !== 'allow') return;
    }
    if (decision === 'allow') return;
    throw new Error(
      `The gate command was not confirmed: a saved ${ToolNames.CRON_CREATE} rule does not cover a shell command that runs unattended. Add a Monitor(...) rule for it, or remove that rule so the command can be confirmed.`,
    );
  }

  /**
   * The scheduled prompt fires against the agent at cron-trigger time
   * and executes with full tool access. The CronCreateTool's L3 default
   * must NOT be 'allow', because AUTO mode short-circuits at L4 when
   * `finalPermission === 'allow'` — the classifier never runs and an
   * arbitrary scheduled prompt is silently approved. `'ask'` routes
   * the call through the classifier (or manual approval in DEFAULT).
   *
   * 日本語
   * 予約されたプロンプトは cron の発火時にエージェントに対して実行され、全ツールへのアクセス権を持つ。
   * CronCreateTool の L3（ツール既定）の権限を 'allow' にしてはならない。AUTO モードは
   * `finalPermission === 'allow'` のとき L4 で短絡するため、分類器が一切走らず、任意の予約プロンプトが
   * 黙って承認されてしまう。`'ask'` にすると、呼び出しが分類器（DEFAULT モードでは手動承認）を通る。
   * 【補足】L3 / L4 は権限判定の段階を指す（packages/core/src/core/permissionFlow.ts:
   * L3 = ツール固有の既定権限、L4 = PermissionManager のルールによる上書き）。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  // 【補足】実行の流れ:
  //   1. 引数の既定値を解決（recurring は未指定なら true、durable は明示 true のみ）
  //   2. standalone セッションでの永続ジョブは不可
  //   3. cron 式の構文検証と「実在する日付に一致するか」の検証
  //   4. sessionMode/gate の組み合わせ検証とゲート承認チェック
  //   5. current モードならデーモンの作成関数、それ以外はローカルの CronScheduler でジョブ作成
  //   6. モデル向け（保存先・期限・ゲートの説明付き）とユーザー向けの結果文を組み立てる
  // 例外はすべて catch して error 付きの ToolResult に変換する（モデルにエラー内容を伝えるため）。
  async execute(): Promise<ToolResult> {
    const recurring = this.params.recurring !== false;
    const durable = this.params.durable === true;
    const useCurrentSession = this.params.sessionMode === 'current';
    const prompt = this.params.prompt.trim();
    const gate = this.params.gate?.trim() || undefined;

    if (durable && this.config.getSessionSourceType?.() === 'standalone') {
      const message =
        'Durable cron jobs are not supported in standalone sessions.';
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message },
      };
    }

    const scheduler = this.config.getCronScheduler();

    try {
      // Validate cron expression before creating the job
      // ジョブを作る前に cron 式を検証する
      parseCron(this.params.cron);
      // Reject expressions that parse but never match a real date
      // (e.g. "0 0 30 2 *") — otherwise the job would be accepted and
      // silently never fire. Throws with a clear message.
      // 構文としては正しいが実在する日付に一致しない式（例: "0 0 30 2 *" = 2 月 30 日）を拒否する ――
      // さもないとジョブが受理されたまま黙って一度も発火しない。分かりやすいメッセージ付きで例外を投げる。
      nextFireTime(this.params.cron, new Date());

      if (useCurrentSession && !durable) {
        throw new Error(
          'Current-session scheduling requires durable: true because session-only jobs cannot survive a daemon session switch.',
        );
      }
      // A one-shot has no next slot: a quiet gate would consume it with
      // nothing delivered and no trace.
      // 単発ジョブには次のスロットが無い: ゲートが何も出力しないと、何も届けず痕跡も残さずに消費されてしまう。
      if (gate && !recurring) {
        throw new Error(
          'A gate needs a recurring task: a one-shot whose gate prints nothing would be consumed with nothing delivered. Schedule it recurring (it still auto-expires) and delete it when done.',
        );
      }
      if (gate) await this.assertGateApproved(gate);

      let job: { id: string; cronExpr: string };
      if (useCurrentSession) {
        // 【補足】current モード: デーモン（`qwen serve`）経由でこの会話に束縛したタスクを作る。
        // creator は packages/cli/src/acp-integration/session/Session.ts がデーモン稼働時のみ登録する関数。
        // promptId は AsyncLocalStorage（promptIdContext）から取得する、現在処理中のプロンプトの ID。
        const creator = this.config.getCurrentSessionScheduledTaskCreator();
        const promptId = promptIdContext.getStore();
        if (!creator || !promptId) {
          throw new Error(
            'current_session_scheduling_unavailable: Current-session scheduling requires an active daemon prompt.',
          );
        }
        const created = await creator({
          cron: this.params.cron,
          prompt,
          recurring,
          promptId,
          ...(gate ? { gate } : {}),
        });
        // A daemon that predates gated tasks stored the task without its
        // gate: left alone it would run the prompt at every slot.
        // ゲート付きタスクに未対応の古いデーモンは、タスクをゲート無しで保存してしまう: 放置すると毎スロットで
        // プロンプトが実行される。そのため削除してエラーにする（削除にも失敗したらその旨を伝える）。
        if (gate && created.gate !== gate) {
          try {
            await scheduler.removeDurable(
              created.id,
              this.config.getSessionId(),
            );
          } catch (error) {
            throw new Error(
              `current_session_gate_unsupported: The daemon stored task ${created.id} without its gate, and removing it failed (${getErrorMessage(error)}): it runs the prompt at every slot until deleted with cron_delete.`,
            );
          }
          throw new Error(
            'current_session_gate_unsupported: The daemon stored the task without its gate, so it was removed. Restart `qwen serve` on the current version, or schedule the gated task without sessionMode "current".',
          );
        }
        // The daemon writes the task and this session's scheduler installs
        // it on its next reload; carry the confirmation over to that job.
        // タスクはデーモンが書き込み、このセッションのスケジューラは次の再読み込みでそれを組み込む。
        // 今回の確認（承認）をそのジョブへ引き継ぐ。
        if (gate) {
          scheduler.approveGate(created.id, gate, this.config.getSessionId());
        }
        job = { id: created.id, cronExpr: created.cron };
      } else {
        // 【補足】通常モード: durable ならファイルにも書く createDurable()（非同期）、
        // そうでなければメモリ上のみの create()（同期）を使う。
        const created = durable
          ? await scheduler.createDurable(
              this.params.cron,
              prompt,
              recurring,
              gate,
            )
          : scheduler.create(this.params.cron, prompt, recurring, gate);
        // The command was confirmed just now (dialog, classifier or a
        // permissive mode); the runner trusts that until a restart, where a
        // saved rule or the approval mode decides instead.
        // コマンドはたった今確認された（ダイアログ、分類器、または許可的なモードで）。ランナーは再起動までは
        // それを信頼し、再起動後は保存済みのルールか承認モードが代わりに判断する。
        if (gate) created.gateApproved = true;
        job = created;
      }

      // 【補足】ここから結果文の組み立て。returnDisplay はユーザー向けの 1 行、llmContent はモデル向けで、
      // 保存先・自動期限切れ・ゲートの動作を説明し、モデルがユーザーに正しく伝えられるようにする。
      const display = humanReadableCron(job.cronExpr);
      const returnDisplay = `Scheduled ${job.id} (${display})${durable ? ' [durable]' : ''}${useCurrentSession ? ' [current conversation]' : ''}${gate ? ' [gated]' : ''}`;

      const where = durable
        ? `Persisted to ${CRON_TASKS_DISPLAY_PATH}${useCurrentSession ? ' and bound to the current conversation' : ''}`
        : 'Session-only (not written to disk, dies when Qwen Code exits)';
      const maxAgeDays = this.config.getCronRecurringMaxAgeDays();
      const expiry = Number.isFinite(maxAgeDays)
        ? `Auto-expires after ${formatDays(maxAgeDays)}. Use CronDelete to cancel sooner.`
        : 'Never auto-expires. Use CronDelete to cancel.';
      const gateNote = gate
        ? ` Gate: \`${gate}\` runs at each fire; the prompt is delivered only when it prints output, a silent run costs no turn, and a failing run is reported once, not at every fire.`
        : '';
      const llmContent =
        (recurring
          ? `Scheduled recurring job ${job.id} (${job.cronExpr}). ${where}. ` +
            expiry
          : `Scheduled one-shot task ${job.id} (${job.cronExpr}). ${where}. ` +
            'It will fire once then auto-delete.') + gateNote;

      return { llmContent, returnDisplay };
    } catch (error) {
      const message = getErrorMessage(error);
      return {
        llmContent: `Error creating cron job: ${message}`,
        returnDisplay: message,
        error: { message },
      };
    }
  }
}

export class CronCreateTool extends BaseDeclarativeTool<
  CronCreateParams,
  ToolResult
> {
  static readonly Name = ToolNames.CRON_CREATE;

  // 【補足】ツールの説明文（下記の長い文字列）はモデルへのプロンプトそのもの。cron 式の書き方、単発/定期の
  // 使い分け、:00/:30 を避ける（全ユーザーの要求が同時刻に集中して API に負荷がかかるのを防ぐ）指示、
  // 永続化・セッション束縛・ゲート・実行時の挙動・期限切れを説明している。
  constructor(private config: Config) {
    // Resolved once: each call re-reads/re-parses the env var and an
    // invalid value would warn on every call site below.
    // 一度だけ解決する: 呼び出すたびに環境変数を読み直して解析し、不正な値なら下の各使用箇所で毎回警告が出てしまうため。
    const maxAgeDays = config.getCronRecurringMaxAgeDays();
    super(
      CronCreateTool.Name,
      ToolDisplayNames.CRON_CREATE,
      'Schedule a prompt to be enqueued at a future time. Use for both recurring schedules and one-shot reminders.\n\n' +
        'Uses standard 5-field cron in the user\'s local timezone: minute hour day-of-month month day-of-week. "0 9 * * *" means 9am local — no timezone conversion needed.\n\n' +
        '## One-shot tasks (recurring: false)\n\n' +
        'For "remind me at X" or "at <time>, do Y" requests — fire once then auto-delete.\n' +
        'Pin minute/hour/day-of-month/month to specific values:\n' +
        '  "remind me at 2:30pm today to check the deploy" → cron: "30 14 <today_dom> <today_month> *", recurring: false\n' +
        '  "tomorrow morning, run the smoke test" → cron: "57 8 <tomorrow_dom> <tomorrow_month> *", recurring: false\n\n' +
        '## Recurring jobs (recurring: true, the default)\n\n' +
        'For "every N minutes" / "every hour" / "weekdays at 9am" requests:\n' +
        '  "*/5 * * * *" (every 5 min), "0 * * * *" (hourly), "0 9 * * 1-5" (weekdays at 9am local)\n\n' +
        '## Avoid the :00 and :30 minute marks when the task allows it\n\n' +
        'Every user who asks for "9am" gets `0 9`, and every user who asks for "hourly" gets `0 *` — which means requests from across the planet land on the API at the same instant. When the user\'s request is approximate, pick a minute that is NOT 0 or 30:\n' +
        '  "every morning around 9" → "57 8 * * *" or "3 9 * * *" (not "0 9 * * *")\n' +
        '  "hourly" → "7 * * * *" (not "0 * * * *")\n' +
        '  "in an hour or so, remind me to..." → pick whatever minute you land on, don\'t round\n\n' +
        'Only use minute 0 or 30 when the user names that exact time and clearly means it ("at 9:00 sharp", "at half past", coordinating with a meeting). When in doubt, nudge a few minutes early or late — the user will not notice, and the fleet will.\n\n' +
        '## Durability\n\n' +
        'By default (durable: false) the job lives only in this Qwen Code session — nothing is written to disk, and the job is gone when Qwen Code exits. ' +
        `Pass durable: true to write to ${CRON_TASKS_DISPLAY_PATH} so the job survives restarts. ` +
        'Only use durable: true when the user explicitly asks for persistence ("keep doing this every day", "set this up permanently"). ' +
        'Most "remind me in 5 minutes" requests should stay session-only.\n\n' +
        '## Session binding\n\n' +
        'By default (sessionMode: "unbound") a durable task stays unbound and uses the existing per-project scheduler owner; it does not reuse this conversation. ' +
        'Use sessionMode: "current" only when the user explicitly wants future runs to continue in this conversation. ' +
        'Current-session mode requires durable: true and an active daemon-backed prompt.\n\n' +
        '## Gate (optional)\n\n' +
        'Pass gate: a shell command run at each fire, outside the model, from the project directory. It decides whether the fire reaches you: nothing on stdout and exit 0 = the fire is skipped (no turn, nothing recorded); output = the fire is delivered with the output appended after the prompt, marked as data; a non-zero exit or a timeout = reported once, then counted until the command succeeds again or is blocked. ' +
        'Use it for watches that are usually quiet ("every 2 minutes, check this PR"): the command keeps its own cursor and prints only what changed, and the prompt says what to do with the output. The command is confirmed like a Monitor command when the task is created and then runs unattended. Write the prompt as instructions, not as a slash command. A gate needs a recurring task (a one-shot whose gate is quiet would be consumed with nothing delivered).\n\n' +
        '## Runtime behavior\n\n' +
        'Jobs only fire while the REPL is idle (not mid-query). The scheduler adds a small deterministic jitter on top of whatever you pick: recurring tasks fire up to 10% of their period late (max 15 min); one-shot tasks landing on :00 or :30 fire up to 90 s early. Picking an off-minute is still the bigger lever.\n\n' +
        `${recurringExpiryBlurb(maxAgeDays)}\n\n` +
        'Returns a job ID you can pass to CronDelete.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          cron: {
            type: 'string',
            description:
              'Standard 5-field cron expression in local time: "M H DoM Mon DoW" (e.g. "*/5 * * * *" = every 5 minutes, "30 14 28 2 *" = Feb 28 at 2:30pm local once).',
          },
          prompt: {
            type: 'string',
            description: 'The prompt to enqueue at each fire time.',
          },
          recurring: {
            type: 'boolean',
            description:
              `true (default) = fire on every cron match until deleted${
                Number.isFinite(maxAgeDays)
                  ? ` or auto-expired after ${formatDays(maxAgeDays)}`
                  : ''
              }. ` +
              'false = fire once at the next match, then auto-delete. Use false for "remind me at X" one-shot requests with pinned minute/hour/dom/month.',
          },
          durable: {
            type: 'boolean',
            description: `true = persist to ${CRON_TASKS_DISPLAY_PATH} and survive restarts. false (default) = in-memory only, dies when Qwen Code exits. Use true only when the user asks the task to survive across sessions.`,
          },
          sessionMode: {
            type: 'string',
            enum: ['unbound', 'current'],
            description:
              'unbound (default) = preserve the existing unbound durable scheduler behavior. current = bind a durable task to this daemon conversation; requires durable: true.',
          },
          gate: {
            type: 'string',
            description: `Shell command run at each fire, outside the model. Prints nothing and exits 0 = the fire is skipped and no turn runs. Prints output = the fire is delivered with the output. Exits non-zero or runs longer than ${CRON_GATE_TIMEOUT_MS / 1000} s = reported once, not at every fire.`,
          },
        },
        required: ['cron', 'prompt'],
        additionalProperties: false,
      },
      true, // isOutputMarkdown （出力を Markdown として描画する）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
      true, // shouldDefer — scheduling is infrequent （スケジュール登録は頻度が低いので遅延ロード）
      false, // alwaysLoad （常時ロードはしない）
      'cron schedule reminder recurring timer',
    );
  }

  protected createInvocation(
    params: CronCreateParams,
  ): ToolInvocation<CronCreateParams, ToolResult> {
    return new CronCreateInvocation(this.config, params);
  }

  // 【補足】実行前の引数検証。prompt が空でないこと、gate があれば cron-gate.ts の gateCommandError() で
  // 空コマンド・長さ上限などを検査する。エラー文字列を返すと実行されない。
  protected override validateToolParamValues(
    params: CronCreateParams,
  ): string | null {
    if (!params.prompt || params.prompt.trim() === '') {
      return 'Parameter "prompt" must be a non-empty string.';
    }
    if (params.gate !== undefined) {
      const gateError = gateCommandError(params.gate);
      if (gateError) return `Parameter "gate" ${gateError}.`;
    }
    return null;
  }

  /**
   * Forward the prompt and cadence to the classifier. The scheduled
   * prompt will be enqueued and executed against the agent at fire-time,
   * so it must go through the same scrutiny as a direct command. Without
   * this override the default projection returns `''` and the classifier
   * sees `cron_create({})` — blind to what the agent will be asked to
   * do in 8 hours.
   *
   * 日本語
   * プロンプトと周期を分類器（Auto モードの安全判定）に渡す。予約されたプロンプトは発火時にキュー投入され
   * エージェントに対して実行されるので、直接のコマンドと同じ審査を通す必要がある。このオーバーライドが
   * 無いと既定の射影は `''` を返し、分類器には `cron_create({})` しか見えない ―― 8 時間後にエージェントが
   * 何を頼まれるのか分からない状態になる。
   * 【補足】未指定の引数は execute() と同じ既定値で埋めて渡す（`??` は null/undefined のときだけ右辺を使う演算子）。
   */
  override toAutoClassifierInput(
    params: CronCreateParams,
  ): Record<string, unknown> {
    return {
      cron: params.cron,
      prompt: params.prompt,
      recurring: params.recurring ?? true,
      durable: params.durable ?? false,
      sessionMode: params.sessionMode ?? 'unbound',
      // The gate is a shell command that will run unattended on the schedule.
      // ゲートはスケジュールどおりに無人実行されるシェルコマンドなので、分類器にも見せる。
      ...(params.gate ? { gate: params.gate } : {}),
    };
  }
}
