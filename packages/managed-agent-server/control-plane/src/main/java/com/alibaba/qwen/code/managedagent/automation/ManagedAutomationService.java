package com.alibaba.qwen.code.managedagent.automation;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.session.HarnessConflictCodes;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.ApiModels.AutomationDefinitionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicAutomation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicAutomationGateStatus;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicAutomationRun;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.CommandRow;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.OccurrenceCursor;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.OccurrencePage;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.OccurrenceRow;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.OccurrenceView;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.ScheduleCursor;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.SchedulePage;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.ScheduleRow;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.function.Supplier;
import java.util.regex.Pattern;

/**
 * H6b: the control plane's automation service. Public mutations are
 * relayed to the target Session's Hosted Harness, whose authority commits
 * the definition revision and its SQL projection or the manual run. The
 * response is replayed by Idempotency-Key. Reads answer from the
 * ledger alone. See docs/design/2026-10-07-managed-automation-runtime.md,
 * decisions 11 and 12.
 *
 * H6b の制御プレーンの自動処理サービス。公開 API の変更要求を対象 Session の Hosted Harness
 * に中継する。定義のリビジョンとその SQL 投影、または手動実行をコミットする権限は Harness
 * にある。応答は Idempotency-Key を使って再生する。読み取りには台帳だけで応答する。
 * docs/design/2026-10-07-managed-automation-runtime.md の決定事項11、12を参照。
 */
@Service
public class ManagedAutomationService {
    private static final Pattern SCHEDULE_ID = Pattern.compile(
            "^asch_[0-9a-f]{32}$");
    private static final DateTimeFormatter SLOT = DateTimeFormatter
            .ofPattern("uuuu-MM-dd'T'HH:mm:ss'Z'").withZone(ZoneOffset.UTC);
    private static final int MAX_DEFINITIONS = 32;

    private final AutomationLedgerStore ledger;
    private final SessionQueryStore sessions;
    private final ManagedWorkspaceRegistry workspaces;
    private final HarnessConnector harness;
    private final AutomationScanner scanner;
    private final RequestDigests digests;
    private final ObjectMapper mapper;
    private final ManagedAgentSettings.Automation settings;
    private final boolean sessionStoreEnabled;
    private final Supplier<Long> clock;
    /** The lease this instance holds a definition under for a manual run. （手動実行のためにこのインスタンスが定義に対して保持するリース。） */
    private final String owner = "automation-api-" + UUID.randomUUID();

    @Autowired
    public ManagedAutomationService(AutomationLedgerStore ledger,
            SessionQueryStore sessions, ManagedWorkspaceRegistry workspaces,
            HarnessConnector harness, AutomationScanner scanner,
            RequestDigests digests, @Qualifier("managedAgentObjectMapper") ObjectMapper mapper,
            ManagedAgentSettings properties) {
        this(ledger, sessions, workspaces, harness, scanner, digests, mapper,
                properties.getAutomation(),
                properties.getSessionStore().isEnabled(),
                System::currentTimeMillis);
    }

    ManagedAutomationService(AutomationLedgerStore ledger,
            SessionQueryStore sessions, ManagedWorkspaceRegistry workspaces,
            HarnessConnector harness, AutomationScanner scanner,
            RequestDigests digests, ObjectMapper mapper,
            ManagedAgentSettings.Automation settings,
            boolean sessionStoreEnabled, Supplier<Long> clock) {
        this.ledger = ledger;
        this.sessions = sessions;
        this.workspaces = workspaces;
        this.harness = harness;
        this.scanner = scanner;
        this.digests = digests;
        this.mapper = mapper;
        this.settings = settings;
        this.sessionStoreEnabled = sessionStoreEnabled;
        this.clock = clock;
    }

    public record Result<T>(T body, boolean replayed) {
    }

    // --- mutations ---
    // 変更操作

    public Result<PublicAutomation> create(String tenantId, String actorId,
            String idempotencyKey, AutomationDefinitionRequest request) {
        requireActor(actorId);
        ManagedAgentService.validateIdempotencyKey(idempotencyKey);
        if (request.sessionId() == null || request.sessionId().isEmpty()) {
            throw new ManagedAgentException(400,
                    "invalid_automation", "session_id is required.");
        }
        Map<String, Object> definition = definition(request, true);
        String requestDigest = digests.digest(Map.of("operation", "create",
                "sessionId", request.sessionId(), "definition", definition));
        Optional<Result<PublicAutomation>> replay = replay(tenantId, actorId,
                idempotencyKey, requestDigest, PublicAutomation.class);
        if (replay.isPresent()) {
            return replay.get();
        }
        SessionRecord session = requireCreatorSession(tenantId, actorId,
                request.sessionId());
        requireEnabled();
        // The definition id is derived from the key: a retry of THIS
        // key's own landed definition re-drives rather than growing the
        // count, so the capacity this operation itself consumed can never
        // refuse its own recovery. The identity is tenant-scoped while a
        // journal is Session-scoped, so the lost row case is checked
        // against the durable mirror first: the key having landed on
        // another Session is a conflict, never a relay that would mint a
        // second definition the mirror then shadows.
        // 定義 ID はキーから導出する。同じキーで作成済みの定義を再試行しても件数は増えず、同じ操作を再
        // 実行するので、自身が消費した容量が自身の復旧を拒むことはない。識別子の範囲はテナント、
        // ジャーナルの範囲は Session である。行を失った場合はまず永続ミラーを確認し、同じキーが別の
        // Session に確定済みなら競合とする。2つ目の定義を中継で作成してミラーの裏に隠れる事態を避ける。
        String scheduleId = scheduleIdFor(tenantId, idempotencyKey);
        Optional<ScheduleRow> landed = ledger.findSchedule(tenantId,
                scheduleId);
        if (landed.isEmpty()
                && ledger.countLive(tenantId, session.sessionId())
                        >= MAX_DEFINITIONS) {
            throw new ManagedAgentException(409,
                    "automation_count_limit", "A Session holds at most "
                    + MAX_DEFINITIONS + " live automation definitions.");
        }
        if (landed.isPresent()
                && !landed.get().sessionId().equals(request.sessionId())) {
            throw new ManagedAgentException(409,
                    "automation_operation_conflict",
                    "The Idempotency-Key already landed on another Session.");
        }
        // Claim the identity before any side effect: the row is durable
        // from here on, so a lost answer or a concurrent request under
        // the same key meets this binding instead of committing twice. A
        // claim already held by the identical request is its own redrive.
        // 副作用が生じる前に識別子の処理権を確保する。ここから行は永続化済みなので、応答を失った場合も
        // 同じキーの同時要求も既存の結び付けを参照し、二重コミットしない。同一要求がすでに処理権を保持し
        // ている場合は自身の再試行である。
        boolean claimed = ledger.claimCommand(session.sessionId(), new CommandRow(tenantId,
                idempotencyKey, actorId, requestDigest, scheduleId, ""),
                clock.get());
        if (!claimed) {
            Optional<Result<PublicAutomation>> concurrent = replay(tenantId,
                    actorId, idempotencyKey, requestDigest,
                    PublicAutomation.class);
            if (concurrent.isPresent()) {
                return concurrent.get();
            }
        }
        Map<String, Object> answer = define(session, actorId, scheduleId,
                definition, operationIdFor(tenantId, idempotencyKey),
                idempotencyKey, requestDigest);
        PublicAutomation created = committedDefinition(session, answer);
        remember(tenantId, actorId, idempotencyKey, requestDigest, scheduleId,
                created);
        return new Result<>(created, replayed(answer));
    }

    public Result<PublicAutomation> update(String tenantId, String actorId,
            String automationId, String idempotencyKey,
            AutomationDefinitionRequest request) {
        requireActor(actorId);
        ManagedAgentService.validateIdempotencyKey(idempotencyKey);
        requireScheduleId(automationId);
        Map<String, Object> definition = definition(request, false);
        String requestDigest = digests.digest(Map.of("operation", "update",
                "automationId", automationId,
                "sessionId", request.sessionId() == null ? ""
                        : request.sessionId(),
                "definition", definition));
        Optional<Result<PublicAutomation>> replay = replay(tenantId, actorId,
                idempotencyKey, requestDigest, PublicAutomation.class);
        if (replay.isPresent()) {
            return replay.get();
        }
        ScheduleRow row = requireReadable(tenantId, actorId, automationId);
        SessionRecord session = requireCreatorSession(tenantId, actorId,
                row.sessionId());
        requireLive(row);
        if (request.sessionId() != null
                && !request.sessionId().equals(row.sessionId())) {
            throw new ManagedAgentException(400,
                    "invalid_automation",
                    "session_id cannot change after creation.");
        }
        requireEnabled();
        // Claim before the relay, as create does: the row binds this
        // request before its side effect, and only this digest settles it.
        // 作成時と同様に、中継前に処理権を確保する。副作用の前に行をこの要求に結び付け、同じダイジェスト
        // の要求だけが結果を確定できる。
        boolean claimed = ledger.claimCommand(session.sessionId(), new CommandRow(tenantId,
                idempotencyKey, actorId, requestDigest, automationId, ""),
                clock.get());
        if (!claimed) {
            Optional<Result<PublicAutomation>> concurrent = replay(tenantId,
                    actorId, idempotencyKey, requestDigest,
                    PublicAutomation.class);
            if (concurrent.isPresent()) {
                return concurrent.get();
            }
        }
        Map<String, Object> answer = define(session, actorId, automationId,
                definition, operationIdFor(tenantId, idempotencyKey),
                idempotencyKey, requestDigest);
        PublicAutomation revised = committedDefinition(session, answer);
        remember(tenantId, actorId, idempotencyKey, requestDigest,
                automationId, revised);
        return new Result<>(revised, replayed(answer));
    }

    public Result<PublicAutomation> retire(String tenantId, String actorId,
            String automationId, String idempotencyKey) {
        requireActor(actorId);
        ManagedAgentService.validateIdempotencyKey(idempotencyKey);
        requireScheduleId(automationId);
        String requestDigest = digests.digest(Map.of("operation", "retire",
                "automationId", automationId));
        Optional<Result<PublicAutomation>> replay = replay(tenantId, actorId,
                idempotencyKey, requestDigest, PublicAutomation.class);
        if (replay.isPresent()) {
            return replay.get();
        }
        ScheduleRow row = requireReadable(tenantId, actorId, automationId);
        SessionRecord session;
        try {
            session = requireCreatorSession(tenantId, actorId,
                    row.sessionId());
        } catch (ManagedAgentException error) {
            // Design decision 9: the Harness commits the terminal
            // revision while its Session is reachable. A definition
            // whose Session is not ACTIVE (closed, archived) can never
            // be relayed to again, so the local retire stands as the
            // fallback — otherwise nothing could ever retire it and
            // every due slot would write a skipped occurrence forever.
            // 設計の決定事項9。Session に到達できる間は Harness が終端リビジョンをコミットする。Session
            // が閉鎖またはアーカイブされ ACTIVE でなくなった定義には再び中継できないため、ローカルでの廃止
            // を代替経路とする。これがなければ定義を廃止できず、以後の全実行枠にスキップを延々と記録する
            // ことになる。
            if (!"session_not_active".equals(error.getCode())) {
                throw error;
            }
            session = null;
        }
        requireEnabled();
        // The same pre-relay claim create uses: a late or re-driven
        // request meets the binding, and only the owner settles it.
        // 作成と同じく中継前に処理権を確保する。遅れて到着した要求や再試行はこの結び付けを参照し、
        // 所有者だけが確定できる。
        boolean claimed = ledger.claimCommand(row.sessionId(), new CommandRow(tenantId,
                idempotencyKey, actorId, requestDigest, automationId, ""),
                clock.get());
        if (!claimed) {
            Optional<Result<PublicAutomation>> concurrent = replay(tenantId,
                    actorId, idempotencyKey, requestDigest,
                    PublicAutomation.class);
            if (concurrent.isPresent()) {
                return concurrent.get();
            }
        }
        if (!AutomationLedgerStore.STATE_LIVE.equals(row.state())) {
            // Retiring a retired definition is its own replay.
            // 廃止済みの定義に対する廃止要求は、同じ操作の再生に当たる。
            PublicAutomation already = publicAutomation(row);
            remember(tenantId, actorId, idempotencyKey, requestDigest,
                    automationId, already);
            return new Result<>(already, true);
        }
        if (session == null) {
            // The local retire: the same terminal mirror, so no due slot
            // of this definition is decided again; a reconcile that
            // reaches the Session later finishes the journal side.
            // ローカルでの廃止でもミラーを同じ終端状態に移し、この定義の枠を再び判定しないようにする。
            // 後で Session に到達できた際の照合でジャーナル側も完了する。
            ledger.retire(tenantId, automationId, clock.get());
            PublicAutomation retired = publicAutomation(ledger
                    .findSchedule(tenantId, automationId).orElseThrow());
            remember(tenantId, actorId, idempotencyKey, requestDigest,
                    automationId, retired);
            return new Result<>(retired, false);
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("operationId", operationIdFor(tenantId, idempotencyKey));
        body.put("kind", "retire_schedule");
        body.put("scheduleId", automationId);
        Map<String, Object> answer = relayClaimed(tenantId, idempotencyKey,
                requestDigest, actorId, session, body);
        PublicAutomation retired = committedDefinition(session, answer);
        ledger.retire(tenantId, automationId, clock.get());
        remember(tenantId, actorId, idempotencyKey, requestDigest,
                automationId, retired);
        return new Result<>(retired, replayed(answer));
    }

    /**
     * Session-scoped retire for the internal writer-binding routes. The
     * binding authorized this exact Session, so a definition of any other
     * Session is invisible (404) before any side effect; the actor is the
     * bound Session's creator. Unlike the public retire this is ungated
     * (design decision 2): an operator can retire what the gate stopped. The
     * not-ACTIVE local fallback and the claim/replay discipline are inherited.
     *
     * 内部の書き込み主体のバインディングを使う経路向けに、Session 単位で定義を廃止する。
     * 認可対象はその Session だけなので、別の Session の定義は副作用が生じる前に 404 とし、
     * 操作主体には対象 Session の作成者を使う。公開の廃止経路と異なりゲートを適用せず（決定事項2）、
     * ゲートが停止した対象も運用者が廃止できる。非 ACTIVE 時のローカル代替経路と、処理権取得・再生の
     * 規則は共通である。
     */
    public Result<PublicAutomation> retireSession(String tenantId,
            String sessionId, String actorId, String automationId,
            String idempotencyKey) {
        requireActor(actorId);
        ManagedAgentService.validateIdempotencyKey(idempotencyKey);
        requireScheduleId(automationId);
        String requestDigest = digests.digest(Map.of("operation", "retire",
                "automationId", automationId));
        // Verify the definition belongs to the bound Session before answering
        // a replay (design decision 2): a foreign Session must not receive the
        // committed record even when it presents the same idempotency key.
        // 再生に応答する前に、定義がバインディングで指定された Session に属することを確認する（決定事項
        // 2）。同じ冪等性キーを提示しても、別の Session にはコミット済みの記録を返さない。
        ScheduleRow row = ledger.findSchedule(tenantId, automationId)
                .orElseThrow(() -> new ManagedAgentException(404,
                        "automation_not_found",
                        "The automation was not found."));
        if (!sessionId.equals(row.sessionId())) {
            throw new ManagedAgentException(404,
                    "automation_not_found", "The automation was not found.");
        }
        Optional<Result<PublicAutomation>> replay = replay(tenantId, actorId,
                idempotencyKey, requestDigest, PublicAutomation.class);
        if (replay.isPresent()) {
            return replay.get();
        }
        SessionRecord session;
        try {
            session = requireCreatorSession(tenantId, actorId, sessionId);
        } catch (ManagedAgentException error) {
            if (!"session_not_active".equals(error.getCode())) {
                throw error;
            }
            session = null;
        }
        boolean claimed = ledger.claimCommand(row.sessionId(), new CommandRow(tenantId,
                idempotencyKey, actorId, requestDigest, automationId, ""),
                clock.get());
        if (!claimed) {
            Optional<Result<PublicAutomation>> concurrent = replay(tenantId,
                    actorId, idempotencyKey, requestDigest,
                    PublicAutomation.class);
            if (concurrent.isPresent()) {
                return concurrent.get();
            }
        }
        if (!AutomationLedgerStore.STATE_LIVE.equals(row.state())) {
            PublicAutomation already = publicAutomation(row);
            remember(tenantId, actorId, idempotencyKey, requestDigest,
                    automationId, already);
            return new Result<>(already, true);
        }
        if (session == null) {
            ledger.retire(tenantId, automationId, clock.get());
            PublicAutomation retired = publicAutomation(ledger
                    .findSchedule(tenantId, automationId).orElseThrow());
            remember(tenantId, actorId, idempotencyKey, requestDigest,
                    automationId, retired);
            return new Result<>(retired, false);
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("operationId", operationIdFor(tenantId, idempotencyKey));
        body.put("kind", "retire_schedule");
        body.put("scheduleId", automationId);
        Map<String, Object> answer = relayClaimed(tenantId, idempotencyKey,
                requestDigest, actorId, session, body);
        PublicAutomation retired = committedDefinition(session, answer);
        ledger.retire(tenantId, automationId, clock.get());
        remember(tenantId, actorId, idempotencyKey, requestDigest,
                automationId, retired);
        return new Result<>(retired, replayed(answer));
    }

    /**
     * A manual run: the Idempotency-Key is the occurrence, so a retry meets
     * the same run; the overlap policy applies as it does to a scheduled
     * occurrence, and the ledger row is durable before the Harness fires.
     *
     * 手動実行のオカレンスは Idempotency-Key で識別するので、再試行でも同じ実行を参照する。
     * 定期実行と同じ重複ポリシーを適用し、Harness が起動する前に台帳の行を永続化する。
     */
    public Result<PublicAutomationRun> run(String tenantId, String actorId,
            String automationId, String idempotencyKey) {
        requireActor(actorId);
        ManagedAgentService.validateIdempotencyKey(idempotencyKey);
        requireScheduleId(automationId);
        ScheduleRow row = requireReadable(tenantId, actorId, automationId);
        requireCreatorSession(tenantId, actorId, row.sessionId());
        requireEnabled();
        requireLive(row);
        String occurrenceKey = "manual:" + idempotencyKey;
        // The decision and the fire run under the definition's lease, as
        // the scanner's do: the overlap count and the occurrence row are
        // taken by one holder at a time.
        // スキャナーと同じく、定義のリースを保持して判定と起動を行う。重複実行の集計とオカレンス行を
        // 一度に扱える所有者は1つだけである。
        long fence = claimForManualRun(tenantId, automationId);
        boolean replayed;
        try {
            long now = clock.get();
            ScheduleRow held = ledger.findSchedule(tenantId, automationId)
                    .orElse(row);
            Optional<OccurrenceRow> existing = ledger.findOccurrence(tenantId,
                    automationId, occurrenceKey);
            replayed = existing.isPresent();
            if (existing.isEmpty()) {
                String refusal = scanner.admissionRefusal(held);
                if (refusal != null) {
                    ledger.recordOccurrence(OccurrenceRow.decision(held,
                            occurrenceKey, null, AutomationScanner.TRIGGER_MANUAL,
                            AutomationLedgerStore.OUTCOME_SKIPPED, refusal,
                            fence, now), owner);
                    throw new ManagedAgentException(409,
                            "automation_run_skipped",
                            "The manual run was skipped: " + refusal + ".");
                }
            }
            OccurrenceRow occurrence = existing.or(() -> ledger
                    .recordOccurrence(OccurrenceRow.decision(held,
                            occurrenceKey, null, AutomationScanner.TRIGGER_MANUAL,
                            AutomationLedgerStore.OUTCOME_FIRING, null, fence,
                            now), owner))
                    .orElseThrow(() -> new ManagedAgentException(409,
                            "automation_busy",
                            "The automation is being scanned; retry."));
            if (AutomationLedgerStore.OUTCOME_FIRING.equals(
                    occurrence.outcome())) {
                if (occurrence.nextRetryAt() > now
                        && occurrence.attempts() > 1) {
                    // The first same-key retry after a failure re-drives,
                    // so a lost answer still recovers. Once that attempt
                    // is spent, a retry inside the window must not spend
                    // another one or move the scanner's schedule; the
                    // scanner owns the next fire when the delay lapses.
                    // 失敗後に同じキーで初めて再試行するときは処理を再実行し、応答消失から復旧できるように
                    // する。その試行を使い切った後は、待機期間内に再要求されてもさらに試行を消費したり
                    // スキャナーの実行予定をずらしたりしない。待機期間後の次の起動はスキャナーが担う。
                    throw deferred(occurrence);
                }
                try {
                    scanner.fire(held, occurrence, owner, fence, now);
                } catch (RuntimeException error) {
                    // The claim is durable and re-driven by the scanner
                    // with backoff; the same key answers it once known.
                    // 処理権は永続化され、スキャナーがバックオフして再試行する。結果が確定すれば同じキーで取得
                    // できる。
                    scanner.defer(held, occurrence, owner, fence, error,
                            clock.get());
                    throw unobtained(error);
                }
                // A definitive route refusal settles the decision as
                // skipped under the claim: the first attempt is told so.
                // 経路から確定的な拒否が返ったら、処理権の下でスキップと確定し、初回の呼び出しにもその結果を
                // 伝える。
                var settled = ledger.findOccurrence(tenantId, automationId,
                        occurrenceKey).orElse(occurrence);
                if (AutomationLedgerStore.OUTCOME_SKIPPED.equals(settled.outcome())) {
                    throw new ManagedAgentException(409,
                            "automation_run_skipped",
                            "The manual run was skipped: " + settled.reason() + ".");
                }
            }
        } finally {
            ledger.release(tenantId, automationId, owner, fence, clock.get());
        }
        OccurrenceView view = ledger.findOccurrenceView(tenantId, automationId,
                occurrenceKey).orElseThrow();
        return new Result<>(publicRun(view), replayed);
    }

    // --- reads ---
    // 読み取り

    public PublicAutomation get(String tenantId, String actorId,
            String automationId) {
        requireScheduleId(automationId);
        return publicAutomation(requireReadable(tenantId, actorId,
                automationId));
    }

    public PublicList<PublicAutomation> list(String tenantId, String actorId,
            String cursor, int limit) {
        requireLimit(limit);
        ScheduleCursor decoded = null;
        if (cursor != null && !cursor.isEmpty()) {
            String[] parts = decodeCursor(cursor,
                    "Automation cursor is invalid.");
            decoded = new ScheduleCursor(Long.parseLong(parts[0]), parts[1]);
        }
        SchedulePage page = ledger.listReadableSchedules(tenantId, actorId,
                decoded, limit);
        List<PublicAutomation> data = new ArrayList<>();
        for (ScheduleRow row : page.rows()) {
            data.add(publicAutomation(row));
        }
        String next = null;
        if (page.hasMore() && !page.rows().isEmpty()) {
            ScheduleRow last = page.rows().getLast();
            next = encodeCursor(last.createdAt(), last.scheduleId());
        }
        return new PublicList<>("list", data, page.hasMore(), next);
    }

    /**
     * Session-scoped list for the internal writer-binding routes: the binding
     * authorized this exact Session, so the page is the Session's own
     * definitions (filtered before the page limit), not the creator's
     * Workspace-wide reach. Ungated, like the public list. The page size is
     * chosen by the caller to cover the per-Session capacity in one page.
     *
     * 内部の書き込み主体のバインディング用に Session 単位で一覧を返す。許可対象はこの Session
     * のため、作成者がアクセスできる Workspace 全体ではなく、この Session の定義に絞ってからページ
     * 件数を適用する。公開一覧と同じくゲートは適用しない。呼び出し元は Session あたりの上限を1ページ
     * で収められる件数を選ぶ。
     */
    public PublicList<PublicAutomation> listSession(String tenantId,
            String sessionId, String cursor, int limit) {
        requireLimit(limit);
        ScheduleCursor decoded = null;
        if (cursor != null && !cursor.isEmpty()) {
            String[] parts = decodeCursor(cursor,
                    "Automation cursor is invalid.");
            decoded = new ScheduleCursor(Long.parseLong(parts[0]), parts[1]);
        }
        SchedulePage page = ledger.listSessionSchedules(tenantId, sessionId,
                decoded, limit);
        List<PublicAutomation> data = new ArrayList<>();
        for (ScheduleRow row : page.rows()) {
            data.add(publicAutomation(row));
        }
        String next = null;
        if (page.hasMore() && !page.rows().isEmpty()) {
            ScheduleRow last = page.rows().getLast();
            next = encodeCursor(last.createdAt(), last.scheduleId());
        }
        return new PublicList<>("list", data, page.hasMore(), next);
    }

    public PublicList<PublicAutomationRun> listRuns(String tenantId,
            String actorId, String automationId, String cursor, int limit) {
        requireLimit(limit);
        requireScheduleId(automationId);
        requireReadable(tenantId, actorId, automationId);
        OccurrenceCursor decoded = null;
        if (cursor != null && !cursor.isEmpty()) {
            String[] parts = decodeCursor(cursor, "Run cursor is invalid.");
            decoded = new OccurrenceCursor(Long.parseLong(parts[0]), parts[1]);
        }
        OccurrencePage page = ledger.listOccurrences(tenantId, automationId,
                decoded, limit);
        List<PublicAutomationRun> data = page.rows().stream()
                .map(ManagedAutomationService::publicRun).toList();
        String next = null;
        if (page.hasMore() && !page.rows().isEmpty()) {
            OccurrenceRow last = page.rows().getLast().occurrence();
            next = encodeCursor(last.createdAt(), last.occurrenceKey());
        }
        return new PublicList<>("list", data, page.hasMore(), next);
    }

    // --- the Harness relay ---
    // Harness への中継

    private Map<String, Object> define(SessionRecord session, String actorId,
            String scheduleId, Map<String, Object> definition,
            String operationId, String idempotencyKey, String requestDigest) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("operationId", operationId);
        body.put("kind", "define_schedule");
        body.put("scheduleId", scheduleId);
        body.put("definition", definition);
        return relayClaimed(session.tenantId(), idempotencyKey, requestDigest,
                actorId, session, body);
    }

    /**
     * Refusals that are functions of the request alone — never of state
     * any other attempt under the same key could be moving. The mode
     * gate qualifies: the definition's sessionMode and the deployment's
     * admitted set decide it before anything else runs, identically on
     * every attempt. Capacity, existence, binding, revision and terminal
     * verdicts all evaluate mutable state shared across the key's
     * attempts, so a refused early attempt can never dissolve the
     * binding its successful sibling owns.
     *
     * 同じキーの別の試行で変化する状態に依存せず、要求だけで決まる拒否。モードのゲートは定義の
     * sessionMode とデプロイで許可されるモードから他の処理の前に決まり、毎回同じ結果になるので該当
     * する。容量、存在、バインディング、リビジョン、終端状態は各試行が共有する可変状態である。
     * 先行試行が拒否されても、同じキーで成功した別の試行が保持する結び付けを解除してはならない。
     */
    private static final Set<String> PRE_COMMIT_REFUSALS = Set.of(
            "automation_mode_disabled", "automation_gate_unsupported",
            "automation_gate_invalid");

    /**
     * The relay of a claimed mutation. Only a refusal in
     * {@link #PRE_COMMIT_REFUSALS} — the funnel's business answers that
     * validate before they could commit — lets the claim go back instead
     * of burning the key on the caller's request. Every other answer
     * keeps the binding: releasing on an unproven one would orphan
     * exactly the definition the claim protects.
     *
     * 処理権を確保した変更要求を中継する。PRE_COMMIT_REFUSALS は、コミットに至る前の業務検証で判定
     * できる拒否を集めたもの。この場合だけ処理権を返し、呼び出し元の要求にキーを使い切らない。
     * それ以外の応答では結び付けを維持する。結果を証明できないまま解除すると、まさにその処理権で保護
     * している定義が孤立する。
     */
    private Map<String, Object> relayClaimed(String tenantId,
            String idempotencyKey, String requestDigest, String actorId,
            SessionRecord session, Map<String, Object> body) {
        try {
            return relay(session.tenantId(), session.sessionId(), body);
        } catch (ManagedAgentException refusal) {
            if (PRE_COMMIT_REFUSALS.contains(refusal.getCode())) {
                ledger.releaseCommand(tenantId, idempotencyKey, requestDigest,
                        actorId);
            }
            throw refusal;
        }
    }

    /** The operation answer's replay mark, carried through to the caller. （操作の応答に付いた再生済みの印を、呼び出し元まで伝える。） */
    private static boolean replayed(Map<String, Object> answer) {
        return Boolean.TRUE.equals(answer.get("replayed"));
    }

    private Map<String, Object> relay(String tenantId, String sessionId,
            Map<String, Object> body) {
        try {
            return harness.runAutomationOperation(tenantId, sessionId, body);
        } catch (RuntimeException error) {
            throw unobtained(error);
        }
    }

    /** The answer to an operation whose outcome the Harness did not settle. （Harness が結果を確定しなかった操作に対する応答。） */
    private static RuntimeException unobtained(RuntimeException error) {
        if (error instanceof HarnessHttpFailure refusal) {
            return translate(refusal);
        }
        if (error instanceof UnsupportedOperationException) {
            return new ManagedAgentException(503,
                    "automation_unavailable",
                    "The Hosted Harness is not available.");
        }
        if (error instanceof HarnessFailure) {
            return new ManagedAgentException(503,
                    "automation_operation_unknown",
                    "The Hosted Harness answer was lost; retry the same key.");
        }
        return error;
    }

    /**
     * Takes the definition's lease for one manual run, waiting out a
     * scanner tick that holds it; a lease that stays held answers busy.
     *
     * 1回の手動実行のために定義のリースを取得する。スキャナーが保持していればその周期が終わるのを
     * 待ち、それでも取得できなければビジーと応答する。
     */
    private long claimForManualRun(String tenantId, String automationId) {
        for (int attempt = 0; attempt < 40; attempt++) {
            long now = clock.get();
            long fence = ledger.claim(tenantId, automationId, owner,
                    now + settings.getLease().toMillis(), now);
            if (fence >= 0) {
                return fence;
            }
            try {
                Thread.sleep(25);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                break;
            }
        }
        throw new ManagedAgentException(409, "automation_busy",
                "The automation is being scanned; retry.");
    }

    /** A Harness answer is visible only after its authoritative projection committed.
     * Harness の応答を公開するのは、正となる投影をコミットした後だけである。
     */
    private PublicAutomation committedDefinition(SessionRecord session,
            Map<String, Object> answer) {
        JsonNode schedule = mapper.valueToTree(answer.get("schedule"));
        if (schedule == null || !schedule.isObject()) {
            throw new ManagedAgentException(503,
                    "automation_operation_failed",
                    "The Hosted Harness answered without the definition.");
        }
        long recordRevision = schedule.required("revision").asLong();
        ScheduleRow row = ledger.findSchedule(session.tenantId(),
                schedule.required("scheduleId").asText()).filter(committed ->
                        committed.sessionId().equals(session.sessionId())
                                && committed.recordRevision() >= recordRevision)
                .orElseThrow(() -> new ManagedAgentException(503,
                        "automation_projection_unavailable",
                        "The committed automation definition is unavailable."));
        if (row.recordRevision() > recordRevision) {
            // The answer replays an operation committed before the
            // revision the mirror already tracks: the ledger row kept the
            // newer truth, but the remembered result is the operation's
            // own committed one, or a later replay answers with another
            // request's revision.
            // ミラーがすでに追跡しているリビジョンより前にコミットされた操作の応答を再生する。
            // 台帳行は新しい状態を維持するが、保存する応答には操作自身のコミット結果を使う。
            // さもないと後の再生で別の要求のリビジョンを返してしまう。
            return new PublicAutomation(
                    schedule.required("scheduleId").asText(),
                    "agent.automation", session.sessionId(),
                    schedule.required("definitionRevision").asLong(),
                    schedule.required("definitionDigest").asText(),
                    schedule.required("goal").asText(),
                    schedule.required("cron").asText(),
                    schedule.required("timezone").asText(),
                    schedule.required("sessionMode").asText(),
                    schedule.required("overlap").asText(),
                    schedule.required("catchUp").asText(),
                    schedule.required("catchUpLimit").isNull() ? null
                            : schedule.required("catchUpLimit").asLong(),
                    schedule.required("enabled").asBoolean(), row.state(),
                    row.createdAt(), row.updatedAt(),
                    schedule.required("gate").isTextual()
                            ? schedule.required("gate").textValue() : null,
                    null);
        }
        return publicAutomation(row);
    }

    // --- helpers ---
    // 補助処理

    private Map<String, Object> definition(AutomationDefinitionRequest request,
            boolean create) {
        Map<String, Object> definition = new LinkedHashMap<>();
        put(definition, "goal", request.goal());
        put(definition, "cron", request.cron());
        put(definition, "timezone", request.timezone());
        put(definition, "prompt", request.prompt());
        put(definition, "sessionMode", request.sessionMode());
        put(definition, "overlap", request.overlap());
        put(definition, "catchUp", request.catchUp());
        if (request.catchUpLimit() != null) {
            definition.put("catchUpLimit", request.catchUpLimit());
        }
        if (request.enabled() != null) {
            definition.put("enabled", request.enabled());
        }
        // An explicit null clears a committed gate; a command is checked here
        // for the shape the mirror column and the record contract bound, and
        // by the Harness for the scheduled-task gate's rule on backgrounding.
        // 明示的な null はコミット済みゲートを解除する。コマンドはここでミラーの列と記録契約が定める形式
        // を検証し、スケジュールタスクのゲートが定めるバックグラウンド実行の規則は Harness が検証する。
        if (request.gate() != null) {
            if (request.gate().isNull()) {
                definition.put("gate", null);
            } else if (request.gate().isTextual()
                    && !request.gate().textValue().isBlank()) {
                String gate = request.gate().textValue();
                if (gate.getBytes(StandardCharsets.UTF_8).length
                        > ManagedExtensionRecords.SCHEDULE_GATE_MAX_BYTES) {
                    throw new ManagedAgentException(400,
                            "invalid_automation", "gate exceeds "
                            + ManagedExtensionRecords.SCHEDULE_GATE_MAX_BYTES
                            + " bytes.");
                }
                if (gate.chars().anyMatch(character -> character <= 0x1f
                        || (character >= 0x7f && character <= 0x9f))) {
                    throw new ManagedAgentException(400,
                            "invalid_automation",
                            "gate must not contain control characters.");
                }
                definition.put("gate", gate);
            } else {
                throw new ManagedAgentException(400,
                        "invalid_automation",
                        "gate must be a non-empty shell command or null.");
            }
        }
        if (create) {
            for (String field : List.of("goal", "cron", "timezone", "prompt")) {
                if (!definition.containsKey(field)) {
                    throw new ManagedAgentException(400,
                            "invalid_automation", field + " is required.");
                }
            }
        }
        if (request.prompt() != null && request.prompt()
                .getBytes(StandardCharsets.UTF_8).length > 64 * 1024) {
            throw new ManagedAgentException(400,
                    "invalid_automation", "prompt exceeds 64 KiB.");
        }
        if (request.timezone() != null
                && CronSlots.resolve(request.timezone()).isEmpty()) {
            throw new ManagedAgentException(400,
                    "automation_timezone_unknown",
                    "The timezone does not resolve on this deployment.");
        }
        if (request.cron() != null) {
            // The declared bound the mirror column and the public
            // contract share (cron VARCHAR(400), OpenAPI maxLength 400):
            // a valid-but-longer cron would commit a definition this
            // control plane can never mirror, list, fire or retire.
            // ミラーの列と公開契約で同じ上限を定める（cron は VARCHAR(400)、OpenAPI の maxLength は
            // 400）。文法上有効でもそれを超える cron を許せば、制御プレーンがミラーに反映できず、
            // 列挙・起動・廃止もできない定義をコミットしてしまう。
            if (request.cron().getBytes(StandardCharsets.UTF_8).length
                    > 400) {
                throw new ManagedAgentException(400,
                        "invalid_automation", "cron exceeds 400 bytes.");
            }
            try {
                CronSlots.compile(request.cron());
            } catch (IllegalArgumentException error) {
                throw new ManagedAgentException(400,
                        "invalid_automation", "The cron is invalid.");
            }
        }
        if (request.sessionMode() != null
                && !"persistent".equals(request.sessionMode())) {
            throw new ManagedAgentException(409,
                    "automation_mode_disabled",
                    "Only the persistent target mode is enabled.");
        }
        return definition;
    }

    private static void put(Map<String, Object> definition, String key,
            String value) {
        if (value != null) {
            definition.put(key, value);
        }
    }

    private static void requireLive(ScheduleRow row) {
        if (!AutomationLedgerStore.STATE_LIVE.equals(row.state())) {
            throw new ManagedAgentException(409, "automation_retired",
                    "The automation is retired.");
        }
    }

    private void requireEnabled() {
        // The hosted Session store is where the committed records the
        // scanner reads and the overlap count joins on live; without it a
        // fired run would never be seen to end.
        // スキャナーが読み、重複件数の集計で結合するコミット済みの記録は、ホストされた Session
        // ストアにある。これがなければ起動した実行の終了を観測できない。
        if (!settings.isEnabled() || !sessionStoreEnabled) {
            throw new ManagedAgentException(409,
                    "automation_unavailable",
                    "Automation is not enabled on this deployment.");
        }
    }

    private static void requireActor(String actorId) {
        if (actorId == null || actorId.isEmpty()) {
            throw new ManagedAgentException(401, "actor_required",
                    "A trusted actor is required.");
        }
    }

    private static void requireScheduleId(String automationId) {
        if (automationId == null || !SCHEDULE_ID.matcher(automationId)
                .matches()) {
            throw new ManagedAgentException(404,
                    "automation_not_found", "The automation was not found.");
        }
    }

    private static void requireLimit(int limit) {
        if (limit < 1 || limit > 100) {
            throw new ManagedAgentException(400, "invalid_limit",
                    "Limit must be between 1 and 100.");
        }
    }

    /**
     * The target Session must be a Workspace-bound Session the caller
     * created, active, and in a Workspace the caller may create in — the
     * rule later Turns and cwd changes apply. Invisibility first: a caller
     * without read access learns only 404.
     *
     * 対象は Workspace に結び付いた、呼び出し元が作成したアクティブな Session で、その呼び出し元が
     * 対象 Workspace で作成権限を持つ必要がある。後続の Turn や cwd の変更と同じ規則である。
     * 最初に可視性を確認し、読み取り権限がなければ 404 だけを返す。
     */
    private SessionRecord requireCreatorSession(String tenantId,
            String actorId, String sessionId) {
        Optional<SessionRecord> found = sessions.findSession(tenantId,
                sessionId);
        ManagedAgentException notFound = new ManagedAgentException(404,
                "session_not_found", "The Session was not found.");
        if (found.isEmpty() || "DELETED".equals(found.get().status())
                || found.get().workspace() == null
                || !workspaces.canRead(tenantId, actorId,
                        found.get().workspace().getWorkspaceId())) {
            throw notFound;
        }
        SessionRecord session = found.get();
        ManagedWorkspaceRegistry.requireSessionVisibility(session, actorId, workspaces);
        // The owner family's refusal, as lifecycle and cwd answer a
        // non-creator (SurfaceRegistry rule class OWNER).
        // 作成者以外の呼び出し元には、ライフサイクル操作や cwd と同じ所有者用の拒否を返す
        // （SurfaceRegistry の規則区分 OWNER）。
        if (!workspaces.createdSession(tenantId, actorId, sessionId)) {
            throw new ManagedAgentException(403,
                    "session_operation_forbidden",
                    "Only the Session's creator manages its automations.");
        }
        ManagedWorkspaceRegistry.WorkspaceSummary summary = workspaces
                .findReadable(tenantId, actorId,
                        session.workspace().getWorkspaceId());
        if (summary == null || !summary.canCreateSession()) {
            throw new ManagedAgentException(403,
                    "session_operation_forbidden",
                    "The caller may not create in the Session's Workspace.");
        }
        if (!"ACTIVE".equals(session.status())) {
            throw new ManagedAgentException(409,
                    "session_not_active", "The Session is not active.");
        }
        return session;
    }

    private ScheduleRow requireReadable(String tenantId, String actorId,
            String automationId) {
        ScheduleRow row = ledger.findSchedule(tenantId, automationId)
                .orElseThrow(() -> new ManagedAgentException(404,
                        "automation_not_found",
                        "The automation was not found."));
        SessionRecord session = sessions.findSession(tenantId, row.sessionId()).orElse(null);
        if (!workspaces.canRead(tenantId, actorId, row.workspaceId()) || session == null
                || session.ownerOnly() && !workspaces.isSessionOwner(tenantId, actorId, row.sessionId())) {
            throw new ManagedAgentException(404,
                    "automation_not_found", "The automation was not found.");
        }
        return row;
    }

    private <T> Optional<Result<T>> replay(String tenantId, String actorId,
            String idempotencyKey, String requestDigest, Class<T> type) {
        Optional<CommandRow> command = ledger.findCommand(tenantId,
                idempotencyKey);
        if (command.isEmpty()) {
            return Optional.empty();
        }
        if (!command.get().requestDigest().equals(requestDigest)
                || !command.get().actorId().equals(actorId)) {
            throw new ManagedAgentException(409, "idempotency_conflict",
                    "The idempotency key was reused with different content.");
        }
        if (command.get().resultJson().isEmpty()) {
            // Claimed before any side effect but not yet answered: the
            // same request lets its operation re-drive instead.
            // 副作用の前に処理権を確保したが、応答はまだない。同一の要求なら元の操作を再試行する。
            return Optional.empty();
        }
        try {
            return Optional.of(new Result<>(mapper.readValue(
                    command.get().resultJson(), type), true));
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("automation command is unreadable",
                    error);
        }
    }

    private void remember(String tenantId, String actorId,
            String idempotencyKey, String requestDigest, String scheduleId,
            Object result) {
        try {
            String json = mapper.writeValueAsString(result);
            if (!ledger.settleCommand(tenantId, idempotencyKey, requestDigest,
                    actorId, json)) {
                ledger.recordCommand(new CommandRow(tenantId, idempotencyKey,
                        actorId, requestDigest, scheduleId, json),
                        clock.get());
            }
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("automation result is unwritable",
                    error);
        }
    }

    /**
     * The id a create mints: a derivation of the tenant and the
     * Idempotency-Key, so a retry after a crash between the Harness answer
     * and the command row meets the definition it already created.
     *
     * 作成時に発行する ID はテナントと Idempotency-Key から導出する。Harness の応答後、コマンド行の
     * 記録前に異常終了しても、再試行時には作成済みの定義を参照できる。
     */
    public static String scheduleIdFor(String tenantId, String idempotencyKey) {
        return "asch_" + AutomationLedgerStore.sha256(tenantId + '\0'
                + idempotencyKey).substring(0, 32);
    }

    /**
     * The relayed operation's identity: derived from the same identity as
     * the definition id, so the same request re-sends it across a lost
     * answer and the Harness answers the original committed revision
     * instead of committing the content again over a newer one.
     *
     * 中継する操作の ID も定義 ID と同じ識別情報から導出する。応答消失後も同じ要求は同じ操作を再送
     * し、Harness は新しいリビジョンを上書きする再コミットをせず、元のコミット済みリビジョンを返す。
     */
    public static String operationIdFor(String tenantId,
            String idempotencyKey) {
        return UUID.nameUUIDFromBytes(("qwen-automation:\0" + tenantId + '\0'
                + idempotencyKey).getBytes(StandardCharsets.UTF_8))
                .toString();
    }

    private static String deferredCode(OccurrenceRow occurrence) {
        String code = HarnessConflictCodes.bodyCode(occurrence.lastError());
        return code != null ? code : "automation_operation_unknown";
    }

    private static ManagedAgentException deferred(OccurrenceRow occurrence) {
        String code = deferredCode(occurrence);
        boolean retryable = "automation_operation_unknown".equals(code)
                || HarnessConflictCodes.isTransient(code);
        return new ManagedAgentException(
                retryable ? 503 : 409,
                code,
                retryable
                        ? "The Hosted Harness answer is pending; retry"
                                + " the same key."
                        : "The Hosted Harness refused the automation operation.");
    }

    static ManagedAgentException translate(HarnessHttpFailure error) {
        String code = AutomationScanner.errorCode(error);
        // A self-healing Harness conflict (a dead predecessor's writer
        // lease, a busy or briefly unavailable Workspace, a closing
        // Session) answers the retryable 503 every other unobtained
        // outcome takes: the same request under the same key succeeds
        // once it lapses, so a 409 would tell the caller to stop.
        // 前任者の停止で残った書き込みリース、一時的に使用中または利用不能の Workspace、終了処理中の
        // Session など、時間とともに解消する Harness の競合は、結果を取得できなかった他の場合と同じ再
        // 試行可能な 503 にする。解消すれば同じ要求・同じキーで成功するので、409 を返すと呼び出し元に
        // 中止を促してしまう。
        int status = switch (error.getStatusCode()) {
            case 404 -> 404;
            case 409 -> HarnessConflictCodes.isTransient(code)
                    ? 503 : 409;
            case 400 -> 400;
            default -> 503;
        };
        return new ManagedAgentException(status,
                code == null ? "automation_operation_failed" : code,
                "The Hosted Harness refused the automation operation.");
    }

    static PublicAutomation publicAutomation(ScheduleRow row) {
        return new PublicAutomation(row.scheduleId(), "agent.automation",
                row.sessionId(), row.definitionRevision(),
                row.definitionDigest(), row.goal(), row.cron(), row.timezone(),
                row.sessionMode(), row.overlap(), row.catchUp(),
                row.catchUpLimit(), row.enabled() && AutomationLedgerStore.STATE_LIVE.equals(row.state()), row.state(),
                row.createdAt(), row.updatedAt(), row.gate(),
                row.gateLastOutcome() == null || row.gateLastAt() == null ? null
                        : new PublicAutomationGateStatus(row.gateLastOutcome(),
                                row.gateLastAt(), row.gateQuietSinceDelivery(),
                                row.gateFailures(), row.gateLastError()));
    }

    static PublicAutomationRun publicRun(OccurrenceView view) {
        OccurrenceRow row = view.occurrence();
        return new PublicAutomationRun(row.runId(), "agent.automation.run",
                row.scheduleId(), row.sessionId(), row.occurrenceKey(),
                row.slot() == null ? null
                        : SLOT.format(Instant.ofEpochMilli(row.slot())),
                row.trigger(), row.outcome(), row.reason(),
                row.definitionRevision(), view.taskState(), row.createdAt(),
                row.updatedAt());
    }

    private static String encodeCursor(long createdAt, String id) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(
                (createdAt + "|" + id).getBytes(StandardCharsets.UTF_8));
    }

    private static String[] decodeCursor(String cursor, String message) {
        try {
            String decoded = new String(Base64.getUrlDecoder().decode(cursor),
                    StandardCharsets.UTF_8);
            int separator = decoded.indexOf('|');
            if (separator <= 0 || separator == decoded.length() - 1) {
                throw new IllegalArgumentException(message);
            }
            String[] parts = {decoded.substring(0, separator),
                decoded.substring(separator + 1)};
            Long.parseLong(parts[0]);
            return parts;
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(400, "invalid_cursor",
                    message);
        }
    }
}
