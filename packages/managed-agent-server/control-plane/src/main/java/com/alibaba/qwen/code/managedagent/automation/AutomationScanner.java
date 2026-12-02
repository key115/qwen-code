package com.alibaba.qwen.code.managedagent.automation;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.HarnessConflictCodes;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.OccurrenceRow;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.OccurrenceView;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.ScheduleRow;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
import org.springframework.stereotype.Service;

import java.time.ZoneId;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.FutureTask;
import java.util.function.Supplier;

/**
 * H6b: the automation scanner. It discovers candidates and claims them; it
 * never drives a model. Each tick reads atomically committed definitions
 * and claims every armed definition under its lease and
 * fence, derives the slots of the window since the covered watermark on
 * the host tz database, records one decision per slot — fired, skipped or
 * missed, by the overlap and catch-up policies — and fires an occurrence as
 * one idempotent Harness operation whose claim row was durable first. Rows
 * are worked on a bounded pool, so one slow gated fire does not stall the
 * other definitions' rows within a tick; each row claims itself at task
 * start and leases from the claim time (#15418). The tick still joins its
 * rows before returning, so one slow row delays the next tick for every
 * definition the node works (#15667). A
 * claim whose answer was lost is re-driven by later ticks with bounded
 * backoff and, past the bound, recorded unknown — never guessed; a scanner
 * whose lease another claim has taken cannot move the ledger. See
 * docs/design/2026-10-07-managed-automation-runtime.md, decisions 5–8.
 *
 * H6b の自動処理スキャナーは候補を見つけて処理権を取得する。モデルを直接動かすことはない。
 * 各周期でアトミックにコミットされた定義を読み、有効な定義ごとにリースとフェンスの下で処理権を
 * 取る。処理済みの時刻以降の実行枠をホストのタイムゾーンデータベースから算出し、重複時と取りこぼ
 * し時のポリシーに基づき、各枠に実行・スキップ・実行漏れのいずれかを記録する。処理権を行に永続化
 * してから、1回分の実行を冪等な Harness 操作として起動する。上限のあるプールで行を処理するため、
 * ゲート判定を伴う起動が遅くても同じ周期の他の定義の行は進められる。各行の処理権はタスク開始時に
 * 取得し、リース期間もその時点から数える（#15418）。ただし周期の終了時には各行の完了を待つので、
 * 遅い行が1つあればそのノードが扱う全定義の次の周期は遅れる（#15667）。応答を失った処理は後続の
 * 周期で上限付きバックオフにより再試行し、上限に達したら結果を推測せず不明と記録する。
 * 別の処理がリースを獲得した後は元のスキャナーが台帳を進めることはできない。
 * docs/design/2026-10-07-managed-automation-runtime.md の決定事項5～8を参照。
 */
@Service
public class AutomationScanner {
    private static final Logger LOG = LoggerFactory
            .getLogger(AutomationScanner.class);
    private static final int SCAN_LIMIT = 100;
    /** Re-drives of one claim before its answer is recorded unknown. （結果を不明と記録するまでに、同一の処理を再試行できる回数。） */
    static final int MAX_FIRE_ATTEMPTS = 64;
    public static final String TRIGGER_SCHEDULED = "scheduled";
    public static final String TRIGGER_MANUAL = "manual";
    public static final String TRIGGER_CATCH_UP = "catch_up";
    public static final String REASON_OVERLAP = "overlap";
    public static final String REASON_COUNT_LIMIT = "count_limit";
    public static final String REASON_SESSION_NOT_ACTIVE = "session_not_active";
    public static final String REASON_REVISION_STALE = "revision_stale";
    public static final String REASON_DEFINITION_RETIRED = "definition_retired";
    public static final String REASON_ANSWER_UNOBTAINABLE = "answer_unobtainable";
    /** The gate probe withheld the fire (docs/design/2026-10-22-managed-automation-gate.md).
     * ゲートのプローブ判定により起動を見送った。docs/design/2026-10-22-managed-automation-gate.md
     * を参照。
     */
    public static final String REASON_GATE_QUIET = "gate_quiet";
    public static final String REASON_GATE_FAILED = "gate_failed";
    public static final String REASON_GATE_BLOCKED = "gate_blocked";
    public static final String REASON_GATE_UNKNOWN = "gate_unknown";
    /** The fire route's refusal codes a retry can never change (R3-11).
     * 起動経路が返す拒否コードのうち、再試行しても結果が変わらないもの（R3-11）。
     */
    private static final Set<String> DEFINITIVE_REFUSALS = Set.of(
            "invalid_automation_operation", "automation_mode_disabled",
            "automation_count_limit", "automation_operation_conflict");

    private final AutomationLedgerStore store;
    private final HarnessConnector harness;
    private final ManagedAgentSettings.Automation settings;
    private final Supplier<Long> clock;
    private final String owner;
    private final Executor executor;

    @Autowired
    public AutomationScanner(AutomationLedgerStore store,
            HarnessConnector harness, ManagedAgentSettings properties,
            @Qualifier("automationScannerExecutor")
                    ThreadPoolTaskExecutor pool) {
        this(store, harness, properties.getAutomation(),
                System::currentTimeMillis, "automation-" + UUID.randomUUID(),
                pool.getThreadPoolExecutor());
    }

    AutomationScanner(AutomationLedgerStore store, HarnessConnector harness,
            ManagedAgentSettings.Automation settings,
            Supplier<Long> clock, String owner) {
        this(store, harness, settings, clock, owner, Runnable::run);
    }

    AutomationScanner(AutomationLedgerStore store, HarnessConnector harness,
            ManagedAgentSettings.Automation settings,
            Supplier<Long> clock, String owner, Executor executor) {
        this.store = store;
        this.harness = harness;
        this.settings = settings;
        this.clock = clock;
        this.owner = owner;
        this.executor = executor;
    }

    @Scheduled(scheduler = "managedAutomationScheduler", fixedDelayString =
            "${qwen.managed-agent.automation.scan-delay:10s}")
    public void scan() {
        if (!settings.isEnabled()) {
            return;
        }
        try {
            tick(clock.get());
        } catch (RuntimeException error) {
            LOG.warn("automation scan failed failure={}", error.getMessage(),
                    error);
        }
    }

    /** One tick at {@code now}; answers how many occurrences fired. （時刻 now で1周期分を処理し、起動した件数を返す。） */
    public int tick(long now) {
        // Rows go to a bounded pool, one task per candidate: a gated fire
        // can hold the Harness relay for tens of seconds and a serial tick
        // made one slow definition delay every definition on the node
        // (#15418). Work stays per-row: a row's claim — and the lease it
        // takes from the claim time — happens inside its own task, so a
        // queued task never holds an expiring lease, and two tasks racing
        // one row meet the same atomic claim guard two nodes do. The tick
        // joins before returning, so fixedDelay still never overlaps ticks.
        // 候補ごとに1タスクを割り当て、上限のあるプールで行を処理する。ゲート判定付きの起動は Harness
        // への中継を数十秒占有し得るため、逐次処理では1つの遅い定義がノード上の全定義を遅らせていた
        // （#15418）。各行の処理権の取得と、その時点から有効なリースの確保は自身のタスク内で行う。
        // 待機中にリースが期限切れになることはなく、同じ行を争う2つのタスクにも、2台のノードが競合する
        // ときと同じアトミックな取得条件が適用される。すべてのタスクの完了を待って戻るため、fixedDelay
        // の各周期は重ならない。
        Map<FutureTask<Integer>, ScheduleRow> pending = new LinkedHashMap<>();
        Set<String> submitted = new HashSet<>();
        for (ScheduleRow row : store.findArmed(now, SCAN_LIMIT)) {
            pending.put(new FutureTask<>(() -> claimed(row, now, true)), row);
            // The same NUL separator the store's composite keys use: no
            // tenant or schedule id character set has to keep this safe.
            // ストアの複合キーと同じ NUL 区切りを使う。テナント ID やスケジュール ID の文字集合に制約を置
            // かずに区別できる。
            submitted.add(row.tenantId() + '\0' + row.scheduleId());
        }
        // Claims whose answer was lost belong to live definitions whether
        // or not they are still armed: a disabled definition's manual run
        // is re-driven here. An armed row holding one fires its re-drive in
        // the same task, so it appears in this loop once.
        // 応答を失った処理は、現在有効かどうかにかかわらず、存続中の定義に属する。無効化済みの定義の手動
        // 実行もここで再試行する。有効な行に未確定の処理があるときは同じタスクで再試行し、このループでは
        // 1回だけ扱う。
        for (ScheduleRow row : store.findFiringSchedules(now, SCAN_LIMIT)) {
            if (submitted.add(row.tenantId() + '\0' + row.scheduleId())) {
                pending.put(new FutureTask<>(() -> claimed(row, now, false)), row);
            }
        }
        for (FutureTask<Integer> task : pending.keySet()) {
            executor.execute(task);
        }
        int fired = 0;
        Throwable failure = null;
        int additionalFailures = 0;
        List<String> failureSample = new ArrayList<>();
        for (Map.Entry<FutureTask<Integer>, ScheduleRow> task : pending.entrySet()) {
            try {
                fired += task.getKey().get();
            } catch (InterruptedException error) {
                // Context close interrupted the join: any acquired claims
                // remain durable. Stop joining instead of parking the
                // shutdown behind the relay's timeouts.
                // コンテキスト終了で完了待ちが中断された。取得済みの処理権は永続化されているため、
                // 中継のタイムアウトまで終了を引き延ばさずに待機を打ち切る。
                Thread.currentThread().interrupt();
                if (failure == null) {
                    failure = error;
                }
                break;
            } catch (ExecutionException error) {
                // Join every task before reporting one failure: the rows
                // are independent, and a tick must never return with work
                // still owed to the caller's lease accounting.
                // 各行は独立している。1件の失敗を報告する前に全タスクの完了を待ち、呼び出し元でリースの計上
                // 対象になる作業を残したまま周期を終了しない。
                if (failure == null) {
                    failure = error.getCause();
                } else {
                    additionalFailures++;
                }
                if (failureSample.size() < 3) {
                    ScheduleRow row = task.getValue();
                    // The sample is the only record of an additional
                    // failure, so a message-less one must still name
                    // itself instead of rendering "failure=null".
                    // 追加の失敗はこのサンプルにしか残らない。例外メッセージがなくても「failure=null」と表示せ
                    // ず、失敗の種類を示す。
                    Throwable cause = error.getCause();
                    String detail = cause.getMessage() != null
                            ? cause.getMessage()
                            : cause.getClass().getName();
                    failureSample.add("tenant=" + row.tenantId()
                            + " schedule=" + row.scheduleId()
                            + " failure=" + detail);
                }
            }
        }
        if (additionalFailures > 0) {
            LOG.warn("automation scan had additionalObservedTaskFailures={}"
                    + " submitted={} sample={} (an interrupted join stops early;"
                    + " the count excludes the rethrown first failure,"
                    + " the sample includes it)",
                    additionalFailures, pending.size(), failureSample);
        }
        if (failure instanceof Error error) {
            throw error;
        }
        if (failure instanceof RuntimeException error) {
            throw error;
        }
        if (failure != null) {
            throw new IllegalStateException(failure);
        }
        return fired;
    }

    private int claimed(ScheduleRow row, long now, boolean deriveSlots) {
        // The lease runs from the claim itself, not from the tick's start:
        // a long tick — up to the pool's depth times the fire's hold —
        // must never hand out an already-expired lease another node can
        // take the moment it is written.
        // リース期間は周期の開始時でなく処理権を取った時点から数える。1周期はプールの待ち行列の深さと1回
        // の起動の占有時間の積だけ長くなり得る。発行した時点ですでに期限切れで、書き込むなり別のノードが
        // 取得できるリースは渡さない。
        long claimNow = clock.get();
        long fence = store.claim(row.tenantId(), row.scheduleId(), owner,
                claimNow + settings.getLease().toMillis(), claimNow);
        if (fence < 0) {
            return 0;
        }
        try {
            // The row as it stands under the lease, not the pre-claim
            // snapshot: a definition disabled or retired meanwhile derives
            // no slots.
            // 取得前のスナップショットではなく、リース下での現在の行を使う。その間に無効化または廃止された
            // 定義については実行枠を生成しない。
            ScheduleRow fresh = store.findSchedule(row.tenantId(),
                    row.scheduleId()).orElse(row);
            int fired = redrive(fresh, fence, now);
            if (deriveSlots && fresh.enabled() && fresh.blockedReason() == null
                    && AutomationLedgerStore.STATE_LIVE.equals(fresh.state())) {
                fired += work(fresh, fence, now);
            }
            return fired;
        } catch (RuntimeException error) {
            LOG.warn("automation scan of definition failed tenant={}"
                    + " schedule={} failure={}", row.tenantId(),
                    row.scheduleId(), error.getMessage(), error);
            return 0;
        } finally {
            store.release(row.tenantId(), row.scheduleId(), owner, fence,
                    clock.get());
        }
    }

    /** Claims whose answer was lost: the same operation, re-driven, each
     *
     * 応答を失った各処理では同一の操作を再試行する。1行の拒否が他の行や実行枠を妨げないよう、
     * 個別に処理する。
     * on its own so one refusing row never blocks the others or the slots. */
    private int redrive(ScheduleRow row, long fence, long now) {
        int fired = 0;
        for (OccurrenceRow firing : store.findFiring(row.tenantId(),
                row.scheduleId(), now)) {
            try {
                if (fire(row, firing, owner, fence, now)) {
                    fired++;
                }
            } catch (RuntimeException error) {
                defer(row, firing, owner, fence, error, now);
            }
        }
        return fired;
    }

    private int work(ScheduleRow row, long fence, long now) {
        ZoneId zone = CronSlots.resolve(row.timezone()).orElse(null);
        CronSlots.Matcher matcher;
        try {
            matcher = zone == null ? null : CronSlots.compile(row.cron());
        } catch (IllegalArgumentException error) {
            matcher = null;
        }
        if (zone == null || matcher == null) {
            store.block(row.tenantId(), row.scheduleId(), owner, fence,
                    zone == null ? "timezone " + row.timezone()
                            + " does not resolve on this host"
                            : "cron " + row.cron() + " does not compile",
                    now);
            return 0;
        }
        long from = Math.max(row.armedAt(), now - settings.getLookback()
                .toMillis());
        if (row.watermarkSlot() != null) {
            from = Math.max(from, row.watermarkSlot());
        }
        CronSlots.Slots window = CronSlots.between(matcher, zone, from, now,
                settings.getMaxSlotsPerTick());
        if (window.truncated()) {
            LOG.warn("automation window cut at its oldest end tenant={}"
                    + " schedule={} kept={}", row.tenantId(), row.scheduleId(),
                    window.slots().size());
        }
        int fired = 0;
        Set<Long> catchUp = catchUpSlots(row, window.slots(), now);
        for (long slot : window.slots()) {
            boolean timely = now - slot <= settings.getLateTolerance()
                    .toMillis();
            if (timely || catchUp.contains(slot)) {
                if (decide(row, fence, slot, timely ? TRIGGER_SCHEDULED
                        : TRIGGER_CATCH_UP, now)) {
                    fired++;
                }
            } else if (record(row, fence, CronSlots.occurrenceKey(slot), slot,
                    TRIGGER_SCHEDULED, AutomationLedgerStore.OUTCOME_MISSED,
                    null, now).isEmpty()) {
                return fired;
            }
        }
        // Every minute up to now is covered: the next tick starts here, and
        // a later revision never re-arms a covered slot.
        // 現在までの各分を処理済みとする。次の周期はこの位置から始まり、後で定義が改訂されても処理済みの
        // 枠が再び実行対象になることはない。
        long covered = Math.floorDiv(now, 60_000L) * 60_000L;
        if (covered > from) {
            store.advanceWatermark(row.tenantId(), row.scheduleId(), owner,
                    fence, covered, now);
        }
        return fired;
    }

    /** The late slots the catch-up policy fires: none, the newest, or N. （遅れた枠のうち補完ポリシーで起動する分。なし、最新の1枠、または N 枠。） */
    private Set<Long> catchUpSlots(ScheduleRow row, List<Long> slots,
            long now) {
        List<Long> late = new ArrayList<>();
        for (long slot : slots) {
            if (now - slot > settings.getLateTolerance().toMillis()) {
                late.add(slot);
            }
        }
        Set<Long> chosen = new HashSet<>();
        int keep = switch (row.catchUp()) {
            case "latest" -> 1;
            case "bounded" -> row.catchUpLimit() == null ? 0
                    : (int) Math.min(row.catchUpLimit(), late.size());
            default -> 0;
        };
        for (int index = Math.max(0, late.size() - keep); index < late.size();
                index++) {
            chosen.add(late.get(index));
        }
        return chosen;
    }

    /**
     * One due slot: an existing decision stands; a target that is not
     * active skips; the overlap policy admits against the active count; an
     * admitted occurrence is recorded firing before the Harness is asked.
     *
     * 期限を迎えた1枠を処理する。既存の判定は維持し、対象が非アクティブならスキップする。
     * 重複ポリシーに従い実行中の件数を基に受け入れを決め、許可した実行は Harness へ依頼する前に起動
     * 処理中と記録する。
     */
    private boolean decide(ScheduleRow row, long fence, long slot,
            String trigger, long now) {
        String key = CronSlots.occurrenceKey(slot);
        if (store.findOccurrence(row.tenantId(), row.scheduleId(), key)
                .isPresent()) {
            return false;
        }
        String refusal = admissionRefusal(row);
        if ((REASON_OVERLAP.equals(refusal) || REASON_COUNT_LIMIT
                .equals(refusal)) && !store.hasOpenTurn(row.tenantId(),
                row.sessionId())) {
            // A run stuck with its Harness dead holds this refusal — and
            // its wake turn's parked lease on the Workspace — for as long
            // as no fire or Turn loads the Session: under overlap `skip`
            // nothing ever will. Ask the Harness to reconcile the blocking
            // runs first: a live one answers unchanged and the refusal
            // stands; a crashed one settles and frees the slot chain and
            // the lease; a definition the Harness reports retired refresh-
            // retires here instead of standing forever.
            // Harness が停止したまま残った実行は、起動や Turn が Session を読み込むまで、この拒否状態と
            // ウェイク用 Turn が Workspace に保持するリースを解放しない。重複ポリシーが skip ならその機会
            // は来ない。まず Harness に妨げとなっている実行を照合させる。実行中なら状態は変わらず拒否を
            // 維持し、異常終了なら確定して後続枠とリースを解放する。Harness が廃止済みと報告した定義もここ
            // で反映して廃止し、拒否が続くのを防ぐ。
            ReconcileOutcome outcome = reconcileBlockingRuns(row);
            if (outcome.definitionEnded()) {
                record(row, fence, key, slot, trigger,
                        AutomationLedgerStore.OUTCOME_SKIPPED,
                        REASON_DEFINITION_RETIRED, now);
                return false;
            }
            if (!outcome.resolved().isEmpty()) {
                // The mirror's correction rides the event stream the
                // commit that answered just applied (the host store's
                // commit applies the record synchronously); a mirror that
                // lags is the unit-fake's shape. Price off the recounted
                // active, subtracting only what STILL appears blocking:
                // resolving what the answer proved terminal while the
                // mirror already drops it must not subtract twice.
                // ミラーの訂正は、応答を返したコミットが直前に適用したイベントストリームで届く。
                // ホストのストアではコミット時に同期的に記録を適用し、ミラーが遅れるのは単体テストの代替実装
                // の挙動である。実行中の件数を数え直し、その時点でも妨げとなっているものだけを差し引く。
                // 終了が確認された実行をミラーがすでに除外していれば、二重に差し引かない。
                int fanOut = Math.max(2, settings.getConcurrency() + 1);
                int after = store.countActive(row.tenantId(),
                        row.scheduleId());
                int lagging = 0;
                Set<String> still = new HashSet<>();
                for (OccurrenceView blocking : store.findBlockingRuns(
                        row.tenantId(), row.scheduleId(), fanOut)) {
                    still.add(blocking.occurrence().occurrenceKey());
                }
                for (String asked : outcome.resolved()) {
                    if (still.contains(asked)) {
                        lagging++;
                    }
                }
                refusal = countRefusal(row, after - lagging);
            }
        }
        if (refusal != null) {
            record(row, fence, key, slot, trigger,
                    AutomationLedgerStore.OUTCOME_SKIPPED, refusal, now);
            return false;
        }
        Optional<OccurrenceRow> occurrence = record(row, fence, key, slot,
                trigger, AutomationLedgerStore.OUTCOME_FIRING, null, now);
        if (occurrence.isEmpty() || !AutomationLedgerStore.OUTCOME_FIRING
                .equals(occurrence.get().outcome())) {
            return false;
        }
        try {
            return fire(row, occurrence.get(), owner, fence, now);
        } catch (RuntimeException error) {
            defer(row, occurrence.get(), owner, fence, error, now);
            return false;
        }
    }

    /**
     * What one decision learned by reconciling: the occurrence keys whose
     * runs the pass provably unblocked, and whether the definition — or its
     * Session, as the Store confirms — is gone for good.
     *
     * 1回の判定で照合により判明した内容。実行を妨げなくなったことが確認できたオカレンスのキーと、
     * 定義自体、あるいはストアが確認するその Session が恒久的に失われたかどうか。
     */
    private record ReconcileOutcome(Set<String> resolved,
            boolean definitionEnded) {
    }

    /**
     * The blocking occurrences of a count-based refusal, reconciled with
     * the Harness: for each it loads its Session — the wake pump's crash
     * classification and aftermath run there — and answers whether the
     * crashed wake turn's run settled, its park cleared and its lease
     * came back. A live run reports untouched; an unanswered reconcile
     * keeps the refusal and the next due slot retries; a retired
     * definition or Session ends here, the way a fired answer's refusal
     * refresh-terminates its mirror.
     *
     * 件数に基づく拒否の原因となった実行を Harness と照合する。それぞれの Session を読み込んで
     * ウェイク処理の異常終了の分類と後処理を実行し、該当するウェイク用 Turn の実行が確定したか、
     * 保留状態が解けてリースが戻ったかを返す。稼働中の実行には手を加えない。応答が得られなければ拒否
     * を維持して次の枠で再試行する。定義や Session が廃止済みなら、起動に対する拒否応答を受けて
     * ミラーへ終了を反映するときと同様に、ここで終了する。
     */
    private ReconcileOutcome reconcileBlockingRuns(ScheduleRow row) {
        Set<String> resolved = new HashSet<>();
        for (OccurrenceView blocking : store.findBlockingRuns(row.tenantId(),
                row.scheduleId(),
                Math.max(2, settings.getConcurrency() + 1))) {
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("operationId", UUID.randomUUID().toString());
            body.put("kind", "reconcile_run");
            body.put("scheduleId", row.scheduleId());
            body.put("occurrenceKey", blocking.occurrence().occurrenceKey());
            try {
                Map<String, Object> answer = harness.runAutomationOperation(
                        row.tenantId(), row.sessionId(), body);
                Object run = answer.get("run");
                // Resolution keys on what the ASKED occurrence's run
                // proves, never on the route's repaired flag: the route
                // may have settled a different, older pending input
                // while this run is still live, and the journal
                // vocabulary's `settled` is the mirror's `completed`.
                // 判定は要求したオカレンスの実行記録を根拠とし、経路が返す repaired フラグには依存しない。
                // その実行が続いていても、経路側では別の古い保留入力を確定させた可能性がある。ジャーナルの
                // settled はミラー上の completed に相当する。
                String state = run instanceof Map<?, ?> summary
                        ? String.valueOf(summary.get("state"))
                        : null;
                if ("settled".equals(state) || "completed".equals(state)
                        || "failed".equals(state) || "cancelled".equals(state)) {
                    resolved.add(blocking.occurrence().occurrenceKey());
                }
            } catch (HarnessHttpFailure error) {
                String code = errorCode(error);
                if ("automation_retired".equals(code)
                        || "automation_not_found".equals(code)
                        || sessionEnded(row, code)) {
                    // The chain — or its Session — is gone for good:
                    // refresh the mirror like a fired answer does instead
                    // of recording skipped-overlap for every future slot.
                    // この一連の実行、またはその Session は恒久的に失われた。以後の枠をすべて重複による
                    // スキップと記録せず、起動応答の場合と同じようにミラーを更新する。
                    store.retire(row.tenantId(), row.scheduleId(),
                            clock.get());
                    return new ReconcileOutcome(resolved, true);
                }
                // An unanswered reconcile tries nothing further this
                // decision: the refusal it stood behind is the accurate
                // record, and the next due slot re-drives the repair.
                // 照合の応答がなければ今回の判定で先には進まない。元の拒否をそのまま正確な記録として残し、
                // 次の枠で修復を再試行する。
                LOG.warn("automation reconcile failed tenant={} schedule={}"
                        + " occurrence={} failure={}", row.tenantId(),
                        row.scheduleId(), blocking.occurrence()
                                .occurrenceKey(), error.getMessage());
            } catch (RuntimeException error) {
                LOG.warn("automation reconcile failed tenant={} schedule={}"
                        + " occurrence={} failure={}", row.tenantId(),
                        row.scheduleId(), blocking.occurrence()
                                .occurrenceKey(), error.getMessage());
            }
        }
        return new ReconcileOutcome(resolved, false);
    }

    /** Why a due occurrence may not fire now, or null when it may. （到来した枠で今すぐ起動できない理由。起動可能なら null。） */
    public String admissionRefusal(ScheduleRow row) {
        if (!"ACTIVE".equals(store.sessionStatus(row.tenantId(),
                row.sessionId()))) {
            return REASON_SESSION_NOT_ACTIVE;
        }
        // A public Turn waiting on the Session is retried by the dispatcher
        // with backoff, while the wake pump starts a queued automation input
        // the moment the Session idles: under any overlap policy a new fire
        // would overtake the Turn, and a recurring definition could starve
        // it indefinitely. The waiting Turn goes first.
        // Session を待つ公開 Turn はディスパッチャーがバックオフして再試行する。一方、ウェイク処理は
        // Session が空くとすぐに待機中の自動処理入力を開始する。どの重複ポリシーでも新たな起動が先を
        // 越し、定期実行なら Turn が永遠に待たされ得るため、待機中の Turn を優先する。
        if (store.hasOpenTurn(row.tenantId(), row.sessionId())) {
            return REASON_OVERLAP;
        }
        return countRefusal(row,
                store.countActive(row.tenantId(), row.scheduleId()));
    }

    /**
     * Whether a {@code hosted_session_not_found} refusal means the Session
     * ended. It proves only that the answering Harness does not hold the
     * Session — a pool member that drained and released it answers the same
     * (#15795) — so the Store decides. A Session that left ACTIVE never
     * returns to it, and admission skips every slot it would fire, so its
     * definitions end with it. One still ACTIVE takes a transient refusal's
     * path — the fire's bounded backoff, the reconcile's standing refusal —
     * and its mirror stays live.
     *
     * hosted_session_not_found という拒否が Session の終了を意味するかを判定する。この応答で分かるの
     * は、その Harness が Session を保持していないことだけである。処理を完了して Session を手放した
     * プールメンバーも同じ応答を返すため（#15795）、ストアで判定する。ACTIVE を離れた Session
     * はそこへ戻らず、受け入れ判定でも全枠がスキップされるので定義も終了する。まだ ACTIVE なら一時的
     * な拒否として扱い、起動側は上限付きバックオフ、照合側は拒否を維持する。ミラーは存続させる。
     */
    private boolean sessionEnded(ScheduleRow row, String code) {
        return "hosted_session_not_found".equals(code)
                && !"ACTIVE".equals(store.sessionStatus(row.tenantId(),
                        row.sessionId()));
    }

    /** The count-based arm of the admission, priced against {@code active}. （受け入れ判定のうち、実行中の件数 active に基づく部分。） */
    private String countRefusal(ScheduleRow row, int active) {
        return switch (row.overlap()) {
            case "queue_one" -> active < 2 ? null : REASON_OVERLAP;
            case "allow" -> active < settings.getConcurrency() ? null
                    : REASON_COUNT_LIMIT;
            default -> active < 1 ? null : REASON_OVERLAP;
        };
    }

    private Optional<OccurrenceRow> record(ScheduleRow row, long fence,
            String key, Long slot, String trigger, String outcome,
            String reason, long now) {
        return store.recordOccurrence(OccurrenceRow.decision(row, key, slot,
                trigger, outcome, reason, fence, now), owner);
    }

    /**
     * Fires one firing occurrence through the Harness and settles its row
     * under the caller's lease ({@code owner}, {@code fence}): fired on an
     * answer; a definition that moved under it is re-read once and the row
     * re-pinned to the live revision before a second try, else skipped; a
     * definition that ended skips and retires the mirror. Anything else
     * propagates to the caller's backoff.
     *
     * 起動処理中のオカレンスを Harness 経由で1件起動し、呼び出し元のリース（owner、fence）の下で行の
     * 結果を確定する。正常応答なら起動済みとする。途中で定義に変更があれば一度だけ再読込し、
     * 現在のリビジョンに行を結び直して再試行し、それでも合わなければスキップする。定義が終了していれ
     * ばスキップしてミラーを廃止する。他の失敗は呼び出し元へ伝え、バックオフに従う。
     */
    public boolean fire(ScheduleRow row, OccurrenceRow occurrence,
            String owner, long fence, long now) {
        return fire(row, occurrence, owner, fence, now, true);
    }

    private boolean fire(ScheduleRow row, OccurrenceRow occurrence,
            String owner, long fence, long now, boolean mayRepin) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("operationId", UUID.randomUUID().toString());
        body.put("kind", "fire_run");
        body.put("scheduleId", row.scheduleId());
        body.put("definitionRevision", occurrence.definitionRevision());
        body.put("occurrenceKey", occurrence.occurrenceKey());
        body.put("trigger", occurrence.trigger());
        body.put("firedAt", now);
        Map<String, Object> answer;
        try {
            answer = harness.runAutomationOperation(row.tenantId(),
                    row.sessionId(), body);
        } catch (HarnessHttpFailure error) {
            String code = errorCode(error);
            if ("automation_revision_stale".equals(code)) {
                // A definition changed after this scanner read it: reload
                // the committed projection and re-pin the claim once.
                // スキャナーが読んだ後で定義が変わった。コミット済みの投影を読み直し、処理権の対象リビジョン
                // を一度だけ設定し直す。
                Optional<ScheduleRow> moved = Optional.empty();
                if (mayRepin) {
                    moved = store.findSchedule(row.tenantId(),
                            row.scheduleId());
                }
                if (moved.isPresent()
                        && AutomationLedgerStore.STATE_LIVE.equals(
                                moved.get().state())
                        && moved.get().definitionRevision()
                                != occurrence.definitionRevision()
                        && store.repinOccurrence(row.tenantId(),
                                row.scheduleId(), occurrence.occurrenceKey(),
                                moved.get().definitionRevision(), owner,
                                fence, now)) {
                    return fire(moved.get(), store.findOccurrence(
                            row.tenantId(), row.scheduleId(),
                            occurrence.occurrenceKey()).orElse(occurrence),
                            owner, fence, now, false);
                }
                store.settleOccurrence(row.tenantId(), row.scheduleId(),
                        occurrence.occurrenceKey(),
                        AutomationLedgerStore.OUTCOME_SKIPPED,
                        REASON_REVISION_STALE, owner, fence, now);
                return false;
            }
            if ("automation_retired".equals(code)
                    || "automation_not_found".equals(code)
                    || sessionEnded(row, code)) {
                store.settleOccurrence(row.tenantId(), row.scheduleId(),
                        occurrence.occurrenceKey(),
                        AutomationLedgerStore.OUTCOME_SKIPPED,
                        REASON_DEFINITION_RETIRED, owner, fence, now);
                store.retire(row.tenantId(), row.scheduleId(), now);
                return false;
            }
            if (error.getStatusCode() >= 400 && error.getStatusCode() < 500
                    && DEFINITIVE_REFUSALS.contains(code)) {
                // Only the route's definitive automation refusals settle a
                // slot forever: every other 4xx — a transient session-state
                // one like hosted_session_blocked most of all — defers and
                // re-drives under the bounded backoff, visible at
                // MAX_FIRE_ATTEMPTS rather than skipped forever.
                // 枠を永久に確定させるのは、この経路が返す確定的な自動処理の拒否だけである。他の 4xx、特に
                // hosted_session_blocked など一時的な Session 状態による拒否は保留して上限付きバックオフで再
                // 試行する。永続的なスキップにはせず、MAX_FIRE_ATTEMPTS に達した時点で表面化させる。
                store.settleOccurrence(row.tenantId(), row.scheduleId(),
                        occurrence.occurrenceKey(),
                        AutomationLedgerStore.OUTCOME_SKIPPED, code, owner,
                        fence, now);
                return false;
            }
            throw error;
        }
        // A gated definition answers how its probe decided: only a delivery
        // claimed a run; every other outcome settles the slot skipped under
        // its own reason, with the detail. The definition's gate status
        // moves once the occurrence is settled, so a settle that fails and is
        // re-driven does not count its replayed answer twice.
        // ゲート付き定義の応答はプローブの判定を伝える。配送した場合だけ実行の処理権を取得しており、
        // 他の結果はそれぞれの理由と詳細を添えて枠をスキップと確定する。定義のゲート状態はオカレンスの
        // 確定後に更新する。確定に失敗して再試行しても、再生された応答を二重計上しない。
        if (answer != null && answer.get("gate") instanceof Map<?, ?> gate) {
            String outcome = String.valueOf(gate.get("outcome"));
            String detail = gate.get("detail") instanceof String text
                    ? text : null;
            if (!AutomationLedgerStore.GATE_DELIVERED.equals(outcome)) {
                String reason = switch (outcome) {
                    case AutomationLedgerStore.GATE_QUIET -> REASON_GATE_QUIET;
                    case AutomationLedgerStore.GATE_UNKNOWN ->
                        REASON_GATE_UNKNOWN;
                    case AutomationLedgerStore.GATE_BLOCKED ->
                        REASON_GATE_BLOCKED;
                    default -> REASON_GATE_FAILED;
                };
                if (store.settleOccurrence(row.tenantId(), row.scheduleId(),
                        occurrence.occurrenceKey(),
                        AutomationLedgerStore.OUTCOME_SKIPPED, reason, detail,
                        owner, fence, now)) {
                    store.recordGateOutcome(row,
                            occurrence.definitionRevision(), owner, fence,
                            outcome, detail, now);
                }
                return false;
            }
            boolean fired = store.settleOccurrence(row.tenantId(),
                    row.scheduleId(), occurrence.occurrenceKey(),
                    AutomationLedgerStore.OUTCOME_FIRED, null, owner, fence, now);
            if (fired) {
                store.recordGateOutcome(row, occurrence.definitionRevision(),
                        owner, fence, outcome, detail, now);
            }
            return fired;
        }
        return store.settleOccurrence(row.tenantId(), row.scheduleId(),
                occurrence.occurrenceKey(), AutomationLedgerStore.OUTCOME_FIRED,
                null, owner, fence, now);
    }

    /**
     * A fire whose answer could not be obtained: the claim stays firing
     * and is re-driven with backoff; past the bound it is recorded unknown
     * — visible, never re-driven, never counted as a run that ended.
     *
     * 起動の応答を取得できなかった場合、処理権を起動処理中に保ち、バックオフして再試行する。
     * 上限を越えたら不明と記録して結果を見える形で残す。以後は再試行せず、終了した実行の件数にも含め
     * ない。
     */
    void defer(ScheduleRow row, OccurrenceRow occurrence, String owner,
            long fence, RuntimeException error, long now) {
        int attempts = occurrence.attempts() + 1;
        if (attempts >= MAX_FIRE_ATTEMPTS) {
            store.settleOccurrence(row.tenantId(), row.scheduleId(),
                    occurrence.occurrenceKey(),
                    AutomationLedgerStore.OUTCOME_UNKNOWN,
                    REASON_ANSWER_UNOBTAINABLE, owner, fence, now);
            LOG.warn("automation claim gives up tenant={} schedule={}"
                    + " occurrence={} after={} failure={}", row.tenantId(),
                    row.scheduleId(), occurrence.occurrenceKey(), attempts,
                    error.getMessage());
            return;
        }
        long delay = Math.min(300_000L, 1_000L * (1L << Math.min(attempts, 8)));
        store.deferOccurrence(row.tenantId(), row.scheduleId(),
                occurrence.occurrenceKey(), attempts, now + delay,
                error.getMessage(), owner, fence, now);
        LOG.warn("automation fire deferred tenant={} schedule={} occurrence={}"
                + " attempt={} failure={}", row.tenantId(), row.scheduleId(),
                occurrence.occurrenceKey(), attempts, error.getMessage());
    }

    static String errorCode(HarnessHttpFailure error) {
        String code = error.getErrorCode();
        return code != null ? code
                : HarnessConflictCodes.bodyCode(error.getResponseBody());
    }
}
