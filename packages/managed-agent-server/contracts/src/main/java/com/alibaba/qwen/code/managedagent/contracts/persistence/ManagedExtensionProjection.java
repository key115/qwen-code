package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.fasterxml.jackson.databind.JsonNode;
import org.apache.commons.codec.digest.DigestUtils;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.BiPredicate;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.Predicate;

import static java.util.Map.entry;

/**
 * H0c of #12827: how the control plane keys, chains and projects the Stage H
 * records of managed-extension-record/1. The shared fixtures in
 * packages/core/src/managed-runtime/contracts pin it, and the TypeScript
 * module managed-extension-projection.ts there replays the same cases.
 *
 * 日本語
 * #12827 の H0c。コントロールプレーンが managed-extension-record/1 の
 * Stage H レコードにキーを付け、リビジョンを連結して表示用データを導出する規則。
 * packages/core/src/managed-runtime/contracts の共有フィクスチャで挙動を固定し、
 * 同じ場所の TypeScript モジュール managed-extension-projection.ts でも同じケースを検証する。
 */
public final class ManagedExtensionProjection {
    /** The record bodies defined so far; a slice adds its body here. ofEntries, since Map.of caps ten pairs. （定義済みのレコード本体。各機能の実装時に対応する本体をここに追加する。Map.of は 10 組までなので ofEntries を使う。） */
    public static final Map<String, Body> RECORD_BODIES = Map.ofEntries(
            entry("tool_stage", new Body(record -> null,
                    ManagedToolStageRecords::requireStage,
                    body -> body.get("toolStageId").textValue(),
                    ManagedToolStageRecords::isStart,
                    ManagedToolStageRecords::isSuccessor)),
            entry("hosted_harness_release", new Body(record -> null,
                    ManagedHarnessReleaseRecords::require,
                    body -> HarnessPlacementStore.releaseId(body.path("placementEpoch").asLong()),
                    body -> true, (previous, next) -> false)),
            entry("history_maintenance", new Body(record -> null,
                    ManagedHistoryMaintenanceRecords::requireRecord,
                    body -> body.get("operationId").textValue(),
                    ManagedHistoryMaintenanceRecords::isStart,
                    ManagedHistoryMaintenanceRecords::isSuccessor)),
            entry("monitor_run", new Body(record -> "monitor",
                    ManagedExtensionRecords::requireMonitorRun,
                    body -> body.get("monitorId").textValue(),
                    ManagedExtensionRecords::isMonitorRunStart,
                    ManagedExtensionRecords::isMonitorRunSuccessor)),
            entry("mcp_configuration", new Body(record -> null,
                    ManagedMcpRecords::requireConfiguration,
                    body -> body.get("configurationId").textValue(),
                    ManagedMcpRecords::isConfigurationStart,
                    ManagedMcpRecords::isConfigurationSuccessor)),
            entry("mcp_operation", new Body(record -> null,
                    ManagedMcpRecords::requireOperation,
                    body -> body.get("operationId").textValue(),
                    ManagedMcpRecords::isOperationStart,
                    ManagedMcpRecords::isOperationSuccessor)),
            entry("hook_registration", new Body(record -> null,
                    ManagedHookRecords::requireRegistration,
                    body -> body.get("registrationId").textValue(),
                    ManagedHookRecords::isRegistrationStart,
                    ManagedHookRecords::isRegistrationSuccessor)),
            entry("hook_execution", new Body(record -> null,
                    ManagedHookRecords::requireExecution,
                    body -> body.get("hookExecutionId").textValue(),
                    ManagedHookRecords::isExecutionStart,
                    ManagedHookRecords::isExecutionSuccessor)),
            entry("child_run", new Body(ManagedExtensionRecords::childRunTaskKind,
                    ManagedExtensionRecords::requireChildRun,
                    ManagedExtensionRecords::childRunRecordId,
                    ManagedExtensionRecords::isChildRunStart,
                    ManagedExtensionRecords::isChildRunSuccessor)),
            entry("channel_route", new Body(record -> null,
                    ManagedChannelRecords::requireRoute,
                    body -> body.get("routeId").textValue(),
                    ManagedChannelRecords::isRouteStart,
                    ManagedChannelRecords::isRouteSuccessor)),
            entry("channel_delivery", new Body(record -> "channel_delivery",
                    ManagedChannelRecords::requireDelivery,
                    body -> body.get("deliveryId").textValue(),
                    ManagedChannelRecords::isDeliveryStart,
                    ManagedChannelRecords::isDeliverySuccessor)),
            entry("child_acceptance", new Body(record -> null,
                    ManagedExtensionRecords::requireChildAcceptance,
                    body -> body.get("childRunId").textValue(),
                    ManagedExtensionRecords::isChildAcceptanceStart,
                    ManagedExtensionRecords::isChildAcceptanceSuccessor)),
            entry("schedule", new Body(record -> null,
                    ManagedExtensionRecords::requireScheduleRecord,
                    body -> body.get("scheduleId").textValue(),
                    ManagedExtensionRecords::isScheduleStart,
                    ManagedExtensionRecords::isScheduleSuccessor)),
            entry("automation_run", new Body(record -> "automation_run",
                    ManagedExtensionRecords::requireAutomationRunRecord,
                    body -> body.get("automationRunId").textValue(),
                    ManagedExtensionRecords::isAutomationRunStart,
                    ManagedExtensionRecords::isAutomationRunSuccessor)),
            entry("session_message", new Body(record -> null,
                    ManagedSessionMessageRecords::requireMessage,
                    body -> body.get("messageId").textValue(),
                    ManagedSessionMessageRecords::isMessageStart,
                    ManagedSessionMessageRecords::isMessageSuccessor)),
            entry("session_command", new Body(record -> null,
                    ManagedSessionCommandRecords::requireCommand,
                    body -> body.get("commandId").textValue(),
                    ManagedSessionCommandRecords::isCommandStart,
                    ManagedSessionCommandRecords::isCommandSuccessor)),
            entry("team_state", new Body(record -> null,
                    ManagedTeamRecords::requireState,
                    body -> body.get("teamId").textValue(),
                    ManagedTeamRecords::isStateStart,
                    ManagedTeamRecords::isStateSuccessor)),
            entry("team_task", new Body(record -> null,
                    ManagedTeamRecords::requireTask,
                    body -> body.get("taskId").textValue(),
                    ManagedTeamRecords::isTaskStart,
                    ManagedTeamRecords::isTaskSuccessor)),
            entry("team_message", new Body(record -> null,
                    ManagedTeamRecords::requireMessage,
                    body -> body.get("messageId").textValue(),
                    ManagedTeamRecords::isMessageStart,
                    ManagedTeamRecords::isMessageSuccessor)),
            entry("team_plan", new Body(record -> null,
                    ManagedTeamRecords::requirePlan,
                    body -> body.get("requestId").textValue(),
                    ManagedTeamRecords::isPlanStart,
                    ManagedTeamRecords::isPlanSuccessor)));
    public static final List<String> TASK_STATES = List.of("pending",
            "running", "waiting", "completed", "failed", "cancelled",
            "degraded", "recovery_blocked");
    public static final List<String> TASK_KINDS = List.of("child_agent",
            "workflow", "background_shell", "monitor", "automation_run",
            "channel_delivery");
    public static final List<String> RUNTIME_STATES = List.of("unbound",
            "provisioning", "ready", "draining", "lost");
    /**
     * H4f: the task kinds whose cancel reaches a stop their own record
     * proves. Both child Session kinds ride the child_run stop request —
     * set once on the record and honored by the relay's kind-blind stop
     * arm; workflow joined in the H4f-b slice once its runtime (#13803)
     * made the close cascade's stop of a workflow row a shipped path. The
     * H3 kinds joined once their gates lifted (#13856): their cancel stops
     * the process through the Broker, and the worker's stop-marked end
     * settles the record {@code stop_requested} (A8). A channel delivery
     * (#13746 F3) cancels only while no adapter has claimed it: its
     * cancelRequested flag is its stop request. An automation run stops
     * its own wake Turn and proves cancellation through its cancelled
     * terminal record.
     *
     * 日本語
     * H4f。キャンセルにより処理が停止し、自身のレコードで停止を確認できるタスクの種類。子 Session の
     * 両方の種類は child_run の停止要求を使う。要求はレコードに一度だけ設定され、中継側が種類を問わず処理する。
     * workflow は、Runtime（#13803）がクローズ時の連鎖処理で workflow 行も停止で
     * きるようになった H4f-b で追加した。H3 の種類は有効化後（#13856）に追加した。キャンセルで
     * Broker を通じてプロセスを停止し、停止フラグ付きでワーカーが終了するとレコードは
     * {@code stop_requested} で確定する（A8）。チャネル配送（#13746 F3）は、
     * アダプターが処理権を取得する前だけキャンセルでき、cancelRequested フラグを停止要求とする。
     * 自動化の run は自分の起動用 Turn を停止し、終端レコードの cancelled でキャンセルを確認できる。
     */
    public static final Set<String> CANCELLABLE_TASK_KINDS = Set.of(
            "child_agent", "workflow", "background_shell", "monitor",
            "channel_delivery", "automation_run");
    /** Task states a cancel may still act on: the run has not ended and
     *
     * 日本語
     * キャンセルが効くタスク状態。run が未終了で、復旧時の状態照合も待っていない場合が該当する。
     * is not waiting on recovery reconciliation. */
    private static final Set<String> CANCELLABLE_TASK_STATES = Set.of(
            "pending", "running", "waiting", "degraded");

    /**
     * Run states that mean the work began. A blocked run may still prove
     * that it never started, so it sets no start of its own.
     *
     * 日本語
     * 作業の開始を示す run 状態。blocked の run は後から未開始と判明する可能性があるため、それだけでは開始時刻を設定しない。
     */
    private static final Set<String> STARTED = Set.of("running", "waiting",
            "settled");
    /** Delivery states that still need the dispatcher. （引き続きディスパッチャーの処理を要する配送状態。） */
    private static final Set<String> PENDING_DELIVERY = Set.of("planned",
            "sending", "partial", "accepting", "unknown");

    private ManagedExtensionProjection() {
    }

    /**
     * A record body: how to check it, the identity its revision chain is
     * keyed by, whether it may open a chain and whether it may follow a
     * revision. Every body embeds its run block under {@code run}. The task
     * kind follows the record — a constant for every body so far except
     * {@code child_run}, whose kind follows the body's own {@code kind}
     * field — and is null for a body that projects no task.
     *
     * 日本語
     * レコード本体の検証規則、リビジョン列のキーに使う ID、最初のリビジョンになれる条件、
     * 直前のリビジョンに続ける条件。どの本体も {@code run} に run ブロックを格納する。
     * タスクの種類はレコードから決まり、これまでの本体では {@code child_run} を除いて一定。
     * 例外では本体の {@code kind} フィールドに従う。タスクを生成しない本体では null。
     */
    public record Body(Function<JsonNode, String> taskKindOf,
            Consumer<JsonNode> require, Function<JsonNode, String> recordId,
            Predicate<JsonNode> isStart,
            BiPredicate<JsonNode, JsonNode> isSuccessor) {
    }

    /** The part of SessionTaskView that the record revisions determine. （SessionTaskView のうち、レコードのリビジョンから決まる部分。） */
    public record TaskProjection(String state, String runtimeState,
            Long definitionRevision, long createdAt, Long startedAt,
            Long settledAt) {
    }

    /**
     * The key of one record's revision chain: SHA-256 over the Session ID,
     * the domain and the record's own identity, joined by NUL.
     *
     * 日本語
     * 1 件のレコードのリビジョン列を識別するキー。Session ID、ドメイン、レコード固有の ID を NUL で連結し、SHA-256 を計算する。
     */
    public static String recordKey(String sessionId, String domain,
            String recordId) {
        try {
            return DigestUtils.sha256Hex((sessionId + "\u0000"
                    + domain + "\u0000" + recordId)
                    .getBytes(StandardCharsets.UTF_8));
        } catch (IllegalArgumentException error) {
            throw new IllegalStateException("SHA-256 is unavailable", error);
        }
    }

    public static String taskId(String recordKey) {
        return "task_" + recordKey;
    }

    /**
     * The task view after one more committed revision, from the view before
     * it (null for the first revision), the revision's checked run and the
     * time its domain.committed event occurred. The times come from the
     * journal, so a rebuild yields the same view; a writer's clock may run
     * behind the one before it, so a time never precedes an earlier one.
     *
     * 日本語
     * リビジョン確定後のタスクビューを、直前のビュー（初回は null）、検証済みの run、
     * domain.committed イベントの発生時刻から導出する。時刻はジャーナルから取得するため、
     * 再構築しても同じビューになる。書き手の時計が以前の書き手より遅れている場合も、時刻が直前より前にならないようにする。
     */
    public static TaskProjection project(TaskProjection previous,
            JsonNode run, long occurredAt) {
        return project(previous, run, occurredAt, false);
    }

    /**
     * The same projection with the record's stop request: a stop-requested
     * record whose run is attached ({@code running_attached}) or still
     * provisioning ({@code intent}/{@code dispatch_started}) projects its
     * Runtime as {@code draining}; a lost, terminal or unbound row keeps
     * its own Runtime state (H3's {@code child_run}; every earlier record
     * passes false).
     *
     * 日本語
     * 同じ投影にレコードの停止要求を反映する。停止要求があり、run が接続済み（{@code running_attached}）または
     * 準備中（{@code intent} または {@code dispatch_started}）の場合、
     * Runtime を {@code draining} と表示する。接続を失った行、終端行、未紐付けの行は自身の Runtime
     * 状態を保つ（H3 の {@code child_run} で使用。それ以前のレコードはすべて false を渡す）。
     */
    public static TaskProjection project(TaskProjection previous,
            JsonNode run, long occurredAt, boolean stopRequested) {
        String state = run.get("state").textValue();
        JsonNode definition = run.get("definition");
        long createdAt = previous == null ? occurredAt : previous.createdAt();
        Long startedAt = previous != null && previous.startedAt() != null
                ? previous.startedAt()
                : STARTED.contains(state)
                        ? Long.valueOf(Math.max(occurredAt, createdAt)) : null;
        Long settledAt = previous != null && previous.settledAt() != null
                ? previous.settledAt()
                : ManagedExtensionRecords.TERMINAL.contains(state)
                        ? Long.valueOf(Math.max(occurredAt, startedAt != null
                                ? startedAt : createdAt))
                        : null;
        return new TaskProjection(taskState(state, run.get("reason")),
                runtimeState(run, stopRequested),
                definition.isNull() ? null : definition
                        .get("definitionRevision").decimalValue()
                        .longValueExact(),
                createdAt, startedAt, settledAt);
    }

    /**
     * The actions a task supports now, the same for every caller:
     * {@code cancel} while a cancellable kind's run has not ended, and for
     * a channel delivery only while it is planned (pending): a claimed
     * delivery is already on its way to the provider. The
     * task view advertises this list and a new cancel admission rechecks
     * it under the Session lock.
     *
     * 日本語
     * 現在タスクで可能な操作。どの呼び出し元にも同じ一覧を返す。キャンセル可能な種類では run の終了まで {@code cancel} が可能。
     * チャネル配送では計画済みで処理待ちの間だけ可能で、処理権が取得された配送はすでにプロバイダーへの送信に進んでいる。
     * タスクビューにこの一覧を載せ、キャンセル要求を受け付けるときにも Session のロック下で再確認する。
     */
    public static List<String> taskActions(String kind, String state) {
        return CANCELLABLE_TASK_KINDS.contains(kind)
                && ("channel_delivery".equals(kind) ? "pending".equals(state)
                        : CANCELLABLE_TASK_STATES.contains(state))
                ? List.of("cancel") : List.of();
    }

    /** Whether the run's delivery is in the outbox. （run の配送が送信キューにあるかを判定する。） */
    public static boolean isDeliveryPending(JsonNode run) {
        JsonNode delivery = run.get("delivery");
        return !delivery.isNull()
                && PENDING_DELIVERY.contains(delivery.get("state").textValue());
    }

    /**
     * The physical execution state a Broker execution record proves. A
     * claimed dispatch that was not sent yet is still an intent: the Broker
     * grants it again at the next generation instead of calling it unknown.
     * Two facts prove a call unsent: the Runtime's own not_started answer,
     * and the record's own ledger for a call that settles cancelled without
     * ever being claimed. ToolExecutionRecord refuses a claimed generation
     * that is not positive, so a dispatchGeneration of 0 is that proof, and
     * the run line accepts intent to not_started_proven. A claimed cancel
     * stays settled, since nothing records whether it was sent, and an
     * abandoned record's outcome stays unknown for good.
     *
     * 日本語
     * Broker の実行レコードが裏付ける実際の実行状態。処理権を取得しても未送信なら intent のままであり、
     * Broker は unknown にせず次の世代に処理権を再付与する。未送信を裏付けるのは、Runtime
     * 自身の not_started 応答、または一度も処理権が取得されず cancelled で確定した呼び出しに
     * ついてのレコード自身の台帳。ToolExecutionRecord は処理権取得済みの世代が正でない場合を
     * 拒否するため、dispatchGeneration が 0 なら未取得を確認でき、run の状態列は
     * intent から not_started_proven への遷移を許す。処理権取得後のキャンセルは送信の
     * 有無が記録されないため確定状態を維持し、放棄済みレコードの結果は以後も unknown のままになる。
     */
    public static String executionOf(ToolExecutionRecord.State state,
            String executionStatus, long dispatchGeneration) {
        return switch (state) {
            case PREPARED, DISPATCHING -> "intent";
            case EXECUTING, CANCEL_REQUESTED -> "dispatch_started";
            case SETTLED -> "not_started".equals(executionStatus)
                    || "cancelled".equals(executionStatus)
                            && dispatchGeneration == 0
                    ? "not_started_proven" : "settled";
            case UNKNOWN, ABANDONED -> "outcome_unknown";
        };
    }

    private static String taskState(String state, JsonNode reason) {
        return switch (state) {
            case "reserved", "admitted" -> "pending";
            // Only a recovery reason fits these states: it runs degraded.
            //
            // 日本語
            // この状態の組み合わせでは縮退運転中なので、理由として指定できるのは復旧に関するものだけ。
            case "running", "waiting" -> reason.isNull() ? state : "degraded";
            case "settled" -> "completed";
            default -> state;
        };
    }

    private static String runtimeState(JsonNode run, boolean stopRequested) {
        String execution = run.get("execution").textValue();
        if (ManagedExtensionRecords.TERMINAL.contains(
                run.get("state").textValue())
                || execution == null) {
            return null;
        }
        if (run.get("runtime").isNull()) {
            return "unbound";
        }
        if ("running_attached".equals(execution)) {
            return stopRequested ? "draining" : "ready";
        }
        if ("runtime_lost".equals(run.get("reason").textValue())) {
            return "lost";
        }
        if ("intent".equals(execution) || "dispatch_started".equals(execution)) {
            return stopRequested ? "draining" : "provisioning";
        }
        return null;
    }
}
