package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;

/**
 * H6b: the JDBC side of the automation runtime — the V57 ledgers (the definition mirror with its
 * lease and watermark, the occurrence decisions, the public command replay) and the small reads the
 * scanner and service need from the Session store. No row here is a journal fact: the Session
 * journal's schedule and automation_run chains stay the authority. Schedule definitions are
 * projected in the same transaction as their journal commit.
 *
 * <p>Every occurrence write names the lease its writer holds: the insert selects its row from the
 * definition row the holder leases, and each settle is conditioned on that same holder and fence.
 * Neither checks the lease's expiry: a writer whose lease lapsed can still write until another
 * claims the definition, and that claim moves the fence, so from then on the earlier holder cannot
 * record or settle a decision.
 *
 * H6b の自動処理ランタイムの JDBC 側。V57 の各台帳（リースと処理済み位置を持つ定義ミラー、
 * 実行枠ごとの判定、公開コマンドの再生）と、スキャナーおよびサービスが Session ストアから必要と
 * する小規模な読み取りを扱う。ここにある行自体はジャーナル上の事実ではなく、Session ジャーナル
 * の schedule と automation_run の系列が正である。スケジュール定義は対応するジャーナルのコミット
 * と同じトランザクションで投影する。各実行枠への書き込みでは、書き込み主体の持つリースを明示
 * する。挿入は所有者がリースを保持している定義行から選び、確定には同じ所有者とフェンスを要求
 * する。いずれもリースの期限そのものは確認しない。期限が過ぎても別の主体が定義を取得するまでは
 * 書き込める。その取得でフェンスが進んだ時点から、旧所有者は判定を記録・確定できなくなる。
 */
@Repository
public class JdbcAutomationLedgerStore
        implements AutomationLedgerStore {
    /** A claim whose Harness answer stayed unobtainable past the bound. （上限を超えても Harness の応答を取得できなかった処理。） */

    /** How a gate probe decided a fire, as the Harness answers it. （起動に対するゲートのプローブ判定を Harness が返したもの。） */

    /**
     * One definition as the scanner reads it. The gate columns mirror the
     * definition's gate and its recent outcomes
     * (docs/design/2026-10-22-managed-automation-gate.md).
     *
     * スキャナーが読み取る1件の定義。ゲート列は定義のゲートと最近の判定結果を反映する
     * （docs/design/2026-10-22-managed-automation-gate.md）。
     */

    /** One occurrence decision. （1回分の実行枠についての判定。） */

    /** An occurrence with the task state of its run, when one committed. （1回分の実行枠と、その実行がコミット済みならタスクの状態。） */

    /** The mirror's terminal task states, as the projection maps them. （投影によってミラーに対応付けられるタスクの終端状態。） */
    private static final Set<String> TERMINAL_MIRROR_STATES = Set.of(
            "completed", "failed", "cancelled");
    private static final int RUN_READ_BATCH_SIZE = 256;

    private record RunIdentity(String sessionId, String runId) { }

    private final JdbcTemplate jdbc;
    private final TransactionTemplate commands;

    public JdbcAutomationLedgerStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
        this.commands =
                new TransactionTemplate(
                        new DataSourceTransactionManager(
                                Objects.requireNonNull(jdbc.getDataSource())));
        this.commands.setTimeout(10);
    }

    /**
     * The run identity of one occurrence of one definition — the derivation {@code
     * managed-automation-operations.ts} makes, so both sides name the same record (design decision
     * 2).
     *
     * 1つの定義の1回分の実行を識別する値。managed-automation-operations.ts と同じ方法で導出し、
     * 両側から同じ記録を参照する（設計の決定事項2）。
     */

    /**
     * Each run's mirror task_state by its exact projection PK, in bounded batches keyed to the pair
     * every index on the mirror table leads with.
     *
     * 各実行について投影の主キーを完全一致させ、ミラーの task_state を読む。ミラー表のすべての索引で
     * 先頭となる2列をキーにして、件数を制限したバッチで取得する。
     */
    private Map<RunIdentity, String> readTaskStates(String tenantId,
            List<RunIdentity> identities) {
        if (identities.isEmpty()) {
            return Map.of();
        }
        Map<RunIdentity, String> byIdentity = new HashMap<>();
        for (int start = 0; start < identities.size(); start += RUN_READ_BATCH_SIZE) {
            int end = Math.min(start + RUN_READ_BATCH_SIZE, identities.size());
            StringBuilder sql = new StringBuilder(
                    "SELECT session_id, record_id,"
                            + " CASE WHEN task_kind IS NOT NULL THEN task_state END AS task_state FROM"
                            + " ma_session_record WHERE ");
            List<Object> args = new ArrayList<>((end - start) * 3);
            for (int index = start; index < end; index += 1) {
                if (index > start) {
                    sql.append(" OR ");
                }
                sql.append("(tenant_id = ? AND session_id = ? AND domain = 'automation_run' AND record_id = ?)");
                args.add(tenantId);
                args.add(identities.get(index).sessionId());
                args.add(identities.get(index).runId());
            }
            for (String[] triple : jdbc.query(sql.toString(),
                    (result, row) -> new String[] {
                            result.getString("session_id"),
                            result.getString("record_id"),
                            result.getString("task_state") },
                    args.toArray())) {
                byIdentity.put(new RunIdentity(triple[0], triple[1]), triple[2]);
            }
        }
        return byIdentity;
    }

    // --- definition mirror ---
    // 定義のミラー

    public Optional<ScheduleRow> findSchedule(String tenantId,
            String scheduleId) {
        return jdbc.query("SELECT " + ManagedSchemaProjection.SCHEDULE.columns() + " FROM ma_schedule"
                        + " WHERE tenant_id = ? AND schedule_id = ?", AutomationLedgerRows.SCHEDULE,
                tenantId, scheduleId).stream().findFirst();
    }

    /** Called only by the authoritative record commit, within its SQL transaction.
     * 正となる記録をコミットする処理から、その SQL トランザクションの中でだけ呼ぶ。
     */
    public void projectSchedule(String tenantId, String workspaceId,
            String sessionId, long recordRevision, JsonNode record, long now) {
        if (!TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException(
                    "Schedule projection requires the journal transaction.");
        }
        ToolPublicationRetentionStore.lockSessionRoot(jdbc, tenantId, sessionId);
        String actorId = jdbc.query("SELECT creator_actor_key FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?",
                (result, row) -> {
                    String actor = result.getString("creator_actor_key");
                    return actor == null ? "" : actor;
                }, tenantId, sessionId).stream().findFirst().orElse("");
        JsonNode limit = record.required("catchUpLimit");
        JsonNode gate = record.required("gate");
        String gateCommand = gate.isTextual() ? gate.textValue() : null;
        ScheduleRow next =
                new ScheduleRow(
                        tenantId,
                        record.required("scheduleId").asText(),
                        sessionId,
                        workspaceId,
                        actorId,
                        recordRevision,
                        record.required("definitionRevision").asLong(),
                        record.required("definitionDigest").asText(),
                        record.required("goal").asText(),
                        record.required("cron").asText(),
                        record.required("timezone").asText(),
                        record.required("sessionMode").asText(),
                        record.required("overlap").asText(),
                        record.required("catchUp").asText(),
                        limit.isNull() ? null : limit.asLong(),
                        record.required("enabled").asBoolean(),
                        ManagedExtensionRecords.isTerminalRunState(
                                        record.required("run").required("state").asText())
                                ? STATE_RETIRED
                                : STATE_LIVE,
                        null,
                        now,
                        null,
                        null,
                        null,
                        0,
                        now,
                        now,
                        gateCommand,
                        null,
                        null,
                        0,
                        0,
                        null);
        Optional<ScheduleRow> existing = jdbc.query("SELECT " + ManagedSchemaProjection.SCHEDULE.columns() + " FROM ma_schedule WHERE tenant_id = ? AND schedule_id = ? FOR UPDATE", AutomationLedgerRows.SCHEDULE,
                next.tenantId(), next.scheduleId()).stream().findFirst();
        if (existing.isEmpty()) {
            jdbc.update("INSERT INTO ma_schedule"
                            + " (tenant_id, schedule_id, session_id,"
                            + " workspace_id, actor_id, record_revision,"
                            + " definition_revision, definition_digest, goal,"
                            + " cron, timezone, session_mode, overlap, catch_up,"
                            + " catch_up_limit, is_enabled, state, blocked_reason,"
                            + " armed_at, watermark_slot, lease_owner,"
                            + " lease_until, fence, gmt_create, gmt_modified,"
                            + " gate)"
                            + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,"
                            + " ?, ?, ?, NULL, ?, NULL, NULL, NULL, 0, ?, ?, ?)",
                    next.tenantId(), next.scheduleId(), next.sessionId(),
                    next.workspaceId(), next.actorId(), next.recordRevision(),
                    next.definitionRevision(), next.definitionDigest(),
                    next.goal(), next.cron(), next.timezone(),
                    next.sessionMode(), next.overlap(), next.catchUp(),
                    next.catchUpLimit(), next.enabled(), next.state(), now,
                    now, now, next.gate());
            return;
        }
        ScheduleRow current = existing.get();
        if (!Objects.equals(current.sessionId(), sessionId)
                || !Objects.equals(current.workspaceId(), workspaceId)) {
            throw new ManagedAgentException(409,
                    JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                    "A schedule identity belongs to another Session.");
        }
        if (current.recordRevision() >= next.recordRevision()) {
            return;
        }
        long armedAt = next.enabled() && !current.enabled() ? now
                : current.armedAt();
        // A changed or cleared gate starts its status over: the summary
        // described another command.
        // ゲートの変更または解除で状態を初期化する。それまでの集計は別のコマンドに関するものだからで
        // ある。
        boolean gateChanged = !Objects.equals(current.gate(), next.gate());
        jdbc.update("UPDATE ma_schedule SET"
                        + " record_revision = ?, definition_revision = ?,"
                        + " definition_digest = ?, goal = ?, cron = ?,"
                        + " timezone = ?, session_mode = ?, overlap = ?,"
                        + " catch_up = ?, catch_up_limit = ?, is_enabled = ?,"
                        + " state = ?, blocked_reason = NULL, armed_at = ?,"
                        + " gmt_modified = ?, gate = ?, gate_last_outcome = ?,"
                        + " gate_last_at = ?, gate_quiet_since_delivery = ?,"
                        + " gate_failures = ?, gate_last_error = ?"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND record_revision < ?",
                next.recordRevision(), next.definitionRevision(),
                next.definitionDigest(), next.goal(), next.cron(),
                next.timezone(), next.sessionMode(), next.overlap(),
                next.catchUp(), next.catchUpLimit(), next.enabled(),
                next.state(), armedAt, now, next.gate(),
                gateChanged ? null : current.gateLastOutcome(),
                gateChanged ? null : current.gateLastAt(),
                gateChanged ? 0 : current.gateQuietSinceDelivery(),
                gateChanged ? 0 : current.gateFailures(),
                gateChanged ? null : current.gateLastError(),
                next.tenantId(), next.scheduleId(), next.recordRevision());
    }

    /**
     * Records how the gate decided one fire on the definition row, under
     * the writer's lease: a delivery clears the counts, a quiet fire counts
     * toward the next delivery, and a failed, blocked or unknown probe grows
     * the failure streak and keeps its detail.
     *
     * 書き込み主体のリース下で、1回の起動に対するゲートの判定を定義行に記録する。配送があれば件数を
     * リセットし、通知なしの起動は次回配送までの件数に加える。プローブの失敗・阻止・不明は連続失敗数
     * に加えて詳細を残す。
     */
    public boolean recordGateOutcome(ScheduleRow row, long definitionRevision,
            String owner, long fence, String outcome, String detail, long now) {
        boolean delivered = GATE_DELIVERED.equals(outcome);
        boolean quiet = GATE_QUIET.equals(outcome);
        // The counters move from the row as stored, not from `row`: one scan
        // hands the same snapshot to every due slot, so counting from it
        // would let each slot's update overwrite the one before.
        // カウンターは引数 row ではなく保存済みの行の値から進める。1回の走査はすべての期限到来枠に同じ
        // スナップショットを渡すので、そこから数えると前の枠の更新を次の枠が上書きしてしまう。
        String quietSinceDelivery = delivered ? "0"
                : quiet ? "gate_quiet_since_delivery + 1"
                : "gate_quiet_since_delivery";
        String failures = delivered || quiet ? "0" : "gate_failures + 1";
        String error = delivered || quiet ? null
                : StringUtils.truncate(detail == null ? outcome : detail, 1024);
        return jdbc.update("UPDATE ma_schedule"
                        + " SET gate_last_outcome = ?, gate_last_at = ?,"
                        + " gate_quiet_since_delivery = " + quietSinceDelivery
                        + ", gate_failures = " + failures + ","
                        + " gate_last_error = ?, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND lease_owner = ? AND fence = ?"
                        // Only under the revision the occurrence was pinned
                        // to, whose gate is the one probed: a revision since
                        // reset the status for its own command, and a
                        // replayed answer of an earlier revision's run is
                        // not this one's.
                        // 実行枠が固定されたリビジョンにだけ適用する。プローブが調べたゲートはそのリビジョンの
                        // ものだからである。その後のリビジョンは自身のコマンド向けに状態を初期化しており、
                        // 前のリビジョンの実行から再生された応答は今回のものではない。
                        + " AND definition_revision = ?",
                outcome, now, error, now,
                row.tenantId(), row.scheduleId(), owner, fence,
                definitionRevision) == 1;
    }

    /**
     * The tenant's definitions in Workspaces the actor may read, newest first: the page is cut
     * after the grant, so no cursor names a definition the caller cannot see.
     *
     * このテナントの定義のうち操作主体が読める Workspace のものを、新しい順で返す。
     * 権限で絞った後にページを区切り、呼び出し元が見られない定義を指すカーソルが出ないようにする。
     */
    public SchedulePage listReadableSchedules(String tenantId, String actorId,
            ScheduleCursor cursor, int limit) {
        return AutomationScheduleQueries.listReadable(jdbc, AutomationLedgerRows.SCHEDULE, tenantId, actorId, cursor, limit);
    }

    public SchedulePage listSessionSchedules(String tenantId, String sessionId,
            ScheduleCursor cursor, int limit) {
        return AutomationScheduleQueries.listSession(jdbc, AutomationLedgerRows.SCHEDULE, tenantId, sessionId, cursor, limit);
    }

    public int countLive(String tenantId, String sessionId) {
        return AutomationScheduleQueries.countLive(jdbc, tenantId, sessionId, STATE_LIVE);
    }

    // --- lease, fence, watermark ---
    // リース、フェンス、処理済み位置

    /** Live, enabled, unblocked definitions whose lease is free or expired. （存続中で有効かつ処理を妨げられておらず、リースが空きまたは期限切れの定義。） */
    public List<ScheduleRow> findArmed(long now, int limit) {
        return AutomationScheduleQueries.findArmed(jdbc, AutomationLedgerRows.SCHEDULE, STATE_LIVE, now, limit);
    }

    /**
     * Definitions in any state that hold a claim due for re-drive and whose lease is free or
     * expired: a disabled or retired definition's lost answer is still obtained.
     *
     * 再試行の時期を迎えた処理権を持ち、リースが空きまたは期限切れの定義。状態は問わず、無効化または
     * 廃止済みの定義でも失われた応答を回収する。
     */
    public List<ScheduleRow> findFiringSchedules(long now, int limit) {
        return jdbc.query("SELECT " + ManagedSchemaProjection.SCHEDULE.columns("s") + " FROM ma_schedule s"
                        + " WHERE (s.lease_until IS NULL OR s.lease_until < ?)"
                        + " AND EXISTS (SELECT 1 FROM"
                        + " ma_schedule_occurrence o"
                        + " WHERE o.tenant_id = s.tenant_id"
                        + " AND o.schedule_id = s.schedule_id"
                        + " AND o.outcome = ? AND o.next_retry_at <= ?)"
                        + " ORDER BY s.gmt_modified, s.schedule_id LIMIT ?",
                AutomationLedgerRows.SCHEDULE, now, OUTCOME_FIRING, now, limit);
    }

    /**
     * Claims one definition for a scanner: the lease must be free or expired, and the fence moves
     * so the scanner it was taken from can prove nothing about the row any more. Answers the fence
     * held, or -1.
     *
     * スキャナーが定義1件の処理権を取る。リースは空きまたは期限切れである必要がある。
     * フェンスを進めるため、それまでのスキャナーは以後その行について何も証明できない。
     * 取得したフェンス、または -1 を返す。
     */
    public long claim(String tenantId, String scheduleId, String owner,
            long leaseUntil, long now) {
        int claimed = jdbc.update("UPDATE ma_schedule"
                        + " SET lease_owner = ?, lease_until = ?,"
                        + " fence = fence + 1, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND (lease_until IS NULL OR lease_until < ?)",
                owner, leaseUntil, now, tenantId, scheduleId, now);
        if (claimed != 1) {
            return -1;
        }
        return jdbc.query("SELECT fence FROM ma_schedule"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND lease_owner = ?",
                (result, row) -> result.getLong("fence"), tenantId, scheduleId,
                owner).stream().findFirst().orElse(-1L);
    }

    public void release(String tenantId, String scheduleId, String owner,
            long fence, long now) {
        jdbc.update("UPDATE ma_schedule"
                        + " SET lease_owner = NULL, lease_until = NULL,"
                        + " gmt_modified = ? WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND lease_owner = ? AND fence = ?",
                now, tenantId, scheduleId, owner, fence);
    }

    /**
     * True when the fenced write landed; false once another claim has moved the fence, or when the
     * watermark already covers the slot.
     *
     * フェンス付きの書き込みが成立すれば true。別の取得によりフェンスが進んだか、該当枠をすでに処理
     * 済み位置が覆っていれば false。
     */
    public boolean advanceWatermark(String tenantId, String scheduleId,
            String owner, long fence, long slot, long now) {
        return jdbc.update("UPDATE ma_schedule"
                        + " SET watermark_slot = ?, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND lease_owner = ? AND fence = ?"
                        + " AND (watermark_slot IS NULL OR watermark_slot < ?)",
                slot, now, tenantId, scheduleId, owner, fence, slot) == 1;
    }

    public void block(String tenantId, String scheduleId, String owner,
            long fence, String reason, long now) {
        jdbc.update("UPDATE ma_schedule"
                        + " SET blocked_reason = ?, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND lease_owner = ? AND fence = ?",
                StringUtils.truncate(Objects.requireNonNull(reason), 1024), now,
                tenantId, scheduleId, owner, fence);
    }

    public void retire(String tenantId, String scheduleId, long now) {
        jdbc.update("UPDATE ma_schedule SET state = ?,"
                        + " gmt_modified = ?"
                        + " WHERE tenant_id = ? AND schedule_id = ?",
                STATE_RETIRED, now, tenantId, scheduleId);
    }

    // --- occurrences ---
    // 実行枠ごとの記録

    /**
     * Records one occurrence decision under the writer's lease unless one exists: the row is
     * selected from the definition row the owner holds, so a writer whose lease another claim has
     * taken inserts nothing, and the unique business key keeps the first decision of a slot. Answers the row
     * now held — the one written, or the earlier decision — or empty when another claim has taken
     * the lease and no decision exists.
     *
     * 既存の判定がなければ書き込み主体のリース下で1枠の判定を記録する。所有者が保持する定義行から選
     * んで挿入するため、すでに別の主体がリースを取得した場合は何も挿入しない。業務上の一意キーでその
     * 枠の最初の判定を保つ。新規行または以前の判定という現在の行を返し、他者がすでにリースを取得して
     * 判定もなければ空を返す。
     */
    public Optional<OccurrenceRow> recordOccurrence(OccurrenceRow row,
            String owner) {
        return commands.execute(status -> {
            ToolPublicationRetentionStore.lockSessionRoot(jdbc, row.tenantId(), row.sessionId());
            boolean terminal = readRunTerminal(row.tenantId(), row.sessionId(), row.runId());
            jdbc.update("INSERT IGNORE INTO ma_schedule_occurrence"
                            + " (tenant_id, schedule_id, occurrence_key, run_id,"
                            + " session_id, slot, trigger_kind, outcome, reason,"
                            + " definition_revision, fence, attempts,"
                            + " next_retry_at, last_error, gmt_create, gmt_modified, is_run_terminal)"
                            + " SELECT s.tenant_id, s.schedule_id, ?, ?, ?, ?, ?,"
                            + " ?, ?, ?, s.fence, 0, 0, NULL, ?, ?, ?"
                            + " FROM ma_schedule s"
                            + " WHERE s.tenant_id = ? AND s.schedule_id = ?"
                            + " AND s.lease_owner = ? AND s.fence = ?",
                    row.occurrenceKey(), row.runId(), row.sessionId(), row.slot(),
                    row.trigger(), row.outcome(), row.reason(),
                    row.definitionRevision(), row.createdAt(), row.updatedAt(), terminal ? 1 : 0,
                    row.tenantId(), row.scheduleId(), owner, row.fence());
            return jdbc.query(AutomationLedgerRows.OCCURRENCE_SELECT + " AND o.occurrence_key = ? FOR UPDATE",
                    AutomationLedgerRows.OCCURRENCE, row.tenantId(), row.scheduleId(), row.occurrenceKey())
                    .stream().findFirst();
        });
    }

    public Optional<OccurrenceRow> findOccurrence(String tenantId,
            String scheduleId, String occurrenceKey) {
        return jdbc.query("SELECT " + ManagedSchemaProjection.SCHEDULE_OCCURRENCE.columns() + " FROM ma_schedule_occurrence"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND occurrence_key = ?", AutomationLedgerRows.OCCURRENCE, tenantId,
                scheduleId, occurrenceKey).stream().findFirst();
    }

    /**
     * A firing row settles into its outcome once the Harness answered; only the holder of the
     * latest claim's owner and fence settles, whether or not its lease has lapsed. True when the
     * write landed.
     *
     * Harness が応答した後に firing 行を結果へ確定する。リース期限が過ぎていても、最後に取得した
     * 所有者とフェンスが一致する主体だけが確定できる。書き込みが成立すれば true。
     */
    public boolean settleOccurrence(String tenantId, String scheduleId,
            String occurrenceKey, String outcome, String reason, String owner,
            long fence, long now) {
        return settleOccurrence(tenantId, scheduleId, occurrenceKey, outcome, reason,
                null, false, owner, fence, now);
    }

    /** A firing row settled with the detail that decided it, in `last_error`. （firing 行を確定させた判定の詳細を last_error に保存する。） */
    public boolean settleOccurrence(String tenantId, String scheduleId,
            String occurrenceKey, String outcome, String reason,
            String lastError, String owner, long fence, long now) {
        return settleOccurrence(tenantId, scheduleId, occurrenceKey, outcome, reason,
                lastError, true, owner, fence, now);
    }

    private boolean settleOccurrence(String tenantId, String scheduleId,
            String occurrenceKey, String outcome, String reason, String lastError,
            boolean replaceError, String owner, long fence, long now) {
        return Boolean.TRUE.equals(commands.execute(status -> {
            // Discover immutable identity without locking the occurrence before the Session root.
            // Session ルートより先に実行枠をロックせず、不変の識別情報を特定する。
            Optional<RunIdentity> identity = jdbc.query("SELECT session_id, run_id"
                            + " FROM ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ?"
                            + " AND occurrence_key = ?",
                    (result, row) -> new RunIdentity(result.getString("session_id"),
                            result.getString("run_id")), tenantId, scheduleId, occurrenceKey)
                    .stream().findFirst();
            if (identity.isEmpty()) {
                return false;
            }
            RunIdentity run = identity.get();
            ToolPublicationRetentionStore.lockSessionRoot(jdbc, tenantId, run.sessionId());
            boolean terminal = readRunTerminal(tenantId, run.sessionId(), run.runId());
            List<Object> args = new ArrayList<>();
            args.add(outcome);
            args.add(reason);
            args.add(now);
            args.add(terminal ? 1 : 0);
            if (replaceError) {
                args.add(StringUtils.truncate(lastError, 1024));
            }
            args.addAll(List.of(tenantId, scheduleId, occurrenceKey, OUTCOME_FIRING,
                    run.sessionId(), run.runId(), tenantId, scheduleId, owner, fence));
            // UPDATE rechecks identity, decision and fence against current rows, not an outer RR snapshot.
            // UPDATE は外側の REPEATABLE READ のスナップショットでなく、現在の行に対して識別情報・判定・
            // フェンスを再検査する。
            return jdbc.update("UPDATE ma_schedule_occurrence o"
                            + " SET o.outcome = ?, o.reason = ?, o.gmt_modified = ?, o.is_run_terminal = ?"
                            + (replaceError ? ", o.last_error = ?" : "")
                            + " WHERE o.tenant_id = ? AND o.schedule_id = ?"
                            + " AND o.occurrence_key = ? AND o.outcome = ?"
                            + " AND o.session_id = ? AND o.run_id = ?" + AutomationLedgerRows.HELD,
                    args.toArray()) == 1;
        }));
    }

    private boolean readRunTerminal(String tenantId, String sessionId, String runId) {
        return jdbc.query("SELECT task_state FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ? AND domain = 'automation_run' AND record_id = ?"
                        + " AND task_kind IS NOT NULL FOR UPDATE",
                (result, row) -> result.getString("task_state"),
                tenantId, sessionId, runId)
                .stream().anyMatch(state -> state != null && TERMINAL_MIRROR_STATES.contains(state));
    }

    /** A firing claim re-pinned to the definition revision now live. （起動処理中の実行枠を、現在有効な定義リビジョンに固定し直したもの。） */
    public boolean repinOccurrence(String tenantId, String scheduleId,
            String occurrenceKey, long definitionRevision, String owner,
            long fence, long now) {
        return jdbc.update("UPDATE ma_schedule_occurrence o"
                        + " SET o.definition_revision = ?, o.gmt_modified = ?"
                        + " WHERE o.tenant_id = ? AND o.schedule_id = ?"
                        + " AND o.occurrence_key = ? AND o.outcome = ?" + AutomationLedgerRows.HELD,
                definitionRevision, now, tenantId, scheduleId, occurrenceKey,
                OUTCOME_FIRING, tenantId, scheduleId, owner, fence) == 1;
    }

    /** A firing claim whose answer was not obtained: re-driven later. （起動の応答を取得できなかった処理権。後で再試行する。） */
    public boolean deferOccurrence(String tenantId, String scheduleId,
            String occurrenceKey, int attempts, long nextRetryAt,
            String lastError, String owner, long fence, long now) {
        String error = StringUtils.truncate(lastError, 1024);
        return jdbc.update("UPDATE ma_schedule_occurrence o"
                        + " SET o.attempts = ?, o.next_retry_at = ?,"
                        + " o.last_error = ?, o.gmt_modified = ?"
                        + " WHERE o.tenant_id = ? AND o.schedule_id = ?"
                        + " AND o.occurrence_key = ? AND o.outcome = ?" + AutomationLedgerRows.HELD,
                attempts, nextRetryAt, error, now, tenantId, scheduleId,
                occurrenceKey, OUTCOME_FIRING, tenantId, scheduleId, owner,
                fence) == 1;
    }

    /** The definition's claims due for re-drive at {@code now}. （時刻 now で再試行の時期を迎えた、この定義の処理権。） */
    public List<OccurrenceRow> findFiring(String tenantId, String scheduleId,
            long now) {
        return jdbc.query("SELECT " + ManagedSchemaProjection.SCHEDULE_OCCURRENCE.columns() + " FROM ma_schedule_occurrence"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND outcome = ? AND next_retry_at <= ?"
                        + " ORDER BY gmt_create, occurrence_key", AutomationLedgerRows.OCCURRENCE,
                tenantId, scheduleId, OUTCOME_FIRING, now);
    }

    /**
     * The definition's occurrences whose run is not terminal: firing rows, and fired rows whose run
     * record is still pending or running (a fired row with no visible record counts, so a lag never
     * admits an overlap). Both index ranges are counted in one SQL snapshot; terminal history
     * and the run mirrors are not read.
     *
     * まだ終端に達していない、この定義の実行枠。firing 行に加え、実行記録が pending または running
     * の fired 行を数える。記録がまだ見えない fired 行も加え、反映の遅れを理由に重複実行を許可
     * しない。両方の索引範囲を1つの SQL スナップショットで数え、終端履歴や実行のミラーは読み取ら
     * ない。
     */
    public int countActive(String tenantId, String scheduleId) {
        return jdbc.queryForObject("SELECT"
                        + " (SELECT COUNT(*) FROM ma_schedule_occurrence"
                        + " WHERE tenant_id = ? AND schedule_id = ? AND outcome = ?)"
                        + " + (SELECT COUNT(*) FROM ma_schedule_occurrence"
                        + " WHERE tenant_id = ? AND schedule_id = ? AND outcome = ? AND is_run_terminal = 0)",
                Integer.class, tenantId, scheduleId, OUTCOME_FIRING,
                tenantId, scheduleId, OUTCOME_FIRED);
    }

    /**
     * The fired occurrences whose run keeps the overlap admission closed: the same set {@link
     * #countActive} counts behind {@code firing} claims, named with their run ids so the scanner
     * can ask the Harness to reconcile the ones its wake turn died on (oldest first, bounded, so
     * one decision's reconcile fan-out stays small). Only active candidates are paged oldest-first;
     * their mirror states are read in bounded batches of exact PK point lookups.
     *
     * 起動済みのうち、重複実行の受け入れを阻んでいる実行枠。countActive が firing の処理権と併せて
     * 数えるのと同じ集合で、各実行 ID を添え、ウェイク用 Turn が異常終了したものをスキャナーが
     * Harness と照合できるようにする。1回の判定から派生する照合数を制限するため、アクティブな候補
     * だけを古い順に件数を区切って取得する。ミラーの状態は主キーの完全一致でバッチの件数を制限して
     * 個別取得する。
     */
    public List<OccurrenceView> findBlockingRuns(String tenantId,
            String scheduleId, int limit) {
        List<OccurrenceView> blocking = new ArrayList<>();
        OccurrenceRow cursor = null;
        while (blocking.size() < limit) {
            List<Object> args = new ArrayList<>(List.of(tenantId, scheduleId, OUTCOME_FIRED));
            String after = "";
            if (cursor != null) {
                after = " AND (o.gmt_create > ? OR (o.gmt_create = ? AND o.occurrence_key > ?))";
                args.add(cursor.createdAt());
                args.add(cursor.createdAt());
                args.add(cursor.occurrenceKey());
            }
            args.add(RUN_READ_BATCH_SIZE);
            List<OccurrenceRow> page = jdbc.query(AutomationLedgerRows.OCCURRENCE_SELECT
                            + " AND o.outcome = ? AND o.is_run_terminal = 0" + after
                            + " ORDER BY o.gmt_create, o.occurrence_key LIMIT ?",
                    AutomationLedgerRows.OCCURRENCE, args.toArray());
            if (page.isEmpty()) {
                return blocking;
            }
            Map<RunIdentity, String> states = readTaskStates(tenantId,
                    page.stream()
                            .map(row -> new RunIdentity(row.sessionId(),
                                    row.runId()))
                            .toList());
            for (OccurrenceRow row : page) {
                String state = states.get(new RunIdentity(row.sessionId(), row.runId()));
                if (state == null || !TERMINAL_MIRROR_STATES.contains(state)) {
                    blocking.add(new OccurrenceView(row, state));
                    if (blocking.size() == limit) {
                        return blocking;
                    }
                }
            }
            if (page.size() < RUN_READ_BATCH_SIZE) {
                return blocking;
            }
            cursor = page.getLast();
        }
        return blocking;
    }

    /** Whether a public Turn of the Session has not ended yet. （この Session にまだ終了していない公開 Turn があるかどうか。） */
    public boolean hasOpenTurn(String tenantId, String sessionId) {
        return !jdbc.queryForList("SELECT 1 FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')"
                        + " LIMIT 1", Integer.class, tenantId, sessionId)
                .isEmpty();
    }

    /** One occurrence with its run's task state, when one committed. （1つの実行枠と、その実行がコミットされていれば対応するタスク状態。） */
    public Optional<OccurrenceView> findOccurrenceView(String tenantId,
            String scheduleId, String occurrenceKey) {
        return jdbc.query(AutomationLedgerRows.OCCURRENCE_SELECT + " AND o.occurrence_key = ?",
                AutomationLedgerRows.OCCURRENCE, tenantId, scheduleId, occurrenceKey).stream()
                .findFirst()
                .map(row -> new OccurrenceView(row,
                        readTaskStates(tenantId,
                                List.of(new RunIdentity(row.sessionId(),
                                        row.runId())))
                                .get(new RunIdentity(row.sessionId(), row.runId()))));
    }

    public OccurrencePage listOccurrences(String tenantId, String scheduleId,
            OccurrenceCursor cursor, int limit) {
        List<OccurrenceRow> rows = cursor == null
                ? jdbc.query(AutomationLedgerRows.OCCURRENCE_SELECT + " ORDER BY o.gmt_create DESC,"
                        + " o.occurrence_key DESC LIMIT ?", AutomationLedgerRows.OCCURRENCE,
                        tenantId, scheduleId, limit + 1)
                : jdbc.query(AutomationLedgerRows.OCCURRENCE_SELECT + " AND (o.gmt_create < ? OR"
                        + " (o.gmt_create = ? AND o.occurrence_key < ?))"
                        + " ORDER BY o.gmt_create DESC, o.occurrence_key DESC"
                        + " LIMIT ?", AutomationLedgerRows.OCCURRENCE, tenantId, scheduleId,
                        cursor.createdAt(), cursor.createdAt(),
                        cursor.occurrenceKey(), limit + 1);
        Map<RunIdentity, String> states = readTaskStates(tenantId, rows.stream()
                .map(row -> new RunIdentity(row.sessionId(), row.runId()))
                .toList());
        List<OccurrenceView> views = rows.stream()
                .map(row -> new OccurrenceView(row, states.get(new RunIdentity(row.sessionId(), row.runId()))))
                .toList();
        boolean hasMore = views.size() > limit;
        return new OccurrencePage(hasMore ? views.subList(0, limit) : views,
                hasMore);
    }

    // --- public command replay ---
    // 公開コマンドの再生

    public Optional<CommandRow> findCommand(String tenantId,
            String idempotencyKey) {
        return jdbc
                .query(
                        "SELECT " + ManagedSchemaProjection.REQUEST_RECEIPT.columns() + " FROM ma_request_receipt WHERE receipt_key = ? AND namespace = 'AUTOMATION' AND tenant_id = ? AND idempotency_key = ?",
                        (result, row) ->
                                new CommandRow(
                                        result.getString("tenant_id"),
                                        result.getString("idempotency_key"),
                                        result.getString("actor_id"),
                                        result.getString("request_digest"),
                                        result.getString("schedule_id"),
                                        result.getString("result_json")),
                        receiptKey(tenantId, idempotencyKey),
                        tenantId,
                        idempotencyKey)
                .stream()
                .findFirst();
    }

    public void recordCommand(CommandRow command, long now) {
        insertCommand(command, now, command.resultJson());
    }

    /**
     * Claims (tenant, key) for one request before any side effect: the unique business key arbitrates, so
     * only one concurrent or retried caller owns the identity; the row's empty result marks it
     * unanswered. A claim whose requester dies mid-flight stays durable, which is what lets a
     * different request under the same key conflict instead of repeating the side effect.
     *
     * 副作用が生じる前に1つの要求に (tenant, key) を割り当てる。業務上の一意キーで同時要求と再試行を
     * 調停し、識別情報の所有者を1つに絞る。行の結果が空なら未応答である。要求元が処理中に停止しても
     * 処理権が永続化されるので、同じキーの別要求が副作用を繰り返す代わりに競合となる。
     */
    public boolean claimCommand(String sessionId, CommandRow command, long now) {
        return Boolean.TRUE.equals(
                commands.execute(status -> insertCommand(command, now, "") == 1));
    }

    /**
     * Fills in the answer of a claim, guarded both ways: only the row's own request writes its
     * answer, and only while it stays unanswered — a late re-driven mutation can neither steal
     * another request's row nor overwrite a completed result.
     *
     * 処理権の行に応答を記録する。行自身の要求であり、かつまだ未応答である場合だけ書き込む。
     * 変更の再試行が遅れて到着しても、別要求の行を奪ったり、完了済み結果を上書きしたりしない。
     */
    public boolean settleCommand(String tenantId, String idempotencyKey,
            String requestDigest, String actorId, String resultJson) {
        return jdbc.update(
                        "UPDATE ma_request_receipt SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", result_json = ?, state = 'COMPLETED' WHERE"
                            + " receipt_key = ? AND namespace = 'AUTOMATION' AND tenant_id = ? AND"
                            + " idempotency_key = ? AND request_digest = ? AND actor_id = ? AND"
                            + " result_json = ''",
                        resultJson,
                        receiptKey(tenantId, idempotencyKey),
                        tenantId,
                        idempotencyKey,
                        requestDigest,
                        actorId)
                > 0;
    }

    /**
     * Releases a claim whose operation the Harness definitively refused: a 4xx answer commits
     * nothing, so the key goes back to its owner rather than burning it — guarded the same way, so
     * only the claim's own unanswered row is ever removed.
     *
     * Harness が確定的に拒否した操作の処理権を解放する。4xx の応答では何もコミットされないので、
     * キーを使い切らず所有者へ返す。同じ保護条件により、削除できるのは今回の処理権に属する未応答行
     * だけである。
     */
    public boolean releaseCommand(String tenantId, String idempotencyKey,
            String requestDigest, String actorId) {
        return jdbc.update(
                        "DELETE FROM ma_request_receipt WHERE receipt_key = ? AND namespace ="
                                + " 'AUTOMATION' AND tenant_id = ? AND idempotency_key = ? AND"
                                + " request_digest = ? AND actor_id = ? AND result_json = ''",
                        receiptKey(tenantId, idempotencyKey),
                        tenantId,
                        idempotencyKey,
                        requestDigest,
                        actorId)
                > 0;
    }

    private static String receiptKey(String tenantId, String idempotencyKey) {
        return ManagedSchemaKeys.receiptKey(ReceiptNamespace.AUTOMATION, tenantId,
                ReceiptScope.TENANT, tenantId, idempotencyKey);
    }

    private int insertCommand(CommandRow command, long now, String result) {
        return jdbc.update(
                "INSERT IGNORE INTO ma_request_receipt (receipt_key, namespace, tenant_id, scope_kind, scope_ref, scope_id, idempotency_key, idempotency_digest, actor_id, request_digest, schedule_id, state, result_json, gmt_create, gmt_modified) VALUES (?, 'AUTOMATION', ?, 'TENANT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                receiptKey(command.tenantId(), command.idempotencyKey()),
                command.tenantId(),
                ManagedSchemaKeys.identity(ManagedIdentityRefs.receiptScopeRef(command.tenantId(), command.tenantId())),
                ManagedSchemaKeys.identity(command.tenantId()),
                command.idempotencyKey(),
                ManagedSchemaKeys.key(command.idempotencyKey()),
                command.actorId(),
                command.requestDigest(),
                command.scheduleId(),
                result.isEmpty() ? "PENDING" : "COMPLETED",
                result,
                now,
                now);
    }

    // --- Session store reads ---
    // Session ストアからの読み取り

    public String sessionStatus(String tenantId, String sessionId) {
        return jdbc.query("SELECT status FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?",
                (result, row) -> result.getString("status"), tenantId,
                sessionId).stream().findFirst().orElse(null);
    }
}
