package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.persistence.JdbcAutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.BiConsumer;

/**
 * H6b: a Hosted Harness automation funnel in memory, answering the
 * automation operations the way {@code hosted-automation-session.ts} does —
 * append-only definition revisions with a content digest, an unchanged
 * definition answered as a replay, a retired chain refusing everything, a
 * run derived from its occurrence and answered again on a second fire, a
 * reconcile that repairs a crashed wake turn's run and reports the rest
 * untouched, and a stale definition revision refused. A mutation re-relayed
 * under the same operationId is answered with its originally committed
 * revision: the journal holds the operation, so a control plane retry after
 * a lost answer never rewrites a newer one. Refusals are the daemon's own
 * HTTP exception with the code the hosted route answers, so the control
 * plane's translation is exercised as in production.
 *
 * H6b。Hosted Harness の自動処理経路をメモリ上で模擬し、hosted-automation-session.ts と同じよう
 * に応答する。定義のリビジョンは内容のダイジェスト付きで追記し、変更のない定義には記録済みの応答
 * を返す。廃止済みの系列はすべての操作を拒否する。実行は発生予定から導出し、同じ予定の再発火では
 * 同じ実行を返す。照合処理はウェイクで起動したターンが異常終了した実行を修復し、他は変更なしと
 * 報告する。古い定義リビジョンは拒否する。同じ operationId で再中継された変更には、当初コミット
 * したリビジョンを返す。操作自体がジャーナルに残るため、応答消失後の再試行でも新しいリビジョンを
 * 上書きしない。拒否には Hosted ルートと同じコードを持つ Daemon 自身の HTTP 例外を使い、
 * コントロールプレーンのエラー変換を本番と同じ形で検査する。
 */
public final class AutomationHarnessFake {
    private final BiConsumer<String, Map<String, Object>> projectSchedule;

    public AutomationHarnessFake() {
        this((sessionId, schedule) -> {});
    }

    public AutomationHarnessFake(BiConsumer<String, Map<String, Object>> projectSchedule) {
        this.projectSchedule = projectSchedule;
    }

    public static void projectSchedule(JdbcTemplate jdbc, String tenantId,
            String sessionId, Map<String, Object> schedule, long now) {
        ObjectNode record = new ObjectMapper().valueToTree(schedule);
        record.putObject("run").put("state", String.valueOf(schedule.get("state")));
        String workspaceId = jdbc.queryForObject("SELECT workspace_id FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?", String.class, tenantId, sessionId);
        new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()))
                .executeWithoutResult(status -> new JdbcAutomationLedgerStore(jdbc).projectSchedule(
                        tenantId, workspaceId, sessionId,
                        ((Number) schedule.get("revision")).longValue(), record, now));
    }

    public final List<Map<String, Object>> operations = new ArrayList<>();
    private final Map<String, Map<String, Object>> schedules =
            new LinkedHashMap<>();
    private final Map<String, Map<String, Object>> runs = new LinkedHashMap<>();
    /** The definition summary each committed mutation operation answered. （コミット済みの各変更操作が返した定義の概要。） */
    private final Map<String, Map<String, Object>> mutations =
            new LinkedHashMap<>();
    /**
     * A test seam: how the next fires of gated definitions decide, in order
     * (`quiet`, `delivered`, `failed`, `blocked` or `unknown`, optionally
     * `outcome:detail`); an empty queue delivers.
     *
     * テスト用に、ゲート付き定義が次に発火したときの結果を順番に指定する。値は quiet、delivered、
     * failed、blocked、unknown で、必要なら outcome:detail 形式にする。キューが空なら配送する。
     */
    public final Deque<String> gateAnswers = new ArrayDeque<>();
    /** Runs after a probe and before its answer: a revision landing then. （照会の実行後、応答を返す前に起動し、その間にリビジョンが反映される状況を作る。） */
    public Runnable beforeGateAnswer;
    /** The gate probes the fake ran, as `scheduleId|occurrenceKey`.
     * 疑似実装が行ったゲートの照会を scheduleId|occurrenceKey の形式で記録する。
     */
    public final List<String> probes = new ArrayList<>();

    /**
     * A test seam: the Session cannot run gates (no Shell, or a pinned Hook
     * catalog), so a definition naming one is refused before it commits.
     *
     * Shell がない、または Hook カタログが固定されているため、Session がゲートを実行できない状況を
     * テストする。そのゲートを指定する定義はコミット前に拒否される。
     */
    public volatile boolean gateUnsupported;
    /** A test seam: thrown once by the next fire_run, then cleared. （次の fire_run が一度だけ投げ、その後に消去するテスト用の例外。） */
    public volatile RuntimeException failNextFire;
    /** A test seam: the next fire_run commits its run, then loses its answer. （次の fire_run が実行をコミットした後に応答を失う状況を指定する。） */
    public volatile RuntimeException failAfterNextFireCommit;
    /**
     * A test seam: runs of this set answer a reconcile as repaired (their
     * wake turn crashed and the aftermath settles them `failed`), all
     * others report untouched as the route does over a live turn.
     *
     * テスト用に、この集合内の実行は照合で修復済みと返す。ウェイクで起動したターンが異常終了し、
     * その後処理で failed が確定した場合に相当する。他は進行中のターンに対する実際のルートと同じく
     * 変更なしを返す。
     */
    public final Set<String> crashedRuns = new HashSet<>();
    /** A test seam: thrown once by the next reconcile_run, then cleared.
     * 次の reconcile_run が一度だけ投げ、その後に消去するテスト用の例外。
     */
    public volatile RuntimeException failNextReconcile;
    /** Runs once as the next reconcile_run arrives: a Session ending then.
     * 次の reconcile_run の到着時に一度だけ起動し、その瞬間に Session が終了する状況を作る。
     */
    public Runnable beforeReconcile;
    /**
     * A test seam: the next define_schedule commits (its operation, too)
     * and then has its answer lost once.
     *
     * 次の define_schedule が定義と操作をコミットした後、応答を一度失う状況を指定する。
     */
    public volatile RuntimeException failAfterNextDefineCommit;
    /** The same seam for retire_schedule. （retire_schedule にも同じテスト用の仕組みを使う。） */
    public volatile RuntimeException failAfterNextRetireCommit;
    /** A test seam: the next define/retire is refused before any commit. （次の定義または廃止を、何もコミットする前に拒否する状況を指定する。） */
    public volatile RuntimeException failNextMutation;

    public synchronized Map<String, Object> run(String sessionId,
            Map<String, Object> body) {
        operations.add(new LinkedHashMap<>(body));
        String kind = String.valueOf(body.get("kind"));
        String scheduleId = String.valueOf(body.get("scheduleId"));
        String key = sessionId + "|" + scheduleId;
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("operationId", body.get("operationId"));
        result.put("state", "settled");
        RuntimeException mutationFailure = failNextMutation;
        if (mutationFailure != null && !"fire_run".equals(kind)) {
            failNextMutation = null;
            throw mutationFailure;
        }
        switch (kind) {
            case "define_schedule" -> {
                String mutationKey = sessionId + "|define|"
                        + body.get("operationId");
                Map<String, Object> prior = mutations.get(mutationKey);
                Map<?, ?> definition = (Map<?, ?>) body.get("definition");
                // The Harness's shell checks refuse a backgrounded gate before
                // anything commits.
                // Harness の Shell の検査は、バックグラウンド化されたゲートをコミット前に拒否する。
                if (definition != null && definition.get("gate") instanceof String gate
                        && gate.trim().endsWith("&")) {
                    throw refusal(400, "automation_gate_invalid");
                }
                if (gateUnsupported && definition != null
                        && definition.get("gate") instanceof String) {
                    throw refusal(409, "automation_gate_unsupported");
                }
                if (prior != null) {
                    replayCheck(prior, scheduleId, definition);
                    result.put("schedule", new LinkedHashMap<>(prior));
                    result.put("replayed", true);
                    break;
                }
                // One idempotency key is one operation on the public
                // surface; the journal is the recoverable record, so a
                // cross-kind reuse conflicts instead of committing twice.
                // 公開インターフェースでは、一つの冪等性キーが示すのは一つの操作である。
                // 復元可能な記録はジャーナルにあるため、別種の操作へのキーの再利用は競合となり、
                // 二重にコミットしない。
                if (mutations.containsKey(sessionId + "|retire|"
                        + body.get("operationId"))) {
                    throw refusal(409, "automation_operation_conflict");
                }
                Map<String, Object> schedule = schedules.get(key);
                boolean replayed = false;
                if (schedule == null) {
                    schedule = new LinkedHashMap<>();
                    schedule.put("scheduleId", scheduleId);
                    schedule.put("revision", 1L);
                    schedule.put("definitionRevision", 1L);
                    schedule.put("sessionMode", "persistent");
                    schedule.put("targetSessionId", sessionId);
                    schedule.put("overlap", "skip");
                    schedule.put("catchUp", "none");
                    schedule.put("catchUpLimit", null);
                    schedule.put("enabled", true);
                    // The complete shape, as the Harness writes it.
                    // Harness が書き込む完全な形式。
                    schedule.put("gate", null);
                    schedule.put("state", "admitted");
                    apply(schedule, definition);
                    if (!"persistent".equals(schedule.get("sessionMode"))) {
                        schedules.remove(key);
                        throw refusal(409, "automation_mode_disabled");
                    }
                    schedule.put("definitionDigest", digest(schedule));
                    schedules.put(key, schedule);
                } else {
                    if ("cancelled".equals(schedule.get("state"))) {
                        throw refusal(409, "automation_retired");
                    }
                    Map<String, Object> next = new LinkedHashMap<>(schedule);
                    apply(next, definition);
                    String digest = digest(next);
                    if (digest.equals(schedule.get("definitionDigest"))) {
                        replayed = true;
                    } else {
                        next.put("definitionDigest", digest);
                        next.put("revision", (Long) schedule.get("revision") + 1);
                        next.put("definitionRevision",
                                (Long) schedule.get("definitionRevision") + 1);
                        schedules.put(key, next);
                        schedule = next;
                    }
                }
                // The operation is part of the commit, so a relay whose
                // answer is lost replays it instead of committing twice.
                // 操作もコミットに含まれるため、応答を失ったリレーは二重にコミットせず記録済みの操作を再生
                // する。
                projectSchedule.accept(sessionId, schedule);
                mutations.put(mutationKey, new LinkedHashMap<>(schedule));
                RuntimeException failure = failAfterNextDefineCommit;
                if (failure != null) {
                    failAfterNextDefineCommit = null;
                    throw failure;
                }
                result.put("schedule", new LinkedHashMap<>(schedule));
                result.put("replayed", replayed);
            }
            case "retire_schedule" -> {
                String mutationKey = sessionId + "|retire|"
                        + body.get("operationId");
                Map<String, Object> prior = mutations.get(mutationKey);
                if (prior != null) {
                    replayCheck(prior, scheduleId, null);
                    result.put("schedule", new LinkedHashMap<>(prior));
                    result.put("replayed", true);
                    break;
                }
                // Same cross-kind rule as define: reusing the key for the
                // other operation kind conflicts, never commits.
                // 定義時と同じ種別間の規則を適用する。別種の操作に同じキーを使うと競合し、コミットしない。
                if (mutations.containsKey(sessionId + "|define|"
                        + body.get("operationId"))) {
                    throw refusal(409, "automation_operation_conflict");
                }
                Map<String, Object> schedule = schedules.get(key);
                if (schedule == null) {
                    throw refusal(404, "automation_not_found");
                }
                boolean replayed = "cancelled".equals(schedule.get("state"));
                if (!replayed) {
                    schedule.put("state", "cancelled");
                    schedule.put("enabled", false);
                    schedule.put("revision", (Long) schedule.get("revision") + 1);
                    schedule.put("definitionRevision",
                            (Long) schedule.get("definitionRevision") + 1);
                    projectSchedule.accept(sessionId, schedule);
                    mutations.put(mutationKey,
                            new LinkedHashMap<>(schedule));
                    RuntimeException failure = failAfterNextRetireCommit;
                    if (failure != null) {
                        failAfterNextRetireCommit = null;
                        throw failure;
                    }
                }
                result.put("schedule", new LinkedHashMap<>(schedule));
                result.put("replayed", replayed);
            }
            case "fire_run" -> {
                RuntimeException failure = failNextFire;
                if (failure != null) {
                    failNextFire = null;
                    throw failure;
                }
                String occurrenceKey = String.valueOf(body.get("occurrenceKey"));
                String runId = AutomationLedgerStore.automationRunId(scheduleId,
                        occurrenceKey);
                // The order the funnel keeps: a committed run answers
                // first — whatever the definition did since.
                // 自動処理経路の優先順。その後で定義がどう変化しても、コミット済みの実行があれば最初にその
                // 結果を返す。
                Map<String, Object> existing = runs.get(sessionId + "|"
                        + runId);
                if (existing != null) {
                    Map<String, Object> answered = new LinkedHashMap<>(existing);
                    // Like the funnel, a run a gate admitted answers its
                    // delivery again.
                    // 実際の自動処理経路と同様に、ゲートが受け入れた実行には元の配送結果を再び返す。
                    boolean gated = Boolean.TRUE.equals(answered.remove("gated"));
                    result.put("run", answered);
                    result.put("inputId", AutomationLedgerStore.automationInputId(runId));
                    result.put("replayed", true);
                    if (gated) {
                        result.put("gate", Map.of("outcome", "delivered"));
                    }
                    break;
                }
                Map<String, Object> schedule = schedules.get(key);
                if (schedule == null) {
                    throw refusal(404, "automation_not_found");
                }
                if ("cancelled".equals(schedule.get("state"))) {
                    throw refusal(409, "automation_retired");
                }
                long offered = ((Number) body.get("definitionRevision"))
                        .longValue();
                if (offered != (Long) schedule.get("definitionRevision")) {
                    throw refusal(409, "automation_revision_stale");
                }
                Map<String, Object> gate = null;
                if (schedule.get("gate") instanceof String) {
                    // The probe runs before any claim, under identities
                    // derived from the occurrence; only a delivery claims.
                    // 取得権を確保する前に、発生予定から導いた識別子で照会する。取得権を確保するのは配送する
                    // 場合だけである。
                    probes.add(scheduleId + "|" + occurrenceKey);
                    String scripted = gateAnswers.pollFirst();
                    Runnable hook = beforeGateAnswer;
                    if (hook != null) {
                        beforeGateAnswer = null;
                        hook.run();
                    }
                    String outcome = scripted == null ? "delivered"
                            : scripted.split(":", 2)[0];
                    gate = new LinkedHashMap<>();
                    gate.put("outcome", outcome);
                    if (scripted != null && scripted.contains(":")) {
                        gate.put("detail", scripted.split(":", 2)[1]);
                    }
                    if (!"delivered".equals(outcome)) {
                        result.put("run", null);
                        result.put("replayed", false);
                        result.put("gate", gate);
                        break;
                    }
                }
                boolean gated = gate != null;
                Map<String, Object> run = runs.computeIfAbsent(
                        sessionId + "|" + runId, ignored -> {
                            Map<String, Object> created = new LinkedHashMap<>();
                            if (gated) {
                                created.put("gated", true);
                            }
                            created.put("automationRunId", runId);
                            created.put("scheduleId", scheduleId);
                            created.put("definitionRevision", offered);
                            created.put("occurrenceKey", occurrenceKey);
                            created.put("state", "running");
                            created.put("execution", "dispatch_started");
                            return created;
                        });
                RuntimeException lost = failAfterNextFireCommit;
                if (lost != null) {
                    failAfterNextFireCommit = null;
                    throw lost;
                }
                Map<String, Object> answered = new LinkedHashMap<>(run);
                answered.remove("gated");
                result.put("run", answered);
                result.put("inputId", AutomationLedgerStore.automationInputId(runId));
                result.put("replayed", false);
                if (gate != null) {
                    result.put("gate", gate);
                }
            }
            case "reconcile_run" -> {
                Runnable arrival = beforeReconcile;
                if (arrival != null) {
                    beforeReconcile = null;
                    arrival.run();
                }
                RuntimeException failure = failNextReconcile;
                if (failure != null) {
                    failNextReconcile = null;
                    throw failure;
                }
                String occurrenceKey = String.valueOf(body.get("occurrenceKey"));
                String runId = AutomationLedgerStore.automationRunId(scheduleId,
                        occurrenceKey);
                Map<String, Object> run = runs.get(sessionId + "|" + runId);
                boolean repaired = false;
                if (run != null && crashedRuns.remove(runId)) {
                    // The crashed wake turn's aftermath, in the route's own
                    // words: the run settles failed with its execution
                    // unknown, its parked executions cancel, its lease
                    // comes back.
                    // ウェイクで起動したターンが異常終了した後の状態を、ルートが返す表現に合わせる。
                    // 実行結果は不明のまま失敗で確定し、保留中の実行はキャンセルされ、リースは返却される。
                    run.put("state", "failed");
                    run.put("execution", "outcome_unknown");
                    repaired = true;
                }
                result.put("run", run == null ? null
                        : new LinkedHashMap<>(run));
                result.put("repaired", repaired);
            }
            default -> throw refusal(400, "invalid_automation_operation");
        }
        return result;
    }

    public synchronized int fires() {
        return (int) operations.stream()
                .filter(operation -> "fire_run".equals(operation.get("kind")))
                .count();
    }

    /** The runs the funnel carries for a Session: a replayed fire never mints a second.
     * 自動処理経路がある Session について保持する実行。発火を再生しても二つ目の実行は作成しない。
     */
    public synchronized int runCount(String sessionId) {
        return (int) runs.keySet().stream()
                .filter(key -> key.startsWith(sessionId + "|"))
                .count();
    }

    /** The committed definition summary, or null when none committed. （コミットした定義の概要。コミット済みのものがなければ null。） */
    public synchronized Map<String, Object> scheduleOf(String sessionId,
            String scheduleId) {
        Map<String, Object> schedule = schedules.get(sessionId + "|"
                + scheduleId);
        return schedule == null ? null : new LinkedHashMap<>(schedule);
    }

    public synchronized List<String> firedOccurrences() {
        return operations.stream()
                .filter(operation -> "fire_run".equals(operation.get("kind")))
                .map(operation -> String.valueOf(operation.get("occurrenceKey")))
                .toList();
    }

    /** The definition's field set, shared by apply, replayCheck and digest.
     * apply、replayCheck、digest で共有する定義のフィールド集合。
     */
    private static final List<String> DEFINITION_FIELDS = List.of("goal",
            "cron", "timezone", "sessionMode", "overlap", "catchUp",
            "catchUpLimit", "enabled", "prompt", "gate");

    private static void apply(Map<String, Object> schedule,
            Map<?, ?> definition) {
        for (String field : DEFINITION_FIELDS) {
            if (definition.containsKey(field)) {
                Object value = definition.get(field);
                schedule.put(field, value instanceof Integer integer
                        ? integer.longValue() : value);
            }
        }
    }

    /**
     * The replay check the funnel applies: the operation's target, and for
     * a define every field the request names, must be the ones the
     * operation committed — a retry under one id naming another is a
     * conflict, never another request's result.
     *
     * 自動処理経路の再生時の照合。操作の対象と、定義要求で指定したすべてのフィールドが、元の操作の
     * コミット内容に一致する必要がある。同じ ID で別の対象を指定した再試行は競合とし、他の要求の結果
     * を返さない。
     */
    private static void replayCheck(Map<String, Object> prior,
            String scheduleId, Map<?, ?> definition) {
        if (!scheduleId.equals(prior.get("scheduleId"))) {
            throw refusal(409, "automation_operation_conflict");
        }
        if (definition == null) {
            return;
        }
        for (String field : DEFINITION_FIELDS) {
            if (definition.containsKey(field)) {
                Object value = definition.get(field);
                Object committed = prior.get(field);
                Object normalized = value instanceof Integer integer
                        ? integer.longValue() : value;
                if (!java.util.Objects.equals(normalized, committed)) {
                    throw refusal(409, "automation_operation_conflict");
                }
            }
        }
    }

    private static String digest(Map<String, Object> schedule) {
        StringBuilder content = new StringBuilder();
        for (String field : DEFINITION_FIELDS) {
            content.append(field).append('=').append(schedule.get(field))
                    .append('\n');
        }
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(content.toString().getBytes(StandardCharsets.UTF_8)));
        } catch (java.security.NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }

    /** The daemon client's HTTP refusal, as the hosted route answers it.
     * Hosted ルートが返す形の、Daemon クライアントの HTTP 拒否応答。
     */
    public static HarnessHttpFailure refusal(int status, String code) {
        String body = "{\"error\":\"" + code + "\",\"code\":\"" + code + "\"}";
        return new HarnessHttpFailure("POST /session/:id/automations/operations failed with HTTP " + status
                + ": " + body, null, status, body, Map.of("error", code, "code", code));
    }
}
