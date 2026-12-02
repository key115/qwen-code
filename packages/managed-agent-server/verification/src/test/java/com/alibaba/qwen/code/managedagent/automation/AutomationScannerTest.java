package com.alibaba.qwen.code.managedagent.automation;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.alibaba.qwen.code.managedagent.AutomationHarnessFake;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.automation.AutomationSessionModels;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure;
import com.alibaba.qwen.code.managedagent.model.ApiModels.AutomationDefinitionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicAutomation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicAutomationRun;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcAutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.OccurrenceView;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.ScheduleRow;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.NullNode;
import com.fasterxml.jackson.databind.node.TextNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.ApplicationContext;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import java.util.stream.Collectors;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * H6b: the scanner and the service against the real ledger on H2 and the
 * in-memory automation funnel. Time is a controlled clock, so every slot
 * window, late tolerance and lease is exact.
 *
 * H6b。H2 上の実台帳とインメモリの自動化処理経路に対してスキャナーとサービスを検証する。
 * 制御可能な時計を使うので、各スロットの時間枠、許容遅延、リースの時刻が正確に決まる。
 */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-automation-scanner;"
                + "MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.automation.enabled=false",
        "qwen.managed-agent.harness.enabled=false"
})
class AutomationScannerTest {
    private static final String WORKSPACE = "ws-automation";
    private static final String ACTOR = "automation-owner";
    private static final String READER = "automation-reader";
    private static final long T0 = Instant.parse("2026-06-01T10:00:00Z")
            .toEpochMilli();
    private static final long MINUTE = 60_000L;

    @Autowired
    private JdbcAutomationLedgerStore ledger;

    @Autowired
    private JdbcManagedSessionStore sessionStore;

    @Autowired
    private ManagedAgentStore agentStore;

    @Autowired
    private ManagedAgentService sessions;

    @Autowired
    private JdbcManagedWorkspaceRegistry workspaces;

    @Autowired
    private RequestDigests digests;

    @Autowired
    private ObjectMapper mapper;

    @Autowired
    private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;

    @Autowired
    private ApplicationContext applicationContext;

    private String tenant;
    private String sessionId;
    private AutomationHarnessFake fake;
    private FakeConnector connector;
    private AtomicLong clock;
    private ManagedAgentProperties.Automation settings;
    private AutomationScanner scanner;
    private ManagedAutomationService service;

    @BeforeEach
    void setUp() {
        // The scanner's work queries span every tenant by design, and this
        // class shares one H2: earlier methods' armed rows must never be
        // the current method's fake's fires.
        // スキャナーの作業対象クエリは設計上すべてのテナントを対象にし、このクラスは 1 つの H2
        // を共有する。以前のメソッドで有効にした行を現在のメソッドのテスト用実装が起動してはならない。
        for (String previousTenant : jdbc.queryForList("SELECT DISTINCT tenant_id FROM ma_session", String.class)) {
            if (previousTenant.startsWith("automation-")) {
                jdbc.update("DELETE FROM ma_schedule_occurrence WHERE tenant_id=?", previousTenant);
                jdbc.update("DELETE FROM ma_schedule WHERE tenant_id=?", previousTenant);
                jdbc.update("DELETE FROM ma_resource_ref WHERE owner_kind='SESSION_RECORD' AND tenant_id=?", previousTenant);
                jdbc.update("DELETE FROM ma_session_record WHERE record_kind='DOMAIN' AND tenant_id=?", previousTenant);
                jdbc.update("DELETE FROM ma_request_receipt WHERE namespace='AUTOMATION' AND tenant_id=?", previousTenant);
            }
        }
        tenant = "automation-" + UUID.randomUUID().toString().substring(0, 25);
        jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                        + " workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, ?, 1, 'storage', 'Workspace', ?, ?,"
                        + " 'ACTIVE')",
                tenant, WORKSPACE,
                com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile.CONFIG_REF,
                com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OPERATOR')",
                tenant, WORKSPACE, ACTOR.getBytes(StandardCharsets.UTF_8));
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'READER')",
                tenant, WORKSPACE, READER.getBytes(StandardCharsets.UTF_8));
        sessionId = sessions.createWorkspaceSession(tenant, ACTOR,
                "create-" + UUID.randomUUID(), "qwen-code", null, "Automation",
                Map.of(), List.of(), new WorkspaceSelection(WORKSPACE, "."))
                .sessionId();
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, sessionId);
        clock = new AtomicLong(T0);
        fake = new AutomationHarnessFake((session, schedule) ->
                AutomationHarnessFake.projectSchedule(jdbc, tenant, session, schedule, clock.get()));
        connector = new FakeConnector(fake);
        settings = new ManagedAgentProperties.Automation();
        settings.setLateTolerance(Duration.ofMinutes(5));
        settings.setLookback(Duration.ofHours(24));
        settings.setLease(Duration.ofSeconds(60));
        settings.setConcurrency(4);
        scanner = scanner("scanner-a");
        service = new ManagedAutomationService(ledger, agentStore, workspaces,
                connector, scanner, digests, mapper, settings, true,
                clock::get);
    }

    private String activeOtherSession() {
        String other = sessions.createWorkspaceSession(tenant, ACTOR,
                "create-" + UUID.randomUUID(), "qwen-code", null, "Other",
                Map.of(), List.of(), new WorkspaceSelection(WORKSPACE, "."))
                .sessionId();
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, other);
        return other;
    }

    @Test
    void listSessionReturnsOnlyTheBoundSessionsDefinitions() {
        PublicAutomation mine = service.create(tenant, ACTOR,
                "iso-list-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(sessionId, "Goal", "* * * * *",
                        "UTC", "Run it.", null, "skip", "none", null, true))
                .body();
        String other = activeOtherSession();
        service.create(tenant, ACTOR, "iso-list-other-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(other, "Goal", "* * * * *",
                        "UTC", "Run it.", null, "skip", "none", null, true));
        PublicList<PublicAutomation> page = service.listSession(tenant,
                sessionId, null, 100);
        assertThat(page.data()).extracting(PublicAutomation::id)
                .containsExactly(mine.id());
    }

    @Test
    void listSessionOmitsRetiredDefinitionsSoThePageIsBoundedByLiveCapacity() {
        PublicAutomation live = service.create(tenant, ACTOR,
                "iso-live-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(sessionId, "Goal", "* * * * *",
                        "UTC", "Run it.", null, "skip", "none", null, true))
                .body();
        PublicAutomation retired = service.create(tenant, ACTOR,
                "iso-retired-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(sessionId, "Goal", "* * * * *",
                        "UTC", "Run it.", null, "skip", "none", null, true))
                .body();
        service.retireSession(tenant, sessionId, ACTOR, retired.id(),
                "iso-retire-key-" + UUID.randomUUID());
        // Retire only flips state (there is no production DELETE): without the
        // live filter the Session's lifetime creations would accumulate in the
        // model's inline cron_list tool_result instead of its 32 live slots.
        // 退役は状態だけを切り替え、本番に DELETE はない。有効状態で絞り込まなければ、モデルのインライン
        // の cron_list の tool_result に、現在の 32 枠だけでなくセッションの存続中に作成した全定義が蓄積
        // してしまう。
        assertThat(ledger.findSchedule(tenant, retired.id()).orElseThrow().state())
                .isEqualTo(AutomationLedgerStore.STATE_RETIRED);
        PublicList<PublicAutomation> page = service.listSession(tenant,
                sessionId, null, 100);
        assertThat(page.data()).extracting(PublicAutomation::id)
                .containsExactly(live.id());
    }

    @Test
    void listSessionPagesWithACursorUnderTheLiveStateFilter() {
        // A limit below the live capacity forces hasMore and a nextCursor, so
        // the cursor arm of the query (which carries the live-state bind in a
        // different positional order than the first-page arm) is exercised.
        // One definition is retired first: pages order by gmt_create DESC, so
        // the retired row sorts after the cursor and the cursor arm must
        // exclude it — dropping the filter from that arm leaks the retired
        // row into the second page and reddens the page-size assertion. A
        // shifted bind order surfaces as a type-conversion error; the bound
        // vs literal form of the filter is behaviour-neutral and not pinned.
        // 有効件数の上限より小さいページサイズを使って hasMore と nextCursor を発生させ、初回ページと
        // 有効状態のバインド位置が異なるカーソル用クエリを検証する。先に 1 定義を退役させる。ページは
        // gmt_create の降順なので、その行はカーソルより後ろとなり、カーソル用クエリでも除外する必要が
        // ある。この分岐からフィルターを外すと退役行が 2 ページ目に入り、件数の検査が失敗する。
        // バインド順序のずれは型変換エラーになる。フィルター値をバインドするかリテラルにするかは動作を変
        // えないため固定しない。
        String retired = service.create(tenant, ACTOR,
                "iso-page-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(sessionId, "Goal", "* * * * *",
                        "UTC", "Run it.", null, "skip", "none", null, true))
                .body().id();
        service.retireSession(tenant, sessionId, ACTOR, retired,
                "iso-page-retire-" + UUID.randomUUID());
        // gmt_create reads the controlled clock: advance it so the live
        // definitions are strictly newer and the retired row cannot tie-break
        // ahead of the cursor on the random schedule id.
        // gmt_create は制御可能な時計を読む。時計を進めて有効な定義を確実に新しくし、退役行がランダムな
        // スケジュール ID による同順位の並べ替えでカーソルより前にならないようにする。
        clock.addAndGet(2);
        List<String> created = new java.util.ArrayList<>();
        for (int i = 0; i < 3; i++) {
            created.add(service.create(tenant, ACTOR,
                    "iso-page-" + UUID.randomUUID(),
                    new AutomationDefinitionRequest(sessionId, "Goal", "* * * * *",
                            "UTC", "Run it.", null, "skip", "none", null, true))
                    .body().id());
        }
        PublicList<PublicAutomation> first = service.listSession(tenant,
                sessionId, null, 2);
        assertThat(first.data()).hasSize(2);
        assertThat(first.hasMore()).isTrue();
        assertThat(first.nextCursor()).isNotNull();
        PublicList<PublicAutomation> second = service.listSession(tenant,
                sessionId, first.nextCursor(), 2);
        assertThat(second.data()).hasSize(1);
        assertThat(second.hasMore()).isFalse();
        List<String> paged = new java.util.ArrayList<>();
        first.data().forEach(a -> paged.add(a.id()));
        second.data().forEach(a -> paged.add(a.id()));
        assertThat(paged).containsExactlyInAnyOrderElementsOf(created);
    }

    @Test
    void retireSessionRefusesAForeignDefinitionAndLeavesItLive() {
        PublicAutomation mine = service.create(tenant, ACTOR,
                "iso-retire-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(sessionId, "Goal", "* * * * *",
                        "UTC", "Run it.", null, "skip", "none", null, true))
                .body();
        String other = activeOtherSession();
        assertThatThrownBy(() -> service.retireSession(tenant, other, ACTOR,
                mine.id(), "iso-foreign-" + UUID.randomUUID()))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(404);
                    assertThat(error.getCode()).isEqualTo("automation_not_found");
                });
        assertThat(ledger.findSchedule(tenant, mine.id()).orElseThrow().state())
                .isEqualTo(AutomationLedgerStore.STATE_LIVE);
    }

    @Test
    void retireSessionVerifiesOwnershipBeforeAnsweringAReplay() {
        PublicAutomation mine = service.create(tenant, ACTOR,
                "iso-replay-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(sessionId, "Goal", "* * * * *",
                        "UTC", "Run it.", null, "skip", "none", null, true))
                .body();
        // Land a replay receipt under this key by retiring once as the owner.
        // 所有者として 1 回退役させ、このキーに再生用の受領記録を作成する。
        String key = "iso-replay-key-" + UUID.randomUUID();
        service.retireSession(tenant, sessionId, ACTOR, mine.id(), key);
        String other = activeOtherSession();
        // A foreign Session presenting the same key and automationId must be
        // refused, not handed the owner's replayed record.
        // 同じキーと automationId を提示しても別のセッションなら拒否し、所有者の記録済みの結果は返さ
        // ない。
        assertThatThrownBy(() -> service.retireSession(tenant, other, ACTOR,
                mine.id(), key))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(404);
                    assertThat(error.getCode()).isEqualTo("automation_not_found");
                });
    }

    @Test
    void createForcesTheBoundSessionEvenWhenTheBodyNamesAnother() {
        String other = activeOtherSession();
        ManagedSessionStore sessionStore = mock(ManagedSessionStore.class);
        when(sessionStore.creatorActor(tenant, sessionId)).thenReturn(ACTOR);
        ManagedAutomationSessionService sessionService =
                new ManagedAutomationSessionService(sessionStore, service);
        AutomationSessionModels.Create request = new AutomationSessionModels.Create(
                WORKSPACE, "writer", 1,
                new AutomationDefinitionRequest(other, "Goal", "* * * * *",
                        "UTC", "Run it.", null, "skip", "none", null, true));
        PublicAutomation created = sessionService.create(tenant, sessionId,
                "writer-token", "iso-create-" + UUID.randomUUID(), request)
                .body();
        assertThat(created.sessionId()).isEqualTo(sessionId);
        assertThat(ledger.findSchedule(tenant, created.id()).orElseThrow()
                .sessionId()).isEqualTo(sessionId);
    }

    @Test
    void creatorActorReadsTheSessionRowFromTheSchema() {
        // The internal routes' creator derivation against the real schema: the
        // actor id is decoded from ma_session.creator_actor_key, and a missing
        // Session yields empty rather than throwing. A wrong column or decoder
        // would silently 403 every create/retire, so pin the read itself.
        // 実スキーマで内部ルートの作成者の導出を確かめる。実行主体 ID は ma_session.creator_actor_key
        // からデコードし、セッションが見つからなければ例外ではなく空を返す。列やデコーダーを誤ると作成と
        // 退役のすべてが 403 になるため、読み取り自体を検証する。
        assertThat(sessionStore.creatorActor(tenant, sessionId)).isEqualTo(ACTOR);
        assertThat(sessionStore.creatorActor(tenant, "missing-session")).isEmpty();
        // The column is nullable: a Session row without a creator key decodes
        // to empty, not to a thrown NullPointerException or a leaked actor.
        // 列は null を許容する。作成者キーがないセッション行のデコード結果は空で、NullPointerException
        // も別の実行主体の露出も起こさない。
        String nullKeySession = activeOtherSession();
        jdbc.update("UPDATE ma_session SET creator_actor_key = NULL"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, nullKeySession);
        assertThat(sessionStore.creatorActor(tenant, nullKeySession)).isEmpty();
        // The tenant predicate is part of the identity: the same session id
        // under another tenant must not read this tenant's creator key.
        // テナント条件も識別の一部である。セッション ID が同じでも別テナントからこのテナントの作成者キー
        // を読み取れてはならない。
        String otherTenant = UUID.randomUUID().toString();
        assertThat(sessionStore.creatorActor(otherTenant, sessionId)).isEmpty();
    }

    @Test
    void anEmptyCreatorActorRefusesTheInternalMutation() {
        ManagedSessionStore emptyCreatorStore = mock(ManagedSessionStore.class);
        when(emptyCreatorStore.creatorActor(tenant, sessionId)).thenReturn("");
        ManagedAutomationSessionService sessionService =
                new ManagedAutomationSessionService(emptyCreatorStore, service);
        AutomationSessionModels.Create request = new AutomationSessionModels.Create(
                WORKSPACE, "writer", 1,
                new AutomationDefinitionRequest(sessionId, "Goal", "* * * * *",
                        "UTC", "Run it.", null, "skip", "none", null, true));
        assertThatThrownBy(() -> sessionService.create(tenant, sessionId,
                "writer-token", "iso-empty-creator-" + UUID.randomUUID(), request))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(403);
                    assertThat(error.getCode()).isEqualTo("session_operation_forbidden");
                });
    }

    private PublicAutomation defineGated(String gate) {
        return service.create(tenant, ACTOR, "key-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(sessionId, "Goal", "* * * * *",
                        "UTC", "Run it.", null, "skip", "none", null, true,
                        TextNode.valueOf(gate))).body();
    }

    private JdbcAutomationLedgerStore.OccurrenceRow occurrence(String automationId,
            String key) {
        return ledger.findOccurrence(tenant, automationId, key).orElseThrow();
    }

    // The fixed-interval /loop entry path: the internal automations:create
    // route delegates to this create, which mirrors the definition into the
    // scanner's index. The witness is that a tool-created definition fires at
    // its next due slot, and that the mirror — not the journal — is what the
    // scanner discovers: a definition with no mirror row never fires.
    // 固定間隔の /loop の入口。内部の automations:create ルートからこの作成処理に委譲し、
    // 定義をスキャナーのインデックスに反映する。ツールから作成した定義が次の予定スロットに実行される
    // ことと、スキャナーの発見元はジャーナルではなく反映行で、反映行がない定義は実行されないことを確認
    // する。
    @Test
    void aToolCreatedDefinitionIsMirroredAndFiresAtItsNextDueSlot() {
        PublicAutomation automation = service.create(tenant, ACTOR,
                "key-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(sessionId, "Goal", "* * * * *",
                        "UTC", "Run it.", null, "skip", "none", null, true,
                        null)).body();
        assertThat(ledger.findSchedule(tenant, automation.id())).isPresent();
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(occurrence(automation.id(), "schedule:2026-06-01T10:01:00Z")
                .outcome()).isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(fake.fires()).isEqualTo(1);

        // Removing the mirror row (a journal-only definition) makes the
        // definition undiscoverable: the next due slot fires nothing.
        // 反映行を取り除き、定義がジャーナルだけに存在する状態にすると発見できなくなり、次の予定スロット
        // には何も実行されない。
        jdbc.update("DELETE FROM ma_schedule WHERE tenant_id=? AND schedule_id=?",
                tenant, automation.id());
        clock.set(T0 + 2 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(fake.fires()).isEqualTo(1);
    }

    @Test
    void aGatedDefinitionFiresOnlyWhenItsProbePrints() {
        PublicAutomation automation = defineGated("./probe.sh --gate");
        assertThat(automation.gate()).isEqualTo("./probe.sh --gate");
        assertThat(automation.gateStatus()).isNull();
        assertThat(ledger.findSchedule(tenant, automation.id()).orElseThrow()
                .gate()).isEqualTo("./probe.sh --gate");

        // Quiet: the probe ran, nothing was claimed, the slot is skipped
        // under its own reason and the status counts it.
        // quiet の場合、プローブは実行されるが処理権は取得されない。固有の理由でスロットをスキップし、
        // その回数が状態に反映される。
        fake.gateAnswers.add("quiet");
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        String first = "schedule:2026-06-01T10:01:00Z";
        assertThat(fake.probes).containsExactly(automation.id() + "|" + first);
        assertThat(occurrence(automation.id(), first).outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_SKIPPED);
        assertThat(occurrence(automation.id(), first).reason())
                .isEqualTo(AutomationScanner.REASON_GATE_QUIET);
        PublicAutomation quiet = service.get(tenant, ACTOR, automation.id());
        assertThat(quiet.gateStatus().lastOutcome()).isEqualTo("quiet");
        assertThat(quiet.gateStatus().lastAt()).isEqualTo(clock.get());
        assertThat(quiet.gateStatus().quietSinceDelivery()).isEqualTo(1);
        assertThat(quiet.gateStatus().consecutiveFailures()).isEqualTo(0);
        assertThat(quiet.gateStatus().lastError()).isNull();

        // Failed, unknown and blocked grow one streak and keep the detail.
        // failed、unknown、blocked は 1 つの連続回数に積み上げ、詳細も維持する。
        fake.gateAnswers.add("failed:exited with code 1");
        clock.set(T0 + 2 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        String second = "schedule:2026-06-01T10:02:00Z";
        assertThat(occurrence(automation.id(), second).reason())
                .isEqualTo(AutomationScanner.REASON_GATE_FAILED);
        assertThat(occurrence(automation.id(), second).lastError())
                .isEqualTo("exited with code 1");
        fake.gateAnswers.add("unknown:the Runtime did not settle");
        clock.set(T0 + 3 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(occurrence(automation.id(), "schedule:2026-06-01T10:03:00Z")
                .reason()).isEqualTo(AutomationScanner.REASON_GATE_UNKNOWN);
        fake.gateAnswers.add("blocked:the Session's tool profile declares no Shell");
        clock.set(T0 + 4 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(occurrence(automation.id(), "schedule:2026-06-01T10:04:00Z")
                .reason()).isEqualTo(AutomationScanner.REASON_GATE_BLOCKED);
        PublicAutomation failing = service.get(tenant, ACTOR, automation.id());
        assertThat(failing.gateStatus().lastOutcome()).isEqualTo("blocked");
        assertThat(failing.gateStatus().consecutiveFailures()).isEqualTo(3);
        assertThat(failing.gateStatus().quietSinceDelivery()).isEqualTo(1);
        assertThat(failing.gateStatus().lastError())
                .isEqualTo("the Session's tool profile declares no Shell");

        // Delivered: the one fire, and the status starts over.
        // delivered では 1 件を実行し、状態の連続回数を初めから数え直す。
        clock.set(T0 + 5 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(outcomes(automation.id()).get(JdbcAutomationLedgerStore
                .OUTCOME_FIRED)).containsExactly("schedule:2026-06-01T10:05:00Z");
        assertThat(outcomes(automation.id()).get(JdbcAutomationLedgerStore
                .OUTCOME_SKIPPED)).hasSize(4);
        PublicAutomation delivered = service.get(tenant, ACTOR, automation.id());
        assertThat(delivered.gateStatus().lastOutcome()).isEqualTo("delivered");
        assertThat(delivered.gateStatus().quietSinceDelivery()).isEqualTo(0);
        assertThat(delivered.gateStatus().consecutiveFailures()).isEqualTo(0);
        assertThat(delivered.gateStatus().lastError()).isNull();
        // Every slot asked the Harness once; only the delivery got a run.
        // すべてのスロットが Harness に 1 回ずつ問い合わせる。実行が作成されるのは配送できたものだけで
        // ある。
        assertThat(fake.probes).hasSize(5);
        assertThat(fake.fires()).isEqualTo(5);
    }

    @Test
    void anOutcomeOfAReplacedGateDoesNotLandOnTheNewOne() {
        // The gate is revised while its probe runs: the old command's answer
        // must not count on the new command's freshly reset status.
        // プローブの実行中にゲートのリビジョンが変わる。古いコマンドの応答を、新しいコマンド用にリセット
        // した状態に計上してはならない。
        PublicAutomation automation = defineGated("./probe.sh");
        fake.gateAnswers.add("failed:exited with code 1");
        fake.beforeGateAnswer = () -> service.update(tenant, ACTOR,
                automation.id(), "key-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(null, null, null, null, null,
                        null, null, null, null, null,
                        TextNode.valueOf("./other.sh")));
        clock.set(T0 + MINUTE + 1_000);
        scanner.tick(clock.get());
        PublicAutomation revised = service.get(tenant, ACTOR, automation.id());
        assertThat(revised.gate()).isEqualTo("./other.sh");
        assertThat(revised.gateStatus()).isNull();
    }

    @Test
    void aReplayedDeliveryOfAnEarlierRevisionDoesNotCountForTheNewGate() {
        // The probe delivered and the claim committed, but the answer was
        // lost; the gate is revised before the re-drive, which replays the
        // committed run: that delivery was the old command's.
        // プローブが配送し、処理権のコミットも済んだが、応答は失われた。再実行の前にゲートは改訂され、
        // 再実行ではコミット済みの実行が再生される。この配送は古いコマンドに属する。
        PublicAutomation automation = defineGated("./probe.sh");
        fake.failAfterNextFireCommit = new HarnessFailure("connection lost");
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        service.update(tenant, ACTOR, automation.id(),
                "key-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(null, null, null, null, null,
                        null, null, null, null, null,
                        TextNode.valueOf("./other.sh")));
        clock.addAndGet(11_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(occurrence(automation.id(), "schedule:2026-06-01T10:01:00Z")
                .outcome()).isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(fake.probes).hasSize(1);
        PublicAutomation revised = service.get(tenant, ACTOR, automation.id());
        assertThat(revised.gate()).isEqualTo("./other.sh");
        assertThat(revised.gateStatus()).isNull();
    }

    @Test
    void everySlotOfOneScanCountsInTheGateStatus() {
        // One scan hands every due slot the same schedule snapshot: the
        // counters must still move once per probe.
        // 1 回の走査で、期限に達した各スロットに同じスケジュールスナップショットを渡す。
        // その場合もカウンターはプローブごとに 1 回進む必要がある。
        PublicAutomation automation = defineGated("./probe.sh");
        fake.gateAnswers.add("quiet");
        fake.gateAnswers.add("quiet");
        fake.gateAnswers.add("quiet");
        clock.set(T0 + 3 * MINUTE + 1_000);
        scanner.tick(clock.get());
        assertThat(fake.probes).hasSize(3);
        assertThat(service.get(tenant, ACTOR, automation.id()).gateStatus()
                .quietSinceDelivery()).isEqualTo(3);

        fake.gateAnswers.add("failed:exited with code 1");
        fake.gateAnswers.add("failed:exited with code 2");
        clock.set(T0 + 5 * MINUTE + 1_000);
        scanner.tick(clock.get());
        assertThat(fake.probes).hasSize(5);
        PublicAutomation failing = service.get(tenant, ACTOR, automation.id());
        assertThat(failing.gateStatus().consecutiveFailures()).isEqualTo(2);
        assertThat(failing.gateStatus().quietSinceDelivery()).isEqualTo(3);
        assertThat(failing.gateStatus().lastError())
                .isEqualTo("exited with code 2");
    }

    @Test
    void aGateRevisionStartsItsStatusOverAndNullClearsIt() {
        PublicAutomation automation = defineGated("./probe.sh");
        fake.gateAnswers.add("quiet");
        clock.set(T0 + MINUTE + 1_000);
        scanner.tick(clock.get());
        assertThat(service.get(tenant, ACTOR, automation.id()).gateStatus()
                .quietSinceDelivery()).isEqualTo(1);
        // Another command: the summary described the old one.
        // 別のコマンドである。要約が記述していたのは元のコマンドである。
        PublicAutomation revised = service.update(tenant, ACTOR,
                automation.id(), "key-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(null, null, null, null, null,
                        null, null, null, null, null,
                        TextNode.valueOf("./other.sh"))).body();
        assertThat(revised.definitionRevision()).isEqualTo(2);
        assertThat(revised.gate()).isEqualTo("./other.sh");
        assertThat(revised.gateStatus()).isNull();
        // A revision naming no gate keeps it; null clears it.
        // ゲートの指定を省略したリビジョンは元のゲートを維持し、null を指定すると解除する。
        PublicAutomation kept = service.update(tenant, ACTOR, automation.id(),
                "key-" + UUID.randomUUID(), new AutomationDefinitionRequest(null,
                        "Goal 2", null, null, null, null, null, null, null,
                        null)).body();
        assertThat(kept.gate()).isEqualTo("./other.sh");
        PublicAutomation cleared = service.update(tenant, ACTOR,
                automation.id(), "key-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(null, null, null, null, null,
                        null, null, null, null, null, NullNode.getInstance()))
                .body();
        assertThat(cleared.gate()).isNull();
        assertThat(cleared.definitionRevision()).isEqualTo(4);
        assertThat(ledger.findSchedule(tenant, automation.id()).orElseThrow()
                .gate()).isNull();
        // An ungated fire never probes.
        // ゲートなしの実行ではプローブを呼ばない。
        clock.set(T0 + 2 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(fake.probes).hasSize(1);
        // The request's own bounds refuse before the relay.
        // 要求自身の範囲条件で、リレーに進む前に拒否される。
        for (JsonNode bad : List.of(TextNode.valueOf("x".repeat(2049)),
                TextNode.valueOf("./probe.sh\u0007"), TextNode.valueOf("  "),
                mapper.getNodeFactory().numberNode(7))) {
            assertThatThrownBy(() -> service.update(tenant, ACTOR,
                    automation.id(), "key-" + UUID.randomUUID(),
                    new AutomationDefinitionRequest(null, null, null, null,
                            null, null, null, null, null, null, bad)))
                    .isInstanceOf(ManagedAgentException.class)
                    .extracting(error -> ((ManagedAgentException) error).getCode())
                    .isEqualTo("invalid_automation");
        }
    }

    @Test
    void aManualRunOfAQuietGateIsSkippedUnderItsReason() {
        PublicAutomation automation = defineGated("./probe.sh");
        fake.gateAnswers.add("quiet");
        assertThatThrownBy(() -> service.run(tenant, ACTOR, automation.id(),
                "manual-quiet"))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining(AutomationScanner.REASON_GATE_QUIET);
        assertThat(occurrence(automation.id(), "manual:manual-quiet").outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_SKIPPED);
        assertThat(occurrence(automation.id(), "manual:manual-quiet").reason())
                .isEqualTo(AutomationScanner.REASON_GATE_QUIET);
        // A printing probe fires the manual run like any other.
        // 出力するプローブでも、ほかと同様に手動実行が開始する。
        PublicAutomationRun run = service.run(tenant, ACTOR, automation.id(),
                "manual-print").body();
        assertThat(run.outcome()).isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(fake.probes).containsExactly(
                automation.id() + "|manual:manual-quiet",
                automation.id() + "|manual:manual-print");
    }

    private AutomationScanner scanner(String owner) {
        return new AutomationScanner(ledger, connector, settings,
                clock::get, owner);
    }

    private AutomationScanner scanner(String owner, ExecutorService pool) {
        return new AutomationScanner(ledger, connector, settings,
                clock::get, owner, pool);
    }

    /** A real bounded row pool, shut down by each test that opens one. （実際の上限付き行処理プール。プールを開いた各テストが終了時に停止する。） */
    private ThreadPoolTaskExecutor rowPool(int threads) {
        ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(threads);
        executor.setMaxPoolSize(threads);
        executor.setThreadNamePrefix("automation-scan-test-");
        executor.setWaitForTasksToCompleteOnShutdown(true);
        executor.afterPropertiesSet();
        return executor;
    }

    private static void awaitLatch(CountDownLatch latch) {
        try {
            assertThat(latch.await(10, TimeUnit.SECONDS)).isTrue();
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new AssertionError(error);
        }
    }

    private long leaseUntilOf(String automationId) {
        Long until = jdbc.queryForObject("SELECT lease_until FROM ma_schedule"
                        + " WHERE tenant_id = ? AND schedule_id = ?",
                Long.class, tenant, automationId);
        return until == null ? -1 : until;
    }

    private PublicAutomation define(String cron, String overlap,
            String catchUp, Long catchUpLimit, boolean enabled) {
        return service.create(tenant, ACTOR, "key-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(sessionId, "Goal", cron, "UTC",
                        "Run it.", null, overlap, catchUp, catchUpLimit,
                        enabled)).body();
    }

    private Map<String, List<String>> outcomes(String automationId) {
        return ledger.listOccurrences(tenant, automationId, null, 100).rows()
                .stream().map(OccurrenceView::occurrence)
                .collect(Collectors.groupingBy(
                        JdbcAutomationLedgerStore.OccurrenceRow::outcome,
                        Collectors.mapping(
                                JdbcAutomationLedgerStore.OccurrenceRow::occurrenceKey,
                                Collectors.toList())));
    }

    @Test
    void twoScannersClaimExactlyOneRunPerOccurrence() {
        PublicAutomation automation = define("* * * * *", "allow", "none", null,
                true);
        AutomationScanner other = scanner("scanner-b");
        clock.set(T0 + MINUTE + 1_000);
        int fired = scanner.tick(clock.get()) + other.tick(clock.get());
        assertThat(fired).isEqualTo(1);
        assertThat(fake.fires()).isEqualTo(1);
        assertThat(fake.firedOccurrences())
                .containsExactly("schedule:2026-06-01T10:01:00Z");
        assertThat(outcomes(automation.id()))
                .containsOnlyKeys(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        // A lease another scanner holds keeps this one out; an expired
        // lease yields the row.
        // 別スキャナーの有効なリースはこのスキャナーの取得を妨げ、失効すればその行を取得できる。
        long held = ledger.claim(tenant, automation.id(), "scanner-c",
                clock.get() + 60_000, clock.get());
        assertThat(held).isPositive();
        clock.set(T0 + 2 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        // The held lease covered nothing: both slots since the watermark
        // are still timely and fire once the lease expires.
        // リースを保持していた間は何も処理していない。ウォーターマーク以降の 2 スロットはどちらもまだ
        // 期限内で、リース失効後に実行される。
        clock.set(T0 + 3 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(2);
        assertThat(fake.firedOccurrences()).containsExactly(
                "schedule:2026-06-01T10:01:00Z",
                "schedule:2026-06-01T10:02:00Z",
                "schedule:2026-06-01T10:03:00Z");
        // The lost fence cannot move the watermark.
        // 失ったフェンスではウォーターマークを進められない。
        ScheduleRow row = ledger.findSchedule(tenant, automation.id())
                .orElseThrow();
        assertThat(ledger.advanceWatermark(tenant, automation.id(),
                "scanner-c", held, clock.get(), clock.get())).isFalse();
        assertThat(ledger.findSchedule(tenant, automation.id()).orElseThrow()
                .watermarkSlot()).isEqualTo(row.watermarkSlot());
    }

    @Test
    void appliesEveryOverlapAndCatchUpPair() {
        // Ten slots since arming; the newest five are timely under the
        // five-minute tolerance, the oldest five are late.
        // 有効化後の 10 スロットのうち、最新の 5 件は 5 分の許容時間内で、古い 5 件は遅延している。
        for (String overlap : List.of("skip", "queue_one", "allow")) {
            for (String catchUp : List.of("none", "latest", "bounded")) {
                clock.set(T0);
                PublicAutomation automation = define("* * * * *", overlap,
                        catchUp, "bounded".equals(catchUp) ? 2L : null, true);
                clock.set(T0 + 10 * MINUTE + 30_000);
                scanner.tick(clock.get());
                int caughtUp = switch (catchUp) {
                    case "latest" -> 1;
                    case "bounded" -> 2;
                    default -> 0;
                };
                int allowed = switch (overlap) {
                    case "queue_one" -> 2;
                    case "allow" -> 4;
                    default -> 1;
                };
                Map<String, List<String>> outcomes = outcomes(automation.id());
                String label = overlap + "/" + catchUp;
                assertThat(outcomes.getOrDefault("fired", List.of())).as(label)
                        .hasSize(Math.min(allowed, caughtUp + 5));
                assertThat(outcomes.getOrDefault("missed", List.of())).as(label)
                        .hasSize(5 - caughtUp);
                assertThat(outcomes.getOrDefault("skipped", List.of())).as(label)
                        .hasSize(caughtUp + 5 - Math.min(allowed, caughtUp + 5));
                if (caughtUp > 0) {
                    // Catch-up fires oldest first, so the oldest chosen late
                    // slot is the one every overlap policy admits.
                    // 追い付き処理は古いものから実行するため、選ばれた遅延スロットのうち最も古いものは、
                    // どの重複ポリシーでも受け付ける。
                    assertThat(outcomes.get("fired")).as(label)
                            .contains("schedule:2026-06-01T10:0" + (6 - caughtUp)
                                    + ":00Z");
                }
                List<String> skippedReasons = ledger.listOccurrences(tenant,
                        automation.id(), null, 100).rows().stream()
                        .map(OccurrenceView::occurrence)
                        .filter(each -> "skipped".equals(each.outcome()))
                        .map(JdbcAutomationLedgerStore.OccurrenceRow::reason)
                        .distinct().toList();
                assertThat(skippedReasons).as(label).isSubsetOf(List.of(
                        "allow".equals(overlap) ? "count_limit" : "overlap"));
                // The window is covered: the same tick fires nothing more.
                // その時間枠はすでに処理済みであり、同じティックではそれ以上実行しない。
                assertThat(scanner.tick(clock.get())).as(label).isEqualTo(0);
            }
        }
    }

    @Test
    void redrivesAClaimWhoseAnswerWasLost() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        fake.failNextFire = new IllegalStateException("answer lost");
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(outcomes(automation.id()))
                .containsOnlyKeys(JdbcAutomationLedgerStore.OUTCOME_FIRING);
        clock.set(T0 + MINUTE + 11_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(outcomes(automation.id()))
                .containsOnlyKeys(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(fake.firedOccurrences())
                .containsExactly("schedule:2026-06-01T10:01:00Z",
                        "schedule:2026-06-01T10:01:00Z");
    }

    @Test
    void doesNotDeriveSlotsFromADefinitionReplacedBeforeTick() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        // The journal publishes the new cron before the scanner derives its slots.
        // スキャナーがスロットを導出する前に、ジャーナルに新しい cron が公開される。
        fake.run(sessionId, Map.of("operationId", UUID.randomUUID().toString(),
                "kind", "define_schedule", "scheduleId", automation.id(),
                "definition", Map.of("cron", "*/2 * * * *")));
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        List<OccurrenceView> rows = ledger.listOccurrences(tenant,
                automation.id(), null, 10).rows();
        assertThat(rows).isEmpty();
        assertThat(ledger.findSchedule(tenant, automation.id()).orElseThrow().definitionRevision())
                .isEqualTo(2);
    }

    @Test
    void skipsWhenTheTargetSessionIsNotActive() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        jdbc.update("UPDATE ma_session SET status = 'CLOSED'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, sessionId);
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(fake.fires()).isEqualTo(0);
        List<OccurrenceView> rows = ledger.listOccurrences(tenant,
                automation.id(), null, 10).rows();
        assertThat(rows.getFirst().occurrence().reason())
                .isEqualTo("session_not_active");
    }

    @Test
    void aClosedSessionStillRetiresItsDefinitionLocally() {
        PublicAutomation automation = define("* * * * *", "allow", "none",
                null, true);
        jdbc.update("UPDATE ma_session SET status = 'CLOSED'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, sessionId);
        var retired = service.retire(tenant, ACTOR, automation.id(), "retire-local");
        assertThat(retired.body().state()).isEqualTo("retired");
        assertThat(retired.body().enabled()).isFalse();
        assertThat(ledger.findSchedule(tenant, automation.id()).orElseThrow()
                .state()).isEqualTo(JdbcAutomationLedgerStore.STATE_RETIRED);
        assertThat(ledger.findSchedule(tenant, automation.id()).orElseThrow().enabled()).isTrue();
        // No slot of it is decided again: the retire is visible, not an
        // endless skipped(session_not_active) column.
        // 退役が見えているため、その定義のスロットを再び判定しない。skipped(session_not_active)
        // の記録が延々と続くことはない。
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(ledger.listOccurrences(tenant, automation.id(), null, 10)
                .rows()).isEmpty();
        // The same key replays the local retire.
        // 同じキーではローカルで処理した退役が再生される。
        assertThat(service.retire(tenant, ACTOR, automation.id(),
                "retire-local").replayed()).isTrue();
    }

    @Test
    void neverFiresTheSlotsOfADisabledSpan() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                false);
        clock.set(T0 + 3 * MINUTE);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        service.update(tenant, ACTOR, automation.id(), "enable-" + UUID.randomUUID(),
                new AutomationDefinitionRequest(null, null, null, null, null,
                        null, null, null, null, true));
        clock.set(T0 + 4 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(fake.firedOccurrences())
                .containsExactly("schedule:2026-06-01T10:04:00Z");
        assertThat(outcomes(automation.id()).values().stream()
                .mapToInt(List::size).sum()).isEqualTo(1);
    }

    @Test
    void blocksADefinitionWhoseZoneStopsResolving() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        jdbc.update("UPDATE ma_schedule SET timezone = ?"
                + " WHERE tenant_id = ? AND schedule_id = ?", "Mars/Olympus_Mons",
                tenant, automation.id());
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(ledger.findSchedule(tenant, automation.id()).orElseThrow()
                .blockedReason()).contains("does not resolve");
        assertThat(ledger.findArmed(clock.get(), 10)).noneMatch(
                row -> row.scheduleId().equals(automation.id()));
    }

    @Test
    void manualRunsReplayByKeyAndFollowTheOverlapPolicy() {
        PublicAutomation automation = define("0 2 * * *", "skip", "none", null,
                false);
        PublicAutomationRun first = service.run(tenant, ACTOR, automation.id(),
                "manual-1").body();
        assertThat(first.outcome()).isEqualTo("fired");
        assertThat(first.occurrenceKey()).isEqualTo("manual:manual-1");
        assertThat(first.id()).isEqualTo(AutomationLedgerStore.automationRunId(automation.id(), "manual:manual-1"));
        assertThat(service.run(tenant, ACTOR, automation.id(), "manual-1")
                .replayed()).isTrue();
        assertThat(fake.fires()).isEqualTo(1);
        assertThatThrownBy(() -> service.run(tenant, ACTOR, automation.id(),
                "manual-2"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("automation_run_skipped");
                });
        // The first run settles in the Session store: its projection row
        // reads completed, so the next manual run is admitted.
        // 最初の実行はセッションストアで確定しており、投影行は completed を示すため、次の手動実行を
        // 受け付ける。
        jdbc.update("INSERT INTO ma_session_record"
                        + " (tenant_id,"
                        + " workspace_id, session_id, domain, record_id,"
                        + " operation_id, revision, record_resource_id,"
                        + " task_kind, task_state, gmt_create)"
                        + " VALUES (?, ?, ?, 'automation_run', ?, ?, 3,"
                        + " 'resource', 'automation_run', 'completed', ?)",
                tenant, WORKSPACE, sessionId, first.id(),
                "0".repeat(64), clock.get());
        jdbc.update("UPDATE ma_schedule_occurrence SET is_run_terminal = 1"
                        + " WHERE tenant_id = ? AND schedule_id = ? AND session_id = ? AND run_id = ?",
                tenant, automation.id(), sessionId, first.id());
        assertThat(service.run(tenant, ACTOR, automation.id(), "manual-3")
                .body().outcome()).isEqualTo("fired");
        PublicList<PublicAutomationRun> runs = service.listRuns(tenant, ACTOR,
                automation.id(), null, 10);
        assertThat(runs.data()).extracting(PublicAutomationRun::outcome)
                .containsExactlyInAnyOrder("fired", "skipped", "fired");
        assertThat(runs.data()).filteredOn(run -> run.id().equals(first.id()))
                .extracting(PublicAutomationRun::state)
                .containsExactly("completed");
    }

    @Test
    void definitionsReviseAppendOnlyAndRetireIdempotently() {
        var created = service.create(tenant, ACTOR, "create-1",
                new AutomationDefinitionRequest(sessionId, "Goal", "0 2 * * *",
                        "UTC", "Run it.", null, null, null, null, null));
        assertThat(created.replayed()).isFalse();
        assertThat(created.body().definitionRevision()).isEqualTo(1);
        assertThat(created.body().overlap()).isEqualTo("skip");
        assertThat(service.create(tenant, ACTOR, "create-1",
                new AutomationDefinitionRequest(sessionId, "Goal", "0 2 * * *",
                        "UTC", "Run it.", null, null, null, null, null))
                .replayed()).isTrue();
        assertThatThrownBy(() -> service.create(tenant, ACTOR, "create-1",
                new AutomationDefinitionRequest(sessionId, "Other", "0 2 * * *",
                        "UTC", "Run it.", null, null, null, null, null)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        String id = created.body().id();
        var revised = service.update(tenant, ACTOR, id, "update-1",
                new AutomationDefinitionRequest(null, null, "30 2 * * *", null,
                        null, null, null, null, null, null));
        assertThat(revised.body().definitionRevision()).isEqualTo(2);
        assertThat(revised.body().cron()).isEqualTo("30 2 * * *");
        assertThat(revised.body().goal()).isEqualTo("Goal");
        // Unchanged content appends nothing.
        // 内容が変わらなければ何も追記しない。
        var same = service.update(tenant, ACTOR, id, "update-2",
                new AutomationDefinitionRequest(null, null, "30 2 * * *", null,
                        null, null, null, null, null, null));
        assertThat(same.body().definitionRevision()).isEqualTo(2);
        assertThat(service.list(tenant, ACTOR, null, 10).data())
                .extracting(PublicAutomation::id).contains(id);
        assertThat(service.list(tenant, READER, null, 10).data())
                .extracting(PublicAutomation::id).contains(id);
        assertThatThrownBy(() -> service.update(tenant, READER, id, "update-3",
                new AutomationDefinitionRequest(null, "Reader", null, null,
                        null, null, null, null, null, null)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getStatus()).isEqualTo(403));
        assertThatThrownBy(() -> service.get(tenant, "stranger", id))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getStatus()).isEqualTo(404));
        var retired = service.retire(tenant, ACTOR, id, "retire-1");
        assertThat(retired.body().state()).isEqualTo("retired");
        assertThat(service.retire(tenant, ACTOR, id, "retire-2").replayed())
                .isTrue();
        assertThatThrownBy(() -> service.update(tenant, ACTOR, id, "update-4",
                new AutomationDefinitionRequest(null, null, "0 3 * * *", null,
                        null, null, null, null, null, null)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("automation_retired"));
        clock.set(T0 + 25 * 3_600_000L);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
    }

    @Test
    void aLostCommandRowNeverMintsASecondDefinition() {
        AutomationDefinitionRequest request = new AutomationDefinitionRequest(
                sessionId, "Goal", "0 2 * * *", "UTC", "Run it.", null, null,
                null, null, null);
        PublicAutomation created = service.create(tenant, ACTOR, "lost-row",
                request).body();
        assertThat(created.id()).isEqualTo(
                ManagedAutomationService.scheduleIdFor(tenant, "lost-row"));
        // The crash window: the Harness committed and the ledger mirrored,
        // but the command row was never written.
        // 障害時の途中状態。Harness はコミットし、台帳にも反映されたが、コマンド行は書き込まれなかった。
        jdbc.update("DELETE FROM ma_request_receipt"
                + " WHERE namespace='AUTOMATION' AND tenant_id = ? AND idempotency_key = ?", tenant,
                "lost-row");
        var retried = service.create(tenant, ACTOR, "lost-row", request);
        assertThat(retried.body().id()).isEqualTo(created.id());
        assertThat(retried.body().definitionRevision()).isEqualTo(1);
        assertThat(ledger.listReadableSchedules(tenant, ACTOR, null, 10).rows())
                .extracting(JdbcAutomationLedgerStore.ScheduleRow::scheduleId)
                .containsExactly(created.id());
        assertThat(fake.operations).filteredOn(operation ->
                "define_schedule".equals(operation.get("kind"))).hasSize(2);
    }

    @Test
    void aCapFullSessionStillRedrivesItsOwnLandedCreate() {
        AutomationDefinitionRequest request = new AutomationDefinitionRequest(
                sessionId, "Goal", "0 2 * * *", "UTC", "Run it.", null, null,
                null, null, null);
        for (int index = 0; index < 31; index += 1) {
            service.create(tenant, ACTOR, "fill-" + index, request);
        }
        PublicAutomation last = service.create(tenant, ACTOR, "cap-key",
                request).body();
        assertThat(ledger.countLive(tenant, sessionId)).isEqualTo(32);
        // The crash window the finding names: the Harness committed the
        // definition and the ledger mirrored it, but the answer — and so
        // the command row's settle — was lost.
        // 報告された障害時の途中状態。Harness が定義をコミットし台帳にも反映されたが、応答を失ったため
        // コマンド行は確定しなかった。
        jdbc.update("UPDATE ma_request_receipt SET"
                + " result_json = '' WHERE namespace='AUTOMATION' AND tenant_id = ? AND"
                + " idempotency_key = ?", tenant, "cap-key");
        var retried = service.create(tenant, ACTOR, "cap-key", request);
        assertThat(retried.replayed()).isTrue();
        assertThat(retried.body().id()).isEqualTo(last.id());
        // The retry settled the row rather than dying at the count it had
        // already paid: the next replay now answers from it.
        // すでに計上した件数で失敗し直すことなく、再試行で行を確定した。以後の再生ではこの行から応答
        // する。
        var remembered = service.create(tenant, ACTOR, "cap-key", request);
        assertThat(remembered.replayed()).isTrue();
        assertThat(remembered.body().id()).isEqualTo(last.id());
        assertThat(ledger.countLive(tenant, sessionId)).isEqualTo(32);
    }

    @Test
    void pagesDefinitionsAndOccurrencesWithStableCursors() {
        for (int index = 0; index < 3; index++) {
            clock.set(T0 + index);
            define("* * * * *", "allow", "none", null, true);
        }
        PublicList<PublicAutomation> first = service.list(tenant, ACTOR, null, 2);
        assertThat(first.data()).hasSize(2);
        assertThat(first.hasMore()).isTrue();
        PublicList<PublicAutomation> second = service.list(tenant, ACTOR,
                first.nextCursor(), 2);
        assertThat(second.data()).hasSize(1);
        assertThat(second.hasMore()).isFalse();
        assertThat(second.data().getFirst().id())
                .isNotIn(first.data().stream().map(PublicAutomation::id).toList());
        assertThatThrownBy(() -> service.list(tenant, ACTOR, "!!", 2))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("invalid_cursor"));
        String automationId = second.data().getFirst().id();
        clock.set(T0 + 3 * MINUTE + 1_000);
        scanner.tick(clock.get());
        PublicList<PublicAutomationRun> runs = service.listRuns(tenant, ACTOR,
                automationId, null, 2);
        assertThat(runs.data()).hasSize(2);
        assertThat(runs.hasMore()).isTrue();
        PublicList<PublicAutomationRun> rest = service.listRuns(tenant, ACTOR,
                automationId, runs.nextCursor(), 2);
        assertThat(rest.data()).hasSize(1);
        assertThat(rest.hasMore()).isFalse();
    }

    @Test
    void aScannerWhoseLeaseWasTakenCannotMoveTheLedger() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        String id = automation.id();
        String key = "schedule:2026-06-01T10:01:00Z";
        JdbcAutomationLedgerStore.ScheduleRow row = ledger.findSchedule(tenant, id)
                .orElseThrow();
        long first = ledger.claim(tenant, id, "scanner-a", T0 + 60_000, T0);
        assertThat(first).isPositive();
        // Held: a second claimant is refused until the lease expires, and
        // the next holder takes a higher fence.
        // リース保持中は 2 人目の処理権取得を拒否し、失効後の新しい取得者にはより大きいフェンス値を
        // 与える。
        assertThat(ledger.claim(tenant, id, "scanner-b", T0 + 60_000, T0 + 1))
                .isEqualTo(-1);
        long second = ledger.claim(tenant, id, "scanner-b", T0 + 120_000,
                T0 + 61_000);
        assertThat(second).isGreaterThan(first);
        long now = T0 + 61_000;
        // The stale holder records nothing and moves nothing.
        // 古い保持者は記録も状態の進行も行えない。
        JdbcAutomationLedgerStore.OccurrenceRow stale = JdbcAutomationLedgerStore
                .OccurrenceRow.decision(row, key, T0 + MINUTE,
                        AutomationScanner.TRIGGER_SCHEDULED,
                        JdbcAutomationLedgerStore.OUTCOME_FIRING, null, first, now);
        assertThat(ledger.recordOccurrence(stale, "scanner-a")).isEmpty();
        assertThat(ledger.advanceWatermark(tenant, id, "scanner-a", first,
                T0 + MINUTE, now)).isFalse();
        assertThat(ledger.findSchedule(tenant, id).orElseThrow()
                .watermarkSlot()).isNull();
        // The holder records; only the holder settles.
        // 保持者が記録し、確定できるのもその保持者だけである。
        JdbcAutomationLedgerStore.OccurrenceRow held = ledger.recordOccurrence(
                JdbcAutomationLedgerStore.OccurrenceRow.decision(row, key,
                        T0 + MINUTE, AutomationScanner.TRIGGER_SCHEDULED,
                        JdbcAutomationLedgerStore.OUTCOME_FIRING, null, second, now),
                "scanner-b").orElseThrow();
        assertThat(held.fence()).isEqualTo(second);
        assertThat(ledger.settleOccurrence(tenant, id, key,
                JdbcAutomationLedgerStore.OUTCOME_FIRED, null, "scanner-a", first,
                now)).isFalse();
        assertThat(ledger.deferOccurrence(tenant, id, key, 1, now + 1_000,
                "lost", "scanner-a", first, now)).isFalse();
        assertThat(ledger.repinOccurrence(tenant, id, key, 7, "scanner-a",
                first, now)).isFalse();
        assertThat(ledger.settleOccurrence(tenant, id, key,
                JdbcAutomationLedgerStore.OUTCOME_FIRED, null, "scanner-b", second,
                now)).isTrue();
        // A late record of an existing decision answers that decision.
        // すでに判定済みの内容を遅れて記録しようとした場合は、既存の判定を返す。
        assertThat(ledger.recordOccurrence(stale, "scanner-a"))
                .map(JdbcAutomationLedgerStore.OccurrenceRow::outcome)
                .contains(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(ledger.findOccurrence(tenant, id, key).orElseThrow()
                .definitionRevision()).isEqualTo(1);
    }

    @Test
    void aLapsedLeaseStillWritesUntilAnotherClaimMovesTheFence() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        String id = automation.id();
        String key = "schedule:2026-06-01T10:01:00Z";
        JdbcAutomationLedgerStore.ScheduleRow row = ledger.findSchedule(tenant, id)
                .orElseThrow();
        long fence = ledger.claim(tenant, id, "scanner-a", T0 + 60_000, T0);
        assertThat(fence).isPositive();
        // Past lease_until with nobody else claiming: owner and fence still
        // match, so a tick that outlived its lease records and settles.
        // lease_until を過ぎても他に取得者がいない場合、所有者とフェンスは一致したままとなる。
        // リース時間を超えたティックも記録・確定できる。
        long late = T0 + 61_000;
        assertThat(ledger.recordOccurrence(JdbcAutomationLedgerStore.OccurrenceRow
                        .decision(row, key, T0 + MINUTE,
                                AutomationScanner.TRIGGER_SCHEDULED,
                                JdbcAutomationLedgerStore.OUTCOME_FIRING, null, fence,
                                late), "scanner-a"))
                .map(JdbcAutomationLedgerStore.OccurrenceRow::fence).contains(fence);
        assertThat(ledger.repinOccurrence(tenant, id, key, 1, "scanner-a", fence,
                late)).isTrue();
        assertThat(ledger.deferOccurrence(tenant, id, key, 1, late + 1_000,
                "slow", "scanner-a", fence, late)).isTrue();
        assertThat(ledger.settleOccurrence(tenant, id, key,
                JdbcAutomationLedgerStore.OUTCOME_FIRED, null, "scanner-a", fence,
                late)).isTrue();
        assertThat(ledger.advanceWatermark(tenant, id, "scanner-a", fence,
                T0 + MINUTE, late)).isTrue();
        String next = "schedule:2026-06-01T10:02:00Z";
        assertThat(ledger.recordOccurrence(JdbcAutomationLedgerStore.OccurrenceRow
                .decision(row, next, T0 + 2 * MINUTE,
                        AutomationScanner.TRIGGER_SCHEDULED,
                        JdbcAutomationLedgerStore.OUTCOME_FIRING, null, fence, late),
                "scanner-a")).isPresent();
        assertThat(ledger.settleOccurrence(tenant, id, next,
                JdbcAutomationLedgerStore.OUTCOME_SKIPPED, "gate_failed",
                "probe exited 2", "scanner-a", fence, late)).isTrue();
        assertThat(ledger.findOccurrence(tenant, id, next).orElseThrow()
                .lastError()).isEqualTo("probe exited 2");
        assertThat(ledger.recordGateOutcome(row, row.definitionRevision(),
                "scanner-a", fence, JdbcAutomationLedgerStore.GATE_FAILED,
                "probe exited 2", late)).isTrue();
        ledger.block(tenant, id, "scanner-a", fence, "cron * does not compile",
                late);
        ScheduleRow held = ledger.findSchedule(tenant, id).orElseThrow();
        assertThat(held.gateLastError()).isEqualTo("probe exited 2");
        assertThat(held.blockedReason()).isEqualTo("cron * does not compile");
        ledger.release(tenant, id, "scanner-a", fence, late);
        assertThat(ledger.findSchedule(tenant, id).orElseThrow().leaseOwner())
                .isNull();
        // The next claim moves the fence; from then on the earlier holder
        // moves nothing.
        // 次の処理権取得でフェンスが進む。それ以降、以前の保持者は状態を進められない。
        assertThat(ledger.claim(tenant, id, "scanner-b", late + 60_000, late + 1))
                .isGreaterThan(fence);
        assertThat(ledger.advanceWatermark(tenant, id, "scanner-a", fence,
                T0 + 2 * MINUTE, late + 2)).isFalse();
        assertThat(ledger.findSchedule(tenant, id).orElseThrow()
                .watermarkSlot()).isEqualTo(T0 + MINUTE);
    }

    @Test
    void backsOffALostAnswerAndRecordsUnknownPastTheBound() {
        // One slot ever: 10:01 on June 1st.
        // スロットは全期間で 1 つだけで、6 月 1 日の 10 時 1 分である。
        PublicAutomation automation = define("1 10 1 6 *", "skip", "none", null,
                true);
        String id = automation.id();
        String key = "schedule:2026-06-01T10:01:00Z";
        fake.failNextFire = new HarnessFailure("answer lost");
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        JdbcAutomationLedgerStore.OccurrenceRow claim = ledger.findOccurrence(
                tenant, id, key).orElseThrow();
        assertThat(claim.outcome()).isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRING);
        assertThat(claim.attempts()).isEqualTo(1);
        assertThat(claim.nextRetryAt()).isEqualTo(clock.get() + 2_000);
        assertThat(claim.lastError()).isEqualTo("answer lost");
        // Inside the backoff the claim is left alone.
        // バックオフ期間内の処理権には触れない。
        clock.addAndGet(1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(fake.fires()).isEqualTo(1);
        // Every later attempt fails too; the delay caps below five minutes.
        // 後の試行もすべて失敗するが、遅延時間の上限は 5 分未満に収まる。
        for (int attempt = 2; attempt < AutomationScanner.MAX_FIRE_ATTEMPTS;
                attempt++) {
            fake.failNextFire = new HarnessFailure("answer lost " + attempt);
            clock.addAndGet(301_000);
            assertThat(scanner.tick(clock.get())).isEqualTo(0);
            JdbcAutomationLedgerStore.OccurrenceRow again = ledger.findOccurrence(
                    tenant, id, key).orElseThrow();
            assertThat(again.outcome())
                    .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRING);
            assertThat(again.attempts()).isEqualTo(attempt);
            assertThat(again.nextRetryAt() - clock.get())
                    .isBetween(2_000L, 300_000L);
        }
        assertThat(ledger.countActive(tenant, id)).isEqualTo(1);
        fake.failNextFire = new HarnessFailure("answer lost, last");
        clock.addAndGet(301_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        JdbcAutomationLedgerStore.OccurrenceRow given = ledger.findOccurrence(
                tenant, id, key).orElseThrow();
        assertThat(given.outcome()).isEqualTo(JdbcAutomationLedgerStore.OUTCOME_UNKNOWN);
        assertThat(given.reason())
                .isEqualTo(AutomationScanner.REASON_ANSWER_UNOBTAINABLE);
        assertThat(given.attempts()).isEqualTo(AutomationScanner.MAX_FIRE_ATTEMPTS - 1);
        assertThat(fake.fires()).isEqualTo(AutomationScanner.MAX_FIRE_ATTEMPTS);
        // Unknown is visible, counts against nothing, and is never re-driven.
        // unknown は可視で、どの上限にも計上せず、再実行しない。
        assertThat(ledger.countActive(tenant, id)).isZero();
        clock.addAndGet(301_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(fake.fires()).isEqualTo(AutomationScanner.MAX_FIRE_ATTEMPTS);
        assertThat(service.listRuns(tenant, ACTOR, id, null, 10).data())
                .extracting(PublicAutomationRun::outcome)
                .containsExactly("unknown");
    }

    @Test
    void redrivesTheLostAnswerOfADefinitionDisabledMeanwhile() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        String id = automation.id();
        fake.failNextFire = new HarnessFailure("answer lost");
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(outcomes(id))
                .containsOnlyKeys(JdbcAutomationLedgerStore.OUTCOME_FIRING);
        // Disabled before the answer was obtained: the definition is no
        // longer armed, but the claim is still re-driven — and the
        // revision it moved to is learned and re-pinned on the way.
        // 応答取得前に無効化したため定義は有効状態でないが、処理権は再実行する。その過程で変更後の
        // リビジョンを取得し、改めて固定する。
        assertThat(service.update(tenant, ACTOR, id, "disable",
                new AutomationDefinitionRequest(null, null, null, null, null,
                        null, null, null, null, false)).body()
                .definitionRevision()).isEqualTo(2);
        clock.set(T0 + MINUTE + 11_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(outcomes(id))
                .containsOnlyKeys(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(ledger.findOccurrence(tenant, id,
                "schedule:2026-06-01T10:01:00Z").orElseThrow()
                .definitionRevision()).isEqualTo(2);
        assertThat(fake.operations).filteredOn(operation ->
                "fire_run".equals(operation.get("kind")))
                .extracting(operation -> operation.get("definitionRevision"))
                .containsExactly(1L, 1L, 2L);
        // Disabled: no later slot is derived.
        // 無効化後は新たなスロットを導出しない。
        clock.set(T0 + 3 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(outcomes(id).values().stream().mapToInt(List::size).sum())
                .isEqualTo(1);
    }

    @Test
    void repinsAClaimToTheRevisionCommittedAfterItWasRead() throws Exception {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        String id = automation.id();
        String key = "schedule:2026-06-01T10:01:00Z";
        long now = T0 + MINUTE + 1_000;
        JdbcAutomationLedgerStore.ScheduleRow row = ledger.findSchedule(tenant, id)
                .orElseThrow();
        long fence = ledger.claim(tenant, id, "scanner-a", now + 60_000, now);
        JdbcAutomationLedgerStore.OccurrenceRow claim = ledger.recordOccurrence(
                JdbcAutomationLedgerStore.OccurrenceRow.decision(row, key,
                        T0 + MINUTE, AutomationScanner.TRIGGER_SCHEDULED,
                        JdbcAutomationLedgerStore.OUTCOME_FIRING, null, fence, now),
                "scanner-a").orElseThrow();
        // Between the claim and the fire another instance revised the
        // definition and its projection now hold revision 2; the claim
        // still pins the revision this scanner read before the change.
        // 処理権取得と実行の間に別インスタンスが定義を更新し、投影はリビジョン 2 になった。
        // 処理権が固定しているのは、このスキャナーが変更前に読んだリビジョンのままである。
        fake.run(sessionId, Map.of("operationId",
                UUID.randomUUID().toString(), "kind", "define_schedule",
                "scheduleId", id, "definition", Map.of("goal", "Moved")));
        assertThat(scanner.fire(row, claim, "scanner-a", fence, now)).isTrue();
        ledger.release(tenant, id, "scanner-a", fence, now);
        JdbcAutomationLedgerStore.ScheduleRow refreshed = ledger.findSchedule(
                tenant, id).orElseThrow();
        assertThat(refreshed.definitionRevision()).isEqualTo(2);
        assertThat(refreshed.goal()).isEqualTo("Moved");
        JdbcAutomationLedgerStore.OccurrenceRow fired = ledger.findOccurrence(
                tenant, id, key).orElseThrow();
        assertThat(fired.outcome()).isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(fired.definitionRevision()).isEqualTo(2);
        assertThat(fake.operations).filteredOn(operation ->
                "fire_run".equals(operation.get("kind")))
                .extracting(operation -> operation.get("definitionRevision"))
                .containsExactly(1L, 2L);
        // The lag was transient; a definition that moved again under the
        // second try is skipped, not chased.
        // 遅れは一時的だった。2 回目の試行中にも定義が変わった場合は追い続けず、そのスロットをスキップ
        // する。
        String later = "schedule:2026-06-01T10:02:00Z";
        long then = T0 + 2 * MINUTE + 1_000;
        long again = ledger.claim(tenant, id, "scanner-a", then + 60_000, then);
        JdbcAutomationLedgerStore.OccurrenceRow second = ledger.recordOccurrence(
                JdbcAutomationLedgerStore.OccurrenceRow.decision(
                        ledger.findSchedule(tenant, id).orElseThrow(), later,
                        T0 + 2 * MINUTE, AutomationScanner.TRIGGER_SCHEDULED,
                        JdbcAutomationLedgerStore.OUTCOME_FIRING, null, again,
                        then), "scanner-a").orElseThrow();
        fake.run(sessionId, Map.of("operationId",
                UUID.randomUUID().toString(), "kind", "define_schedule",
                "scheduleId", id, "definition", Map.of("goal", "Moved twice")));
        FakeConnector moving = new FakeConnector(fake) {
            @Override
            public Map<String, Object> runAutomationOperation(String tenantId,
                    String targetSession, Map<String, Object> body) {
                if ("fire_run".equals(body.get("kind"))
                        && Long.valueOf(3).equals(body.get("definitionRevision"))) {
                    fake.run(targetSession, Map.of("operationId", UUID.randomUUID().toString(),
                            "kind", "define_schedule", "scheduleId", id,
                            "definition", Map.of("goal", "Moved during repin")));
                }
                return super.runAutomationOperation(tenantId, targetSession, body);
            }
        };
        AutomationScanner racing = new AutomationScanner(ledger, moving, settings,
                clock::get, "scanner-a");
        assertThat(racing.fire(refreshed, second, "scanner-a", again, then))
                .isFalse();
        ledger.release(tenant, id, "scanner-a", again, then);
        JdbcAutomationLedgerStore.OccurrenceRow skipped = ledger.findOccurrence(
                tenant, id, later).orElseThrow();
        assertThat(skipped.outcome()).isEqualTo(JdbcAutomationLedgerStore.OUTCOME_SKIPPED);
        assertThat(skipped.reason()).isEqualTo(AutomationScanner.REASON_REVISION_STALE);
    }

    @Test
    void replayIsScopedToTheActorThatIssuedTheKey() {
        AutomationDefinitionRequest request = new AutomationDefinitionRequest(
                sessionId, "Goal", "0 2 * * *", "UTC", "Run it.", null, null,
                null, null, null);
        var created = service.create(tenant, ACTOR, "shared-key", request);
        assertThat(created.replayed()).isFalse();
        // Another actor presenting the same key and body is not handed the
        // first actor's answer.
        // 同じキーと本文を提示しても、別の実行主体には先の主体の応答を返さない。
        assertThatThrownBy(() -> service.create(tenant, READER, "shared-key",
                request))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("idempotency_conflict");
                });
        assertThat(service.create(tenant, ACTOR, "shared-key", request)
                .replayed()).isTrue();
        assertThat(ledger.findCommand(tenant, "shared-key").orElseThrow()
                .actorId()).isEqualTo(ACTOR);
    }

    @Test
    void aMutationsRetryAfterALostAnswerAnswersTheOriginalResult()
            throws Exception {
        AutomationDefinitionRequest requestA = new AutomationDefinitionRequest(
                sessionId, "Goal", "0 2 * * *", "UTC", "Run it.", null, null,
                null, null, null);
        String keyA = "lost-" + UUID.randomUUID();
        String automationId = ManagedAutomationService.scheduleIdFor(tenant,
                keyA);
        // The Harness commits revision 1, but the answer never arrives:
        // the pre-relay claim is the only ledger trace, and no mirror.
        // Harness はリビジョン 1 をコミットしたが応答が届かない。台帳に残るのはリレー前に確保した処理権
        // だけで、反映行はない。
        fake.failAfterNextDefineCommit = new HarnessFailure("connection lost");
        assertThatThrownBy(() -> service.create(tenant, ACTOR, keyA, requestA))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus())
                            .isEqualTo(HttpStatus.SERVICE_UNAVAILABLE.value());
                    assertThat(error.getCode())
                            .isEqualTo("automation_operation_unknown");
                });
        JdbcAutomationLedgerStore.CommandRow claim = ledger
                .findCommand(tenant, keyA).orElseThrow();
        assertThat(claim.resultJson()).isEmpty();
        // The journal commit published the definition before its answer was lost.
        // 応答を失う前にジャーナルのコミットで定義は公開された。
        assertThat(ledger.findSchedule(tenant, automationId).orElseThrow()
                .definitionRevision()).isEqualTo(1);
        // Another request moves the same definition to revision 2.
        // 別の要求によって同じ定義がリビジョン 2 に進む。
        AutomationDefinitionRequest requestB = new AutomationDefinitionRequest(
                null, null, "30 3 * * *", null, null, null, null, null, null,
                null);
        var revised = service.update(tenant, ACTOR, automationId,
                "key-" + UUID.randomUUID(), requestB);
        assertThat(revised.body().definitionRevision()).isEqualTo(2);
        // The retry of the same key re-sends the same derived operationId,
        // so the Harness replays revision 1 rather than committing A over B.
        // 同じキーの再試行では同じ導出済み operationId を再送する。これにより Harness は B の上に A
        // をコミットし直さず、リビジョン 1 を再生する。
        var retried = service.create(tenant, ACTOR, keyA, requestA);
        assertThat(retried.replayed()).isTrue();
        assertThat(retried.body().definitionRevision()).isEqualTo(1);
        assertThat(retried.body().cron()).isEqualTo("0 2 * * *");
        // The mirror kept revision 2 instead of following the replay.
        // 反映行は再生結果を追いかけず、リビジョン 2 を維持した。
        ScheduleRow mirror = ledger.findSchedule(tenant, automationId)
                .orElseThrow();
        assertThat(mirror.definitionRevision()).isEqualTo(2);
        assertThat(mirror.definitionDigest()).isEqualTo(revised.body().digest());
        // The remembered row answers revision 1 again, without a third relay.
        // 記憶した行からリビジョン 1 を再び返すので、3 回目のリレーは行わない。
        int relays = fake.operations.size();
        var replayed = service.create(tenant, ACTOR, keyA, requestA);
        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.body().definitionRevision()).isEqualTo(1);
        assertThat(fake.operations).hasSize(relays);
        // The first create and its retry carried the same derived
        // operationId; the update in between carried its own.
        // 最初の作成とその再試行が持つ導出済み operationId は同一で、間の更新だけが固有の ID を持つ。
        List<Map<String, Object>> defines = fake.operations.stream()
                .filter(operation -> "define_schedule"
                        .equals(operation.get("kind")))
                .toList();
        assertThat(defines).hasSize(3);
        assertThat(defines.get(0).get("operationId"))
                .isEqualTo(defines.get(2).get("operationId"))
                .isNotEqualTo(defines.get(1).get("operationId"));
    }

    @Test
    void aRetiresRetryAfterALostAnswerAnswersTheCancelItCommitted() {
        PublicAutomation created = define("0 2 * * *", "skip", "none", null,
                true);
        String keyR = "lost-" + UUID.randomUUID();
        fake.failAfterNextRetireCommit = new HarnessFailure("connection lost");
        assertThatThrownBy(
                () -> service.retire(tenant, ACTOR, created.id(), keyR))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("automation_operation_unknown"));
        // The journal published retirement before the answer was lost;
        // the pre-relay claim is still the request's unanswered binding.
        // 応答を失う前にジャーナルは退役を公開した。リレー前に確保した処理権が、依然として未応答の要求を
        // 指す。
        assertThat(
                ledger.findSchedule(tenant, created.id()).orElseThrow().state())
                .isEqualTo(JdbcAutomationLedgerStore.STATE_RETIRED);
        assertThat(ledger.findCommand(tenant, keyR).orElseThrow().resultJson())
                .isEmpty();
        // The terminal committed projection answers the retry directly.
        // 終端までコミットされた投影から再試行に直接応答する。
        var retried = service.retire(tenant, ACTOR, created.id(), keyR);
        assertThat(retried.replayed()).isTrue();
        assertThat(retried.body().state()).isEqualTo("retired");
        assertThat(
                ledger.findSchedule(tenant, created.id()).orElseThrow().state())
                .isEqualTo(JdbcAutomationLedgerStore.STATE_RETIRED);
        var replayed = service.retire(tenant, ACTOR, created.id(), keyR);
        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.body().state()).isEqualTo("retired");
        // The original relay committed once; retries perform no extra relay.
        // 元のリレーのコミットは 1 回で、再試行によるリレーの追加はない。
        List<Map<String, Object>> retires = fake.operations.stream()
                .filter(operation -> "retire_schedule"
                        .equals(operation.get("kind")))
                .toList();
        assertThat(retires).hasSize(1);
    }

    @Test
    void aNoOpMutationsRetryAfterALostAnswerAnswersTheHonoredResult() {
        AutomationDefinitionRequest requestA = new AutomationDefinitionRequest(
                sessionId, "Goal", "0 2 * * *", "UTC", "Run it.", null, null,
                null, null, null);
        var created = service.create(tenant, ACTOR, "key-" + UUID.randomUUID(),
                requestA);
        String automationId = created.body().id();
        // A new key carrying identical content is honored without a
        // revision; its answer is lost after the honor committed.
        // 新しいキーで同一内容の要求が受理されてもリビジョンは増えない。受理のコミット後に応答を失う。
        String keyU = "lost-" + UUID.randomUUID();
        AutomationDefinitionRequest requestU = new AutomationDefinitionRequest(
                null, null, "0 2 * * *", null, null, null, null, null, null,
                null);
        fake.failAfterNextDefineCommit = new HarnessFailure("connection lost");
        assertThatThrownBy(
                () -> service.update(tenant, ACTOR, automationId, keyU,
                        requestU))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("automation_operation_unknown"));
        // The pre-relay claim survived the lost answer, still unanswered.
        // リレー前の処理権は応答喪失後も残り、未応答のままである。
        assertThat(ledger.findCommand(tenant, keyU).orElseThrow().resultJson())
                .isEmpty();
        // Another request moves the definition to revision 2; the retry of
        // the no-op honor answers the revision-1 result it committed.
        // 別の要求で定義がリビジョン 2 に進む。内容変更なしの受理を再試行しても、当時コミットした
        // リビジョン 1 の結果を返す。
        AutomationDefinitionRequest requestB = new AutomationDefinitionRequest(
                null, null, "30 3 * * *", null, null, null, null, null, null,
                null);
        var revised = service.update(tenant, ACTOR, automationId,
                "key-" + UUID.randomUUID(), requestB);
        assertThat(revised.body().definitionRevision()).isEqualTo(2);
        var retried = service.update(tenant, ACTOR, automationId, keyU,
                requestU);
        assertThat(retried.replayed()).isTrue();
        assertThat(retried.body().definitionRevision()).isEqualTo(1);
        assertThat(retried.body().cron()).isEqualTo("0 2 * * *");
        ScheduleRow mirror = ledger.findSchedule(tenant, automationId)
                .orElseThrow();
        assertThat(mirror.definitionRevision()).isEqualTo(2);
        assertThat(mirror.definitionDigest())
                .isEqualTo(revised.body().digest());
        // The remembered row replays without another relay.
        // 保存済みの行を再生し、改めてリレーは行わない。
        int relays = fake.operations.size();
        var replayed = service.update(tenant, ACTOR, automationId, keyU,
                requestU);
        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.body().definitionRevision()).isEqualTo(1);
        assertThat(fake.operations).hasSize(relays);
    }

    @Test
    void aRetireUnderAnotherTargetsKeyConflictsAndTouchesNothing() {
        PublicAutomation first = define("0 2 * * *", "skip", "none", null,
                true);
        PublicAutomation second = define("15 3 * * *", "skip", "none", null,
                true);
        String key = "lost-" + UUID.randomUUID();
        fake.failAfterNextRetireCommit = new HarnessFailure("connection lost");
        assertThatThrownBy(
                () -> service.retire(tenant, ACTOR, first.id(), key))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("automation_operation_unknown"));
        // The same key against another target is a different request: the
        // first attempt's claim refuses it at the identity layer, and the
        // ledger never retires that definition's mirror.
        // 同じキーでも対象が異なれば別の要求である。最初の試行の処理権が同一性判定で拒否するため、
        // 台帳は別の定義の反映行を退役させない。
        assertThatThrownBy(
                () -> service.retire(tenant, ACTOR, second.id(), key))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("idempotency_conflict");
                });
        assertThat(ledger.findSchedule(tenant, second.id()).orElseThrow()
                .state()).isEqualTo(JdbcAutomationLedgerStore.STATE_LIVE);
        assertThat(fake.scheduleOf(sessionId, second.id()).get("state"))
                .isEqualTo("admitted");
        // The honest retry still answers the first one's cancel.
        // 元どおりの再試行では、引き続き最初の要求のキャンセルを返す。
        var retried = service.retire(tenant, ACTOR, first.id(), key);
        assertThat(retried.replayed()).isTrue();
        assertThat(retried.body().state()).isEqualTo("retired");
    }

    @Test
    void listsOnlyTheDefinitionsTheActorMayReadWithoutLeakingACursor() {
        // A second Workspace the reader has no grant in, holding the three
        // newest definitions.
        // 読み取り側には許可がない別の Workspace に、最も新しい定義 3 件を用意する。
        String hidden = "ws-automation-private";
        jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                        + " workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, ?, 1, 'storage', 'Private', ?, ?,"
                        + " 'ACTIVE')",
                tenant, hidden,
                com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile.CONFIG_REF,
                com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OPERATOR')",
                tenant, hidden, ACTOR.getBytes(StandardCharsets.UTF_8));
        String privateSession = sessions.createWorkspaceSession(tenant, ACTOR,
                "create-" + UUID.randomUUID(), "qwen-code", null, "Private",
                Map.of(), List.of(), new WorkspaceSelection(hidden, "."))
                .sessionId();
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant,
                privateSession);
        clock.set(T0);
        String visible = define("* * * * *", "allow", "none", null, true).id();
        List<String> hiddenIds = new ArrayList<>();
        for (int index = 1; index <= 3; index++) {
            clock.set(T0 + index);
            hiddenIds.add(service.create(tenant, ACTOR, "private-" + index,
                    new AutomationDefinitionRequest(privateSession, "Goal",
                            "* * * * *", "UTC", "Run it.", null, null, null,
                            null, null)).body().id());
        }
        // The reader's first page is the one readable definition: not an
        // empty page that claims more, and no cursor naming a hidden id.
        // 読み取り側の最初のページには読める唯一の定義が入る。続きがあると表示する空ページも、隠された
        // ID を示すカーソルも返さない。
        PublicList<PublicAutomation> page = service.list(tenant, READER, null,
                2);
        assertThat(page.data()).extracting(PublicAutomation::id)
                .containsExactly(visible);
        assertThat(page.hasMore()).isFalse();
        assertThat(page.nextCursor()).isNull();
        // The owner pages through all four, newest first, in stable pages.
        // 所有者には 4 件すべてが安定したページに分かれ、新しいものから順に返る。
        PublicList<PublicAutomation> owner = service.list(tenant, ACTOR, null,
                3);
        assertThat(owner.data()).extracting(PublicAutomation::id)
                .containsExactly(hiddenIds.get(2), hiddenIds.get(1),
                        hiddenIds.get(0));
        assertThat(owner.hasMore()).isTrue();
        assertThat(service.list(tenant, ACTOR, owner.nextCursor(), 3).data())
                .extracting(PublicAutomation::id).containsExactly(visible);
        // No grant at all: an empty list, not a page that claims more.
        // 許可が一切ない場合は空の一覧を返し、続きがあるとは示さない。
        PublicList<PublicAutomation> stranger = service.list(tenant,
                "stranger", null, 2);
        assertThat(stranger.data()).isEmpty();
        assertThat(stranger.hasMore()).isFalse();
        for (String hiddenId : hiddenIds) {
            assertThatThrownBy(() -> service.get(tenant, READER, hiddenId))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                            assertThat(error.getCode())
                                    .isEqualTo("automation_not_found"));
        }
    }

    @Test
    void aManualRunWaitsForTheScannersLeaseAndAnswersBusyWhenItStays() {
        PublicAutomation automation = define("0 2 * * *", "skip", "none", null,
                true);
        String id = automation.id();
        long fence = ledger.claim(tenant, id, "scanner-b", clock.get() + 60_000,
                clock.get());
        assertThat(fence).isPositive();
        assertThatThrownBy(() -> service.run(tenant, ACTOR, id, "busy-1"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("automation_busy");
                });
        assertThat(fake.fires()).isZero();
        assertThat(ledger.findOccurrence(tenant, id, "manual:busy-1")).isEmpty();
        ledger.release(tenant, id, "scanner-b", fence, clock.get());
        PublicAutomationRun run = service.run(tenant, ACTOR, id, "busy-1")
                .body();
        assertThat(run.outcome()).isEqualTo("fired");
        assertThat(fake.fires()).isEqualTo(1);
        // The run released the lease: the scanner claims again.
        // 実行がリースを解放したので、スキャナーが再び処理権を取得できる。
        assertThat(ledger.findSchedule(tenant, id).orElseThrow().leaseOwner())
                .isNull();
        assertThat(ledger.claim(tenant, id, "scanner-b", clock.get() + 60_000,
                clock.get())).isGreaterThan(fence);
    }

    @Test
    void aManualRunWhoseAnswerWasLostIsReDrivenAndThenReplayed() {
        PublicAutomation automation = define("0 2 * * *", "allow", "none", null,
                true);
        String id = automation.id();
        fake.failNextFire = new HarnessFailure("connection lost");
        assertThatThrownBy(() -> service.run(tenant, ACTOR, id, "lost-1"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus())
                            .isEqualTo(HttpStatus.SERVICE_UNAVAILABLE.value());
                    assertThat(error.getCode())
                            .isEqualTo("automation_operation_unknown");
                });
        JdbcAutomationLedgerStore.OccurrenceRow claim = ledger.findOccurrence(
                tenant, id, "manual:lost-1").orElseThrow();
        assertThat(claim.outcome()).isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRING);
        assertThat(claim.attempts()).isEqualTo(1);
        assertThat(claim.lastError()).isEqualTo("connection lost");
        assertThat(claim.trigger()).isEqualTo(AutomationScanner.TRIGGER_MANUAL);
        // The first same-key retry after a lost answer re-drives the claim:
        // the caller is answered what the Harness now says.
        // 応答を失った後に同じキーで初めて再試行すると、処理権の処理をやり直す。呼び出し元にはその時点
        // の Harness の答えを返す。
        var asked = service.run(tenant, ACTOR, id, "lost-1");
        assertThat(asked.replayed()).isTrue();
        assertThat(asked.body().outcome()).isEqualTo("fired");
        assertThat(asked.body().id()).isEqualTo(claim.runId());
        assertThat(fake.fires()).isEqualTo(2);
        // A claim nobody asks about again is re-driven by the scanner.
        // 誰も問い合わせ直さなかった処理権はスキャナーが再実行する。
        fake.failNextFire = new HarnessFailure("connection lost");
        assertThatThrownBy(() -> service.run(tenant, ACTOR, id, "lost-2"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("automation_operation_unknown"));
        clock.addAndGet(11_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        var replayed = service.run(tenant, ACTOR, id, "lost-2");
        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.body().outcome()).isEqualTo("fired");
        assertThat(fake.fires()).isEqualTo(4);
        // A Harness that is not configured answers unavailable and leaves
        // the claim for the scanner too.
        // 未設定の Harness は利用不能と応答し、この場合も処理権をスキャナーに残す。
        connector.unavailable = true;
        assertThatThrownBy(() -> service.run(tenant, ACTOR, id, "lost-3"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("automation_unavailable"));
        connector.unavailable = false;
        assertThat(ledger.findOccurrence(tenant, id, "manual:lost-3")
                .orElseThrow().outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRING);
        assertThat(ledger.findSchedule(tenant, id).orElseThrow().leaseOwner())
                .isNull();
    }

    @Test
    void aRetryInsideTheDeferWindowDoesNotSpendTheScannerBudget() {
        PublicAutomation automation = define("0 2 * * *", "allow", "none",
                null, true);
        String id = automation.id();
        ScheduleRow held = ledger.findSchedule(tenant, id).orElseThrow();
        long seedFence = ledger.claim(tenant, id, "seed",
                clock.get() + 60_000, clock.get());
        assertThat(seedFence).isPositive();
        assertThat(ledger.recordOccurrence(JdbcAutomationLedgerStore.OccurrenceRow
                .decision(held, "manual:seeded", null,
                        AutomationScanner.TRIGGER_MANUAL,
                        JdbcAutomationLedgerStore.OUTCOME_FIRING, null, seedFence,
                        clock.get()), "seed")).isPresent();
        assertThat(ledger.deferOccurrence(tenant, id, "manual:seeded", 63,
                clock.get() + 30_000, "seeded", "seed", seedFence,
                clock.get())).isTrue();
        ledger.release(tenant, id, "seed", seedFence, clock.get());
        // One more fire would take attempts to MAX_FIRE_ATTEMPTS and settle
        // the claim unknown; the guard answers 503 without reaching it.
        // あと 1 回実行すると試行数が MAX_FIRE_ATTEMPTS に達し、処理権が unknown で確定してしまう。
        // ガードはそこまで進まず 503 を返す。
        fake.failNextFire = new HarnessFailure("must not fire");
        assertThatThrownBy(() -> service.run(tenant, ACTOR, id, "seeded"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus())
                            .isEqualTo(HttpStatus.SERVICE_UNAVAILABLE.value());
                    assertThat(error.getCode())
                            .isEqualTo("automation_operation_unknown");
                });
        assertThat(fake.fires()).isZero();
        JdbcAutomationLedgerStore.OccurrenceRow after = ledger.findOccurrence(
                tenant, id, "manual:seeded").orElseThrow();
        assertThat(after.outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRING);
        assertThat(after.attempts()).isEqualTo(63);
    }

    @Test
    void aDeferredRetryAnswersTheRecordedWorkspaceCode() {
        PublicAutomation automation = define("0 2 * * *", "allow", "none",
                null, true);
        String id = automation.id();
        seedDeferred(id, "manual:workspace", 2,
                "fire failed with HTTP 409: {\"error\":\"workspace_busy\","
                        + "\"code\":\"workspace_busy\"}");
        fake.failNextFire = new HarnessFailure("must not fire");
        assertThatThrownBy(() -> service.run(tenant, ACTOR, id, "workspace"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus())
                            .isEqualTo(HttpStatus.SERVICE_UNAVAILABLE.value());
                    assertThat(error.getCode()).isEqualTo("workspace_busy");
                });
        assertThat(fake.fires()).isZero();
    }

    @Test
    void aDeferredRetryKeepsAFinalRefusalFinal() {
        PublicAutomation automation = define("0 2 * * *", "allow", "none",
                null, true);
        String id = automation.id();
        seedDeferred(id, "manual:blocked", 2,
                "fire failed with HTTP 409: {\"error\":\"hosted_session_blocked\","
                        + "\"code\":\"hosted_session_blocked\"}");
        fake.failNextFire = new HarnessFailure("must not fire");
        assertThatThrownBy(() -> service.run(tenant, ACTOR, id, "blocked"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("hosted_session_blocked");
                });
        assertThat(fake.fires()).isZero();
    }

    private void seedDeferred(String id, String occurrenceKey, int attempts,
            String lastError) {
        ScheduleRow held = ledger.findSchedule(tenant, id).orElseThrow();
        long fence = ledger.claim(tenant, id, "seed",
                clock.get() + 60_000, clock.get());
        assertThat(fence).isPositive();
        assertThat(ledger.recordOccurrence(JdbcAutomationLedgerStore.OccurrenceRow
                .decision(held, occurrenceKey, null,
                        AutomationScanner.TRIGGER_MANUAL,
                        JdbcAutomationLedgerStore.OUTCOME_FIRING, null, fence,
                        clock.get()), "seed")).isPresent();
        assertThat(ledger.deferOccurrence(tenant, id, occurrenceKey, attempts,
                clock.get() + 30_000, lastError, "seed", fence,
                clock.get())).isTrue();
        ledger.release(tenant, id, "seed", fence, clock.get());
    }

    @Test
    void theScannerRunsOnADedicatedScheduler() throws Exception {
        assertThat(applicationContext.containsBean("managedAutomationScheduler"))
                .isTrue();
        assertThat(applicationContext.getBean("managedAutomationScheduler"))
                .isNotSameAs(applicationContext.getBean("managedAgentScheduler"));
        var scheduled = AutomationScanner.class.getMethod("scan")
                .getAnnotation(org.springframework.scheduling.annotation.Scheduled.class);
        assertThat(scheduled.scheduler())
                .isEqualTo("managedAutomationScheduler");
    }

    @Test
    void anOpenPublicTurnSuppressesFiresUntilItEnds() {
        PublicAutomation automation = define("* * * * *", "allow", "none",
                null, true);
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id,"
                        + " turn_id, prompt_id, input_json, payload_digest,"
                        + " status, gmt_create, gmt_modified, completed_at)"
                        + " VALUES (?, ?, 'turn-open', 'prompt-open', '[]',"
                        + " 'digest', 'RUNNING', 1000, 1000, NULL)",
                tenant, sessionId);
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(fake.fires()).isZero();
        assertThat(outcomes(automation.id()))
                .containsOnlyKeys(JdbcAutomationLedgerStore.OUTCOME_SKIPPED);
        JdbcAutomationLedgerStore.OccurrenceRow skipped = ledger.findOccurrence(
                tenant, automation.id(), "schedule:2026-06-01T10:01:00Z")
                .orElseThrow();
        assertThat(skipped.reason())
                .isEqualTo(AutomationScanner.REASON_OVERLAP);
        // The public Turn ends: the next slot fires again.
        // 公開ターンが終了したため、次のスロットは再び実行される。
        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED',"
                        + " completed_at = 2000 WHERE tenant_id = ?"
                        + " AND turn_id = ?",
                tenant, "turn-open");
        clock.set(T0 + 2 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(fake.firedOccurrences())
                .containsExactly("schedule:2026-06-01T10:02:00Z");
    }

    @Test
    void aDefinitiveRefusalSettlesTheOccurrenceSkippedNotUnknown() {
        PublicAutomation automation = define("* * * * *", "allow", "none",
                null, true);
        fake.failNextFire = AutomationHarnessFake.refusal(409,
                "automation_mode_disabled");
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        JdbcAutomationLedgerStore.OccurrenceRow row = ledger.findOccurrence(
                tenant, automation.id(), "schedule:2026-06-01T10:01:00Z")
                .orElseThrow();
        assertThat(row.outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_SKIPPED);
        assertThat(row.reason()).isEqualTo("automation_mode_disabled");
        assertThat(row.attempts()).isZero();
        // The obtained 4xx is not re-driven; the next slot fires normally.
        // 受信済みの 4xx は再送せず、次のスロットを通常どおり実行する。
        clock.set(T0 + 2 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(fake.firedOccurrences()).containsExactly(
                "schedule:2026-06-01T10:01:00Z",
                "schedule:2026-06-01T10:02:00Z");
    }

    @Test
    void aRecoveryBlockedSessionDefersAndItsSlotRetries() {
        PublicAutomation automation = define("* * * * *", "allow", "none",
                null, true);
        fake.failNextFire = AutomationHarnessFake.refusal(409,
                "hosted_session_blocked");
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        JdbcAutomationLedgerStore.OccurrenceRow row = ledger.findOccurrence(
                tenant, automation.id(), "schedule:2026-06-01T10:01:00Z")
                .orElseThrow();
        // A transient session-state refusal is a defer, never a skip:
        // the claim stays firing with its backoff visible.
        // セッションの一時的な状態による拒否では、スキップを確定せず延期する。処理権は firing のままで、
        // バックオフが見える。
        assertThat(row.outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRING);
        assertThat(row.attempts()).isEqualTo(1);
        assertThat(row.nextRetryAt()).isGreaterThan(T0 + MINUTE + 1_000);
        assertThat(row.lastError()).contains("hosted_session_blocked");
        // The recovery clears, and the retried slot fires instead of
        // having been recorded skipped forever.
        // 復旧が済むと再試行したスロットが実行される。取り消せないスキップとしては記録されない。
        fake.failNextFire = null;
        clock.set(T0 + MINUTE + 3_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(ledger.findOccurrence(tenant, automation.id(),
                "schedule:2026-06-01T10:01:00Z").orElseThrow().outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        clock.set(T0 + 2 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(fake.firedOccurrences()).containsExactly(
                "schedule:2026-06-01T10:01:00Z",
                "schedule:2026-06-01T10:01:00Z",
                "schedule:2026-06-01T10:02:00Z");
    }

    @Test
    void aWedgedRunIsReconciledAndTheSlotThatAskedFires() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        // The run is live and its wake turn healthy: the refusal stands,
        // and the reconcile the decision asked reports that, untouched.
        // 実行は稼働中で、起床ターンも健全である。拒否を維持し、その判断が依頼した照合も状態を変えずに
        // 同じ事実を報告する。
        clock.set(T0 + 2 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        JdbcAutomationLedgerStore.OccurrenceRow skipped = ledger.findOccurrence(
                tenant, automation.id(), "schedule:2026-06-01T10:02:00Z")
                .orElseThrow();
        assertThat(skipped.outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_SKIPPED);
        assertThat(skipped.reason()).isEqualTo(AutomationScanner.REASON_OVERLAP);
        assertThat(fake.operations.stream()
                .filter(operation -> "reconcile_run"
                        .equals(operation.get("kind")))
                .map(operation -> String.valueOf(
                        operation.get("occurrenceKey"))))
                .containsExactly("schedule:2026-06-01T10:01:00Z");
        // The Harness died inside that wake turn, and nothing else ever
        // loads the Session under overlap skip: the next decision's
        // reconcile settles the crashed run — and the very slot that
        // asked fires instead of being recorded skipped forever.
        // 起床ターンの途中で Harness が停止し、重複時のスキップにより他の処理もセッションを読み込まない
        // 場合、次の判定の照合が停止した実行を確定する。照合を依頼したスロット自身も、永久にスキップと
        // 記録されることなく実行される。
        fake.crashedRuns.add(AutomationLedgerStore.automationRunId(
                automation.id(), "schedule:2026-06-01T10:01:00Z"));
        clock.set(T0 + 3 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(fake.firedOccurrences()).containsExactly(
                "schedule:2026-06-01T10:01:00Z",
                "schedule:2026-06-01T10:03:00Z");
    }

    @Test
    void aSettledRunIsNeverSubtractedAgainWhenTheMirrorAlreadyDropsIt() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        String id = automation.id();
        String wedged = "schedule:2026-06-01T10:01:00Z";
        String liveKey = "schedule:2026-06-01T10:02:00Z";
        String wedgedRunId = AutomationLedgerStore.automationRunId(id, wedged);
        // A second, genuinely live run beside the wedged one (a manual
        // run, fired and never settled: the mirror has no terminal row).
        // 停滞したものとは別に実際に稼働中の実行がある。手動で起動して未確定のため、反映側には終端行が
        // ない。
        JdbcAutomationLedgerStore.ScheduleRow row = ledger.findSchedule(tenant, id)
                .orElseThrow();
        long fence = ledger.claim(tenant, id, "scanner-a",
                clock.get() + 60_000, clock.get());
        ledger.recordOccurrence(JdbcAutomationLedgerStore.OccurrenceRow.decision(
                row, liveKey, T0 + 2 * MINUTE, AutomationScanner.TRIGGER_MANUAL,
                JdbcAutomationLedgerStore.OUTCOME_FIRING, null, fence, clock.get()),
                "scanner-a");
        assertThat(ledger.settleOccurrence(tenant, id, liveKey,
                JdbcAutomationLedgerStore.OUTCOME_FIRED, null, "scanner-a", fence,
                clock.get())).isTrue();
        ledger.release(tenant, id, "scanner-a", fence, clock.get());
        // Production's shape: the commit that settles the wedged run
        // applies its `failed` mirror row inside the same commit that
        // answers the reconcile (ManagedSessionStore). Subtracting the
        // answered run again from the recounted active would admit this
        // very slot past the wedge it was refused for.
        // 本番と同じ構成で、停滞した実行を確定するコミットは、照合に応答する同じコミットの中で failed
        // の反映行も適用する（ManagedSessionStore）。数え直した稼働中件数から回答済みの実行を再度引く
        // と、本来は停滞のため拒否したこのスロットまで受理してしまう。
        FakeConnector applying = new FakeConnector(fake) {
            private boolean applied;
            @Override
            public Map<String, Object> runAutomationOperation(String tenantId,
                    String sessionId, Map<String, Object> body) {
                Map<String, Object> answer = super.runAutomationOperation(
                        tenantId, sessionId, body);
                if (!applied && "reconcile_run".equals(body.get("kind"))) {
                    applied = true;
                    byte[] bytes = "{}".getBytes(StandardCharsets.UTF_8);
                    jdbc.update("INSERT INTO ma_resource"
                            + " (tenant_id, workspace_id,"
                            + " session_id, resource_id, kind, schema_version,"
                            + " byte_length, sha256, storage_kind,"
                            + " inline_bytes, publish_command_id, state,"
                            + " gmt_create)"
                            + " VALUES (?, ?, ?, 'wedged-run-rev-3',"
                            + " 'managed-automation-run', 1, ?, ?,"
                            + " 'MYSQL_INLINE', ?, 'publish', 'REFERENCED', ?)",
                            tenant, WORKSPACE, sessionId, bytes.length,
                            AutomationLedgerStore.sha256(
                                    new String(bytes, StandardCharsets.UTF_8)),
                            bytes, new java.sql.Timestamp(clock.get()));
                    jdbc.update(
                            "INSERT INTO ma_session_record"
                            + " (tenant_id,"
                            + " workspace_id, session_id, domain, record_id,"
                            + " operation_id, revision, record_resource_id,"
                            + " task_kind, task_state, definition_revision,"
                            + " gmt_create)"
                            + " VALUES (?, ?, ?, 'automation_run', ?, ?, 3,"
                            + " 'wedged-run-rev-3', 'automation_run', 'failed',"
                            + " 1, ?)",
                            tenant, WORKSPACE, sessionId, wedgedRunId,
                            "0".repeat(64), clock.get());
                    jdbc.update("UPDATE ma_schedule_occurrence SET is_run_terminal = 1"
                                    + " WHERE tenant_id = ? AND schedule_id = ? AND session_id = ? AND run_id = ?",
                            tenant, id, sessionId, wedgedRunId);
                }
                return answer;
            }
        };
        AutomationScanner applyingScanner = new AutomationScanner(ledger,
                applying, settings, clock::get, "scanner-a");
        fake.crashedRuns.add(wedgedRunId);
        clock.set(T0 + 3 * MINUTE + 1_000);
        assertThat(applyingScanner.tick(clock.get())).isEqualTo(0);
        JdbcAutomationLedgerStore.OccurrenceRow skipped = ledger.findOccurrence(
                tenant, id, "schedule:2026-06-01T10:03:00Z").orElseThrow();
        assertThat(skipped.outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_SKIPPED);
        assertThat(skipped.reason()).isEqualTo(AutomationScanner.REASON_OVERLAP);
        assertThat(fake.firedOccurrences()).containsExactly(wedged);
    }

    @Test
    void anUnansweredReconcileKeepsTheRefusalAndTheNextSlotRetries() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        // The reconcile's own answer is lost: the refusal it stood behind
        // is the accurate record — the decision is skipped, never deferred
        // into unknown nor fired on a guess.
        // 照合の応答自体を失ったなら、その前の拒否が確実な記録となる。判定はスキップとし、延期を重ねて
        // unknown にしたり推測で実行したりしない。
        fake.failNextReconcile = AutomationHarnessFake.refusal(503,
                "automation_operation_failed");
        fake.crashedRuns.add(AutomationLedgerStore.automationRunId(
                automation.id(), "schedule:2026-06-01T10:01:00Z"));
        clock.set(T0 + 2 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        JdbcAutomationLedgerStore.OccurrenceRow skipped = ledger.findOccurrence(
                tenant, automation.id(), "schedule:2026-06-01T10:02:00Z")
                .orElseThrow();
        assertThat(skipped.outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_SKIPPED);
        assertThat(skipped.reason()).isEqualTo(AutomationScanner.REASON_OVERLAP);
        // The re-drive repairs the run the fault swallowed, and clears the
        // slot that asked.
        // 再実行によって障害で記録を失った実行を修復し、照合を依頼したスロットも処理できるようにする。
        fake.crashedRuns.add(AutomationLedgerStore.automationRunId(
                automation.id(), "schedule:2026-06-01T10:01:00Z"));
        clock.set(T0 + 3 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(fake.firedOccurrences()).containsExactly(
                "schedule:2026-06-01T10:01:00Z",
                "schedule:2026-06-01T10:03:00Z");
    }

    @Test
    void aRetiredDefinitionRefreshRetiresOnTheReconcileRefusalNotSkippedForever() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        // The chain ended at the journal while the mirror still arms: each
        // later reconcile meets its not-found — refresh-retire the mirror
        // and record the accurate reason instead of skipped-overlap for
        // every slot after it.
        // ジャーナルでは一連の処理が終了していても、反映行では有効なままの場合がある。以後の照合は未検出
        // となるので、後続スロットすべてを重複によるスキップにせず、反映行を更新して退役させ、実際の理由
        // を記録する。
        fake.failNextReconcile = AutomationHarnessFake.refusal(404,
                "automation_not_found");
        clock.set(T0 + 2 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        JdbcAutomationLedgerStore.OccurrenceRow skipped = ledger.findOccurrence(
                tenant, automation.id(), "schedule:2026-06-01T10:02:00Z")
                .orElseThrow();
        assertThat(skipped.outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_SKIPPED);
        assertThat(skipped.reason())
                .isEqualTo(AutomationScanner.REASON_DEFINITION_RETIRED);
        JdbcAutomationLedgerStore.ScheduleRow mirror = ledger.findSchedule(tenant,
                automation.id()).orElseThrow();
        assertThat(mirror.state())
                .isEqualTo(JdbcAutomationLedgerStore.STATE_RETIRED);
        clock.set(T0 + 3 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(fake.operations.stream()
                .filter(operation -> "reconcile_run"
                        .equals(operation.get("kind")))).hasSize(1);
    }

    @Test
    void aSessionNotFoundReconcileOnAnActiveSessionKeepsTheRefusalAndTheMirror() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        // A pool member that drained and released the Session answers
        // not-found while the Store still holds it ACTIVE (#15795): that is
        // an unanswered reconcile, so the refusal stands, the mirror stays
        // live and the next due slot asks again.
        // プールのメンバーがセッションをドレインして解放した後、ストアではまだ ACTIVE のために未検出を
        // 返す場合（#15795）、照合は未応答として扱う。拒否と有効な反映行を維持し、次の予定スロットで再度
        // 問い合わせる。
        fake.failNextReconcile = AutomationHarnessFake.refusal(404,
                "hosted_session_not_found");
        clock.set(T0 + 2 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        JdbcAutomationLedgerStore.OccurrenceRow skipped = ledger.findOccurrence(
                tenant, automation.id(), "schedule:2026-06-01T10:02:00Z")
                .orElseThrow();
        assertThat(skipped.outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_SKIPPED);
        assertThat(skipped.reason()).isEqualTo(AutomationScanner.REASON_OVERLAP);
        assertThat(ledger.findSchedule(tenant, automation.id()).orElseThrow()
                .state()).isEqualTo(JdbcAutomationLedgerStore.STATE_LIVE);
        fake.crashedRuns.add(AutomationLedgerStore.automationRunId(
                automation.id(), "schedule:2026-06-01T10:01:00Z"));
        clock.set(T0 + 3 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(fake.firedOccurrences()).containsExactly(
                "schedule:2026-06-01T10:01:00Z",
                "schedule:2026-06-01T10:03:00Z");
    }

    @Test
    void aSessionNotFoundReconcileTheStoreConfirmsRefreshRetiresTheMirror() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        // The Session closes after admission read it ACTIVE: the Store now
        // confirms the reconcile's not-found, and the mirror retires.
        // 受付時には ACTIVE だったセッションがその後クローズする。今回はストアでも照合の未検出を確認
        // でき、反映行を退役させる。
        fake.beforeReconcile = () -> jdbc.update("UPDATE ma_session SET"
                + " status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?",
                tenant, sessionId);
        fake.failNextReconcile = AutomationHarnessFake.refusal(404,
                "hosted_session_not_found");
        clock.set(T0 + 2 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        JdbcAutomationLedgerStore.OccurrenceRow skipped = ledger.findOccurrence(
                tenant, automation.id(), "schedule:2026-06-01T10:02:00Z")
                .orElseThrow();
        assertThat(skipped.outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_SKIPPED);
        assertThat(skipped.reason())
                .isEqualTo(AutomationScanner.REASON_DEFINITION_RETIRED);
        assertThat(ledger.findSchedule(tenant, automation.id()).orElseThrow()
                .state()).isEqualTo(JdbcAutomationLedgerStore.STATE_RETIRED);
    }

    @Test
    void anOpenTurnBlocksFiresWithoutAskingForAReconcile() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        // The overlap a waiting Turn makes is its own lane with its own
        // takeover: no reconcile goes out for it.
        // 待機中のターンによる重複は独自の引き継ぎ手順を持つ別経路で扱うため、照合は送らない。
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id,"
                        + " turn_id, prompt_id, input_json, payload_digest,"
                        + " status, gmt_create, gmt_modified, completed_at)"
                        + " VALUES (?, ?, 'turn-open-reconcile',"
                        + " 'prompt-open-reconcile', '[]', 'digest', 'RUNNING',"
                        + " 1000, 1000, NULL)",
                tenant, sessionId);
        clock.set(T0 + 2 * MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        JdbcAutomationLedgerStore.OccurrenceRow skipped = ledger.findOccurrence(
                tenant, automation.id(), "schedule:2026-06-01T10:02:00Z")
                .orElseThrow();
        assertThat(skipped.outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_SKIPPED);
        assertThat(skipped.reason()).isEqualTo(AutomationScanner.REASON_OVERLAP);
        assertThat(fake.operations.stream()).noneMatch(
                operation -> "reconcile_run".equals(operation.get("kind")));
        jdbc.update("DELETE FROM ma_turn WHERE tenant_id = ?"
                + " AND turn_id = ?", tenant, "turn-open-reconcile");
    }

    @Test
    void aSessionNotFoundFireOnAnActiveSessionDefersAndKeepsTheMirror() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        // A pool member that drained and released the Session answers
        // not-found while the Store still holds it ACTIVE (#15795): the
        // claim waits for a Harness that holds the Session, and the mirror
        // stays live instead of retiring for good.
        // セッションをドレインして解放したプールメンバーが未検出を返しても、ストアではまだ ACTIVE
        // の場合がある（#15795）。処理権はセッションを保持する Harness を待ち、反映行を永久に退役させず
        // 有効に保つ。
        fake.failNextFire = AutomationHarnessFake.refusal(404,
                "hosted_session_not_found");
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(outcomes(automation.id()))
                .containsOnlyKeys(JdbcAutomationLedgerStore.OUTCOME_FIRING);
        assertThat(ledger.findSchedule(tenant, automation.id()).orElseThrow()
                .state()).isEqualTo(JdbcAutomationLedgerStore.STATE_LIVE);
        clock.set(T0 + MINUTE + 11_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(outcomes(automation.id()))
                .containsOnlyKeys(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(fake.firedOccurrences()).containsExactly(
                "schedule:2026-06-01T10:01:00Z",
                "schedule:2026-06-01T10:01:00Z");
    }

    @ParameterizedTest
    @ValueSource(strings = {"CLOSED", "DELETED"})
    void aSessionNotFoundFireTheStoreConfirmsRetiresTheDefinition(String status) {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        fake.failNextFire = new HarnessFailure("answer lost");
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        // The Session ended while the claim waited: the Store confirms the
        // re-drive's not-found, so the mirror retires now rather than the
        // claim riding the backoff out to unknown.
        // 処理権が待機している間にセッションが終了し、再実行時の未検出をストアでも確認できる。
        // この時点で反映行を退役させ、バックオフを繰り返して unknown になるのを待たない。
        jdbc.update("UPDATE ma_session SET status = ? WHERE tenant_id = ?"
                + " AND session_id = ?", status, tenant, sessionId);
        fake.failNextFire = AutomationHarnessFake.refusal(404,
                "hosted_session_not_found");
        clock.set(T0 + MINUTE + 11_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        JdbcAutomationLedgerStore.OccurrenceRow settled = ledger.findOccurrence(
                tenant, automation.id(), "schedule:2026-06-01T10:01:00Z")
                .orElseThrow();
        assertThat(settled.outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_SKIPPED);
        assertThat(settled.reason())
                .isEqualTo(AutomationScanner.REASON_DEFINITION_RETIRED);
        assertThat(ledger.findSchedule(tenant, automation.id()).orElseThrow()
                .state()).isEqualTo(JdbcAutomationLedgerStore.STATE_RETIRED);
    }

    @Test
    void aTransientStoreFaultKeepsTheClaimFiringForRedrive() {
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        // A store-fault 503 from the route is infrastructure, not a
        // refusal: the claim waits the fault out instead of settling
        // skipped, which no redrive would ever revisit.
        // ルートが返すストア障害の 503 は基盤の障害であり、要求の拒否ではない。処理権は障害が解消するの
        // を待つ。スキップで確定してしまうと再実行で見直されない。
        fake.failNextFire = AutomationHarnessFake.refusal(503,
                "automation_operation_failed");
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        assertThat(outcomes(automation.id()))
                .containsOnlyKeys(JdbcAutomationLedgerStore.OUTCOME_FIRING);
        clock.set(T0 + MINUTE + 11_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        assertThat(outcomes(automation.id()))
                .containsOnlyKeys(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(fake.firedOccurrences()).containsExactly(
                "schedule:2026-06-01T10:01:00Z",
                "schedule:2026-06-01T10:01:00Z");
    }

    @Test
    void aCrossKindRetryAfterTheCommandRowWasLostConflicts() {
        String key = "key-" + UUID.randomUUID();
        PublicAutomation automation = service.create(tenant, ACTOR, key,
                new AutomationDefinitionRequest(sessionId, "Goal",
                        "0 2 * * *", "UTC", "Run it.", null, "skip", "none",
                        null, true)).body();
        // The crash window the funnel's journal closes: the control plane
        // lost its command row after the Harness committed the create.
        // 処理経路のジャーナルが補うクラッシュ時の空白。Harness は作成をコミットしたが、
        // コントロールプレーンのコマンド行は失われた。
        jdbc.update("DELETE FROM ma_request_receipt"
                + " WHERE namespace='AUTOMATION' AND tenant_id = ? AND idempotency_key = ?", tenant, key);
        assertThatThrownBy(
                () -> service.retire(tenant, ACTOR, automation.id(), key))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("automation_operation_conflict");
                });
        ScheduleRow mirror = ledger.findSchedule(tenant, automation.id())
                .orElseThrow();
        assertThat(mirror.state()).isEqualTo(JdbcAutomationLedgerStore.STATE_LIVE);
        assertThat(mirror.definitionRevision()).isEqualTo(1L);
    }

    @Test
    void aCrossSessionCreateReusingTheKeyConflictsAfterTheCommandRowWasLost() {
        String key = "key-" + UUID.randomUUID();
        PublicAutomation first = service.create(tenant, ACTOR, key,
                new AutomationDefinitionRequest(sessionId, "Goal",
                        "0 2 * * *", "UTC", "Run it.", null, "skip", "none",
                        null, true)).body();
        String otherSession = sessions.createWorkspaceSession(tenant, ACTOR,
                "create-" + UUID.randomUUID(), "qwen-code", null, "Other",
                Map.of(), List.of(), new WorkspaceSelection(WORKSPACE, "."))
                .sessionId();
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant,
                otherSession);
        // The crash window: the command row is gone while the durable
        // mirror still proves the identity landed — on the first Session.
        // クラッシュ時にコマンド行がなくても、最初のセッションにその識別情報が届いたことは永続化された
        // 反映行から分かる。
        jdbc.update("DELETE FROM ma_request_receipt"
                + " WHERE namespace='AUTOMATION' AND tenant_id = ? AND idempotency_key = ?", tenant, key);
        assertThatThrownBy(() -> service.create(tenant, ACTOR, key,
                new AutomationDefinitionRequest(otherSession, "Goal 2",
                        "15 3 * * *", "UTC", "Run that.", null, "skip", "none",
                        null, true)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("automation_operation_conflict");
                });
        // Nothing relayed to the other Session's Harness, and the mirror
        // still names the first Session — no shadowed second definition.
        // 別セッションの Harness には何も中継されず、反映行は引き続き最初のセッションを示す。
        // 2 つ目の定義が裏で上書きすることはない。
        assertThat(fake.scheduleOf(otherSession, first.id())).isNull();
        ScheduleRow mirror = ledger.findSchedule(tenant, first.id())
                .orElseThrow();
        assertThat(mirror.sessionId()).isEqualTo(sessionId);
    }

    @Test
    void aLostAnswerCreateStillBindsTheKeySoAnotherRequestConflicts() {
        String keyA = "lost-" + UUID.randomUUID();
        String scheduleId = ManagedAutomationService.scheduleIdFor(tenant,
                keyA);
        AutomationDefinitionRequest requestA = new AutomationDefinitionRequest(
                sessionId, "Goal", "0 2 * * *", "UTC", "Run it.", null, null,
                null, null, null);
        // The post-commit answer is lost; the request claim and definition
        // projection are durable while the response receipt is unsettled.
        // コミット後の応答を失っても、要求の処理権と定義の投影は永続化されている。応答の受領記録は未確定
        // である。
        fake.failAfterNextDefineCommit = new HarnessFailure("connection lost");
        assertThatThrownBy(() -> service.create(tenant, ACTOR, keyA, requestA))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("automation_operation_unknown"));
        assertThat(ledger.findSchedule(tenant, scheduleId)).isPresent();
        assertThat(fake.scheduleOf(sessionId, scheduleId)).isNotNull();
        // A different request under the same key meets the claim, not a
        // second commit — whatever Session it names.
        // 同じキーで異なる要求が届けば、どのセッションを指していても既存の処理権に基づいて判定し、2
        // 回目のコミットは行わない。
        String otherSession = sessions.createWorkspaceSession(tenant, ACTOR,
                "create-" + UUID.randomUUID(), "qwen-code", null, "Other",
                Map.of(), List.of(), new WorkspaceSelection(WORKSPACE, "."))
                .sessionId();
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant,
                otherSession);
        assertThatThrownBy(() -> service.create(tenant, ACTOR, keyA,
                new AutomationDefinitionRequest(otherSession, "Goal 2",
                        "15 3 * * *", "UTC", "Run that.", null, null, null,
                        null, null)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("idempotency_conflict");
                });
        assertThat(fake.scheduleOf(otherSession, scheduleId)).isNull();
        // The request that owns the claim redrives: the Harness replays
        // its committed revision, the mirror and the answer follow.
        // 処理権を所有する要求が再実行すると、Harness はコミット済みのリビジョンを再生し、それが反映行と
        // 応答にも適用される。
        var retried = service.create(tenant, ACTOR, keyA, requestA);
        assertThat(retried.replayed()).isTrue();
        assertThat(retried.body().id()).isEqualTo(scheduleId);
        assertThat(ledger.findSchedule(tenant, scheduleId).orElseThrow()
                .sessionId()).isEqualTo(sessionId);
        assertThat(ledger.findCommand(tenant, keyA).orElseThrow().resultJson())
                .isNotEmpty();
    }

    @Test
    void aConcurrentClaimUnderTheSameKeyConflictsBeforeAnySideEffect() {
        String key = "race-" + UUID.randomUUID();
        String scheduleId = ManagedAutomationService.scheduleIdFor(tenant,
                key);
        // A foreign request's claim already holds the key mid-flight:
        // this one never reaches the Harness and mirrors nothing.
        // 別要求の処理権が進行中で同じキーを保持している場合、この要求は Harness まで到達せず、
        // 何も反映しない。
        ledger.claimCommand(sessionId, new JdbcAutomationLedgerStore.CommandRow(tenant, key,
                ACTOR, "deadbeef", scheduleId, ""), clock.get());
        assertThatThrownBy(() -> service.create(tenant, ACTOR, key,
                new AutomationDefinitionRequest(sessionId, "Goal",
                        "0 2 * * *", "UTC", "Run it.", null, null, null, null,
                        null)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("idempotency_conflict");
                });
        assertThat(fake.operations).noneMatch(operation -> "define_schedule"
                .equals(operation.get("kind")));
        assertThat(ledger.findSchedule(tenant, scheduleId)).isEmpty();
    }

    @Test
    void anOwnersSettleIsGuardedAtIdentityAndCompletion() {
        String key = "claim-" + UUID.randomUUID();
        String scheduleId = ManagedAutomationService.scheduleIdFor(tenant,
                key);
        ledger.claimCommand(sessionId, new JdbcAutomationLedgerStore.CommandRow(tenant, key,
                ACTOR, "digest-c", scheduleId, ""), clock.get());
        assertThat(ledger.settleCommand(tenant, key, "digest-c", ACTOR,
                "{\"id\":\"" + scheduleId + "\"}")).isTrue();
        // A late different request writes nothing into this row, and the
        // completed result itself is frozen.
        // 遅れて来た異なる要求はこの行に何も書き込まず、完了済みの結果も固定されたままである。
        assertThat(ledger.settleCommand(tenant, key, "digest-u", ACTOR,
                "{\"id\":\"other\"}")).isFalse();
        assertThat(ledger.settleCommand(tenant, key, "digest-c", ACTOR,
                "{\"id\":\"again\"}")).isFalse();
        assertThat(ledger.findCommand(tenant, key).orElseThrow().resultJson())
                .contains(scheduleId)
                .doesNotContain("other");
    }

    @Test
    void aGateTheHarnessRefusesReleasesTheClaimSoAFixedRetrySucceeds() {
        // The server's own checks accept `sleep 5 &`; the Harness's shell
        // checks refuse it before committing, so the key goes back.
        String key = "gate-" + UUID.randomUUID();
        assertThatThrownBy(() -> service.create(tenant, ACTOR, key,
                new AutomationDefinitionRequest(sessionId, "Goal", "* * * * *",
                        "UTC", "Run it.", null, "skip", "none", null, true,
                        TextNode.valueOf("sleep 5 &"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(400);
                    assertThat(error.getCode()).isEqualTo("automation_gate_invalid");
                });
        assertThat(ledger.findCommand(tenant, key)).isEmpty();
        PublicAutomation fixed = service.create(tenant, ACTOR, key,
                new AutomationDefinitionRequest(sessionId, "Goal", "* * * * *",
                        "UTC", "Run it.", null, "skip", "none", null, true,
                        TextNode.valueOf("./probe.sh"))).body();
        assertThat(fixed.gate()).isEqualTo("./probe.sh");
    }

    @Test
    void aGateTheSessionCannotRunReleasesTheClaim() {
        // No Shell, or a pinned Hook catalog: the Harness refuses before it
        // commits, so the key goes back for a retry without the gate.
        // Shell がない場合や Hook カタログを固定している場合、Harness はコミット前に拒否する。
        // キーが返却され、ゲートを外して再試行できる。
        String key = "unsupported-" + UUID.randomUUID();
        fake.gateUnsupported = true;
        try {
            assertThatThrownBy(() -> service.create(tenant, ACTOR, key,
                    new AutomationDefinitionRequest(sessionId, "Goal",
                            "* * * * *", "UTC", "Run it.", null, "skip", "none",
                            null, true, TextNode.valueOf("./probe.sh"))))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> {
                                assertThat(error.getStatus())
                                        .isEqualTo(HttpStatus.CONFLICT.value());
                                assertThat(error.getCode()).isEqualTo(
                                        "automation_gate_unsupported");
                            });
            assertThat(ledger.findCommand(tenant, key)).isEmpty();
            PublicAutomation ungated = service.create(tenant, ACTOR, key,
                    new AutomationDefinitionRequest(sessionId, "Goal",
                            "* * * * *", "UTC", "Run it.", null, "skip", "none",
                            null, true)).body();
            assertThat(ungated.gate()).isNull();
        } finally {
            fake.gateUnsupported = false;
        }
    }

    @Test
    void aDefinitiveRefusalReleasesTheClaimSoAFixedRetrySucceeds() {
        String key = "fix-" + UUID.randomUUID();
        // The mode gate refuses per_run: a definitive 4xx, nothing
        // committed on the Harness.
        // モードの判定で per_run を拒否する。確定的な 4xx で、Harness には何もコミットされていない。
        assertThatThrownBy(() -> service.create(tenant, ACTOR, key,
                new AutomationDefinitionRequest(sessionId, "Goal",
                        "0 2 * * *", "UTC", "Run it.", "per_run", null, null,
                        null, true)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("automation_mode_disabled");
                });
        // The refusal committed nothing, so the claim went back: the key
        // is the caller's again, not a conflict against its own request.
        // 拒否では何もコミットされなかったので、処理権を返却する。キーは呼び出し元が再利用でき、
        // 自身の要求との競合にならない。
        assertThat(ledger.findCommand(tenant, key)).isEmpty();
        var fixed = service.create(tenant, ACTOR, key,
                new AutomationDefinitionRequest(sessionId, "Goal",
                        "0 2 * * *", "UTC", "Run it.", null, null, null, null,
                        true));
        assertThat(fixed.replayed()).isFalse();
        assertThat(fixed.body().id())
                .isEqualTo(ManagedAutomationService.scheduleIdFor(tenant,
                        key));
    }

    @Test
    void aProoflessRefusalKeepsTheClaimAndBlocksAnotherRequest() {
        String key = "read-" + UUID.randomUUID();
        String scheduleId = ManagedAutomationService.scheduleIdFor(tenant,
                key);
        AutomationDefinitionRequest requestA = new AutomationDefinitionRequest(
                sessionId, "Goal", "0 2 * * *", "UTC", "Run it.", null, null,
                null, null, null);
        // invalid_automation_operation is also the code a broken read of
        // committed data produces: it proves nothing about the operation,
        // so the claim must outlive it.
        // invalid_automation_operation はコミット済みデータの読み取りに失敗した場合にも返るコードで、
        // 操作の成否は確定できない。したがって、この応答後も処理権を維持する必要がある。
        fake.failNextMutation = AutomationHarnessFake.refusal(400,
                "invalid_automation_operation");
        assertThatThrownBy(() -> service.create(tenant, ACTOR, key, requestA))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus())
                            .isEqualTo(HttpStatus.BAD_REQUEST.value());
                    assertThat(error.getCode())
                            .isEqualTo("invalid_automation_operation");
                });
        assertThat(ledger.findCommand(tenant, key).orElseThrow().resultJson())
                .isEmpty();
        // Another request under the key meets the binding, not a relay.
        // 同じキーで別の要求が届くと既存の関連付けによって判定され、リレーには進まない。
        String otherSession = sessions.createWorkspaceSession(tenant, ACTOR,
                "create-" + UUID.randomUUID(), "qwen-code", null, "Other",
                Map.of(), List.of(), new WorkspaceSelection(WORKSPACE, "."))
                .sessionId();
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant,
                otherSession);
        assertThatThrownBy(() -> service.create(tenant, ACTOR, key,
                new AutomationDefinitionRequest(otherSession, "Goal 2",
                        "15 3 * * *", "UTC", "Run that.", null, null, null,
                        null, null)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("idempotency_conflict");
                });
        assertThat(fake.scheduleOf(otherSession, scheduleId)).isNull();
        // The claim's owner re-drives: this time the relay commits, and
        // the claim settles its own answer.
        // 処理権の所有者が再実行する。今回はリレーがコミットし、その応答で自身の処理権を確定する。
        var retried = service.create(tenant, ACTOR, key, requestA);
        assertThat(retried.replayed()).isFalse();
        assertThat(retried.body().id()).isEqualTo(scheduleId);
        assertThat(ledger.findCommand(tenant, key).orElseThrow().resultJson())
                .isNotEmpty();
        assertThat(ledger.findSchedule(tenant, scheduleId).orElseThrow()
                .sessionId()).isEqualTo(sessionId);
    }

    @Test
    void anAttachConflictKeepsTheClaimAndBlocksAnotherRequest() {
        String key = "busy-" + UUID.randomUUID();
        String scheduleId = ManagedAutomationService.scheduleIdFor(tenant,
                key);
        AutomationDefinitionRequest requestA = new AutomationDefinitionRequest(
                sessionId, "Goal", "0 2 * * *", "UTC", "Run it.", null, null,
                null, null, null);
        // A re-attach that found the Session running a Turn proves nothing
        // about whether the mutation landed — the claim must outlive it.
        // 再接続時にセッションがターンを実行中でも、更新が成立したかどうかは分からない。
        // この後も処理権を維持する必要がある。
        fake.failNextMutation = AutomationHarnessFake.refusal(409,
                "hosted_session_already_attached");
        assertThatThrownBy(() -> service.create(tenant, ACTOR, key, requestA))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("hosted_session_already_attached");
                });
        assertThat(ledger.findCommand(tenant, key).orElseThrow().resultJson())
                .isEmpty();
        String otherSession = sessions.createWorkspaceSession(tenant, ACTOR,
                "create-" + UUID.randomUUID(), "qwen-code", null, "Other",
                Map.of(), List.of(), new WorkspaceSelection(WORKSPACE, "."))
                .sessionId();
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant,
                otherSession);
        assertThatThrownBy(() -> service.create(tenant, ACTOR, key,
                new AutomationDefinitionRequest(otherSession, "Goal 2",
                        "15 3 * * *", "UTC", "Run that.", null, null, null,
                        null, null)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("idempotency_conflict");
                });
        assertThat(fake.scheduleOf(otherSession, scheduleId)).isNull();
        var retried = service.create(tenant, ACTOR, key, requestA);
        assertThat(retried.replayed()).isFalse();
        assertThat(retried.body().id()).isEqualTo(scheduleId);
        assertThat(ledger.findCommand(tenant, key).orElseThrow().resultJson())
                .isNotEmpty();
        assertThat(ledger.findSchedule(tenant, scheduleId).orElseThrow()
                .sessionId()).isEqualTo(sessionId);
    }

    @Test
    void aQuotaRefusalKeepsTheClaimSharedWithItsSiblings() {
        String key = "full-" + UUID.randomUUID();
        String scheduleId = ManagedAutomationService.scheduleIdFor(tenant,
                key);
        AutomationDefinitionRequest requestA = new AutomationDefinitionRequest(
                sessionId, "Goal", "0 2 * * *", "UTC", "Run it.", null, null,
                null, null, null);
        // Capacity is another attempt's state: a quota refusal of this
        // attempt can never dissolve the key's binding.
        // 容量はほかの試行に左右される。この試行がクォータで拒否されても、キーのバインディングを解除して
        // はならない。
        fake.failNextMutation = AutomationHarnessFake.refusal(409,
                "automation_count_limit");
        assertThatThrownBy(() -> service.create(tenant, ACTOR, key, requestA))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("automation_count_limit"));
        assertThat(ledger.findCommand(tenant, key).orElseThrow().resultJson())
                .isEmpty();
        String otherSession = sessions.createWorkspaceSession(tenant, ACTOR,
                "create-" + UUID.randomUUID(), "qwen-code", null, "Other",
                Map.of(), List.of(), new WorkspaceSelection(WORKSPACE, "."))
                .sessionId();
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant,
                otherSession);
        assertThatThrownBy(() -> service.create(tenant, ACTOR, key,
                new AutomationDefinitionRequest(otherSession, "Goal 2",
                        "15 3 * * *", "UTC", "Run that.", null, null, null,
                        null, null)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("idempotency_conflict");
                });
        assertThat(fake.scheduleOf(otherSession, scheduleId)).isNull();
        // The sibling attempt after capacity freed commits against the
        // same claim and settles it with its own answer.
        // 容量が空いた後の並行試行が同じ処理権でコミットし、自身の応答で確定する。
        var retried = service.create(tenant, ACTOR, key, requestA);
        assertThat(retried.replayed()).isFalse();
        assertThat(retried.body().id()).isEqualTo(scheduleId);
        assertThat(ledger.findCommand(tenant, key).orElseThrow().resultJson())
                .isNotEmpty();
        assertThat(ledger.findSchedule(tenant, scheduleId).orElseThrow()
                .sessionId()).isEqualTo(sessionId);
    }

    @Test
    void aManualRunsDefinitiveRefusalAnswers409AndItsRetryTheDecision() {
        PublicAutomation automation = define("0 2 * * *", "allow", "none",
                null, true);
        fake.failNextFire = AutomationHarnessFake.refusal(409,
                "automation_mode_disabled");
        assertThatThrownBy(
                () -> service.run(tenant, ACTOR, automation.id(), "manual-def"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("automation_run_skipped");
                    assertThat(error.getMessage())
                            .contains("automation_mode_disabled");
                });
        // The same key is answered the recorded decision, without a second
        // fire — the refusal was obtained, not lost.
        // 同じキーには記録済みの判定を返し、2 回目の実行は行わない。拒否応答は失われず実際に取得できてい
        // たためである。
        var asked = service.run(tenant, ACTOR, automation.id(), "manual-def");
        assertThat(asked.replayed()).isTrue();
        assertThat(asked.body().outcome()).isEqualTo("skipped");
        assertThat(asked.body().reason()).isEqualTo("automation_mode_disabled");
        assertThat(fake.fires()).isEqualTo(1);
    }

    @Test
    void anUpdatesKeyUsedWithAnotherSessionIdConflicts() {
        PublicAutomation automation = define("0 2 * * *", "skip", "none",
                null, true);
        String key = "usid-" + UUID.randomUUID();
        AutomationDefinitionRequest first = new AutomationDefinitionRequest(
                sessionId, null, "30 3 * * *", null, null, null, null, null,
                null, null);
        var revised = service.update(tenant, ACTOR, automation.id(), key,
                first);
        assertThat(revised.body().definitionRevision()).isEqualTo(2);
        // The same replay lands when the body names the same Session.
        // 本文が同じセッションを指定している場合も同じ再生結果を返す。
        assertThat(service.update(tenant, ACTOR, automation.id(), key, first)
                .replayed()).isTrue();
        // The same key used with another session_id is not that body.
        // 同じキーでも session_id が異なれば同じ本文ではない。
        AutomationDefinitionRequest moved = new AutomationDefinitionRequest(
                "other-session", null, "30 3 * * *", null, null, null, null,
                null, null, null);
        assertThatThrownBy(
                () -> service.update(tenant, ACTOR, automation.id(), key,
                        moved))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("idempotency_conflict");
                });
    }

    @Test
    void aUnicodeDigitCronIsRefusedTheContractWay() {
        AutomationDefinitionRequest unicode = new AutomationDefinitionRequest(
                sessionId, "Goal", "٣ * * * *", "UTC", "Run it.", null,
                null, null, null, null);
        assertThatThrownBy(() -> service.create(tenant, ACTOR,
                "key-" + UUID.randomUUID(), unicode))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus())
                            .isEqualTo(HttpStatus.BAD_REQUEST.value());
                    assertThat(error.getCode())
                            .isEqualTo("invalid_automation");
                });
        assertThat(fake.operations).isEmpty();
    }

    @Test
    void enablementStaysExplicitAtEveryGate() {
        // The scanner's own gate: disabled, a tick does nothing at all.
        // スキャナー自身の有効化判定。無効時のティックは何も行わない。
        define("* * * * *", "allow", "none", null, true);
        String automationId = ledger.listReadableSchedules(tenant, ACTOR, null,
                1).rows().getFirst().scheduleId();
        settings.setEnabled(false);
        clock.set(T0 + MINUTE + 1_000);
        scanner.scan();
        assertThat(fake.fires()).isZero();
        assertThat(ledger.findSchedule(tenant, automationId).orElseThrow()
                .watermarkSlot()).isNull();
        // The mutation gate refuses writes while disabled.
        // 変更操作のガードは無効時の書き込みを拒否する。
        AutomationDefinitionRequest body = new AutomationDefinitionRequest(
                sessionId, "Goal", "0 2 * * *", "UTC", "Run it.", null, null,
                null, null, null);
        assertThatThrownBy(() -> service.create(tenant, ACTOR,
                "key-" + UUID.randomUUID(), body))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("automation_unavailable");
                });
        settings.setEnabled(true);
        // And the Session store arm is its own gate.
        // セッションストア側にも独立した有効化判定がある。
        var offStore = new ManagedAutomationService(ledger, agentStore,
                workspaces, connector, scanner, digests, mapper, settings,
                false, clock::get);
        assertThatThrownBy(() -> offStore.create(tenant, ACTOR,
                "key-" + UUID.randomUUID(), body))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("automation_unavailable");
                });
    }

    @Test
    void aFireReDrivenAfterTheDefinitionRetiredAnswersTheCommittedRun() {
        PublicAutomation automation = define("* * * * *", "allow", "none",
                null, true);
        fake.failAfterNextFireCommit = new HarnessFailure("connection lost");
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(0);
        // The claim committed at the Harness, its answer lost; the
        // definition retires meanwhile: the re-drive meets the committed
        // run, replayed, never a retired refusal.
        // Harness は処理権の要求をコミットしたが応答を失い、その間に定義が退役した。再実行はコミット済み
        // の実行を再生し、退役を理由に拒否しない。
        service.retire(tenant, ACTOR, automation.id(),
                "key-" + UUID.randomUUID());
        clock.addAndGet(11_000);
        assertThat(scanner.tick(clock.get())).isEqualTo(1);
        JdbcAutomationLedgerStore.OccurrenceRow row = ledger.findOccurrence(
                tenant, automation.id(), "schedule:2026-06-01T10:01:00Z")
                .orElseThrow();
        assertThat(row.outcome()).isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(fake.fires()).isEqualTo(2);
    }

    @Test
    void firesDueTogetherSettleAcrossTheRowPool() {
        // #15418: three slow fires due on the same minute must overlap each
        // other on one node's scanner instead of queueing behind the tick's
        // single thread. The latch only opens once every fire is in flight,
        // so a pool that ever lets fewer than three probes run at once
        // deadlocks this test until its timeout fails it.
        // #15418。同じ分に予定された遅い実行 3 件は、1 つのノードのスキャナーで並行して動く必要がある。
        // ティックの単一スレッドの後ろに並べてはならない。3 件すべてが実行中になるまでラッチが開かない
        // ため、同時に 3 つのプローブを動かせないプールではテストがタイムアウトで失敗する。
        PublicAutomation firstAutomation = define("* * * * *", "allow",
                "none", null, true);
        PublicAutomation secondAutomation = define("* * * * *", "allow",
                "none", null, true);
        PublicAutomation thirdAutomation = define("* * * * *", "allow",
                "none", null, true);
        CountDownLatch arrived = new CountDownLatch(3);
        AtomicInteger inFlight = new AtomicInteger();
        AtomicInteger peak = new AtomicInteger();
        HookedConnector hooked = new HookedConnector(fake);
        hooked.onFire = body -> {
            int now = inFlight.incrementAndGet();
            peak.accumulateAndGet(now, Math::max);
            try {
                arrived.countDown();
                awaitLatch(arrived);
            } finally {
                inFlight.decrementAndGet();
            }
        };
        ThreadPoolTaskExecutor rows = rowPool(3);
        try {
            AutomationScanner pooled = new AutomationScanner(ledger, hooked,
                    settings, clock::get, "scanner-pool",
                    rows.getThreadPoolExecutor());
            clock.set(T0 + MINUTE + 1_000);
            assertThat(pooled.tick(clock.get())).isEqualTo(3);
            assertThat(peak.get()).isEqualTo(3);
        } finally {
            rows.destroy();
        }
        String slot = "schedule:2026-06-01T10:01:00Z";
        assertThat(occurrence(firstAutomation.id(), slot).outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(occurrence(secondAutomation.id(), slot).outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(occurrence(thirdAutomation.id(), slot).outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
    }

    @Test
    void theLeaseRunsFromTheClaimNotTheTick() {
        // #15418: with rows on a pool the first row's fire can run halfway
        // through the lease before the second row starts. A lease anchored
        // at the tick's start would already be (close to) expired when the
        // second claim lands; anchoring at the claim keeps it whole. The row
        // order inside the tick is the store's, so the slow fire is
        // whichever runs first.
        // #15418。行をプールで処理すると、最初の行の実行がリースの半分ほど進んでから 2 番目の行を開始
        // することがある。ティック開始時刻を基準にすると 2 番目の処理権取得時にはリースが失効して
        // いるか、失効間近となる。取得時刻を基準にすれば期間を丸ごと使える。ティック内の順序はストアが
        // 決め、先に処理する方を遅い実行にする。
        define("* * * * *", "allow", "none", null, true);
        define("* * * * *", "allow", "none", null, true);
        HookedConnector hooked = new HookedConnector(fake);
        Map<String, Long> leased = new java.util.concurrent
                .ConcurrentHashMap<>();
        AtomicInteger inFire = new AtomicInteger();
        hooked.onFire = body -> {
            String id = String.valueOf(body.get("scheduleId"));
            // The fire runs under the claim: the lease each definition
            // holds by now is anchored at its own claim, never the tick.
            // 実行は処理権を保持して行う。この時点で各定義のリースはティック開始時でなく、自身の処理権取得
            // 時を起点にする。
            leased.put(id, leaseUntilOf(id));
            if (inFire.incrementAndGet() == 1) {
                clock.addAndGet(30_000);
            }
        };
        AutomationScanner serial = new AutomationScanner(ledger, hooked,
                settings, clock::get, "scanner-slow-first");
        long t1 = T0 + MINUTE + 1_000;
        clock.set(t1);
        assertThat(serial.tick(t1)).isEqualTo(2);
        assertThat(leased.values()).containsExactlyInAnyOrder(t1 + 60_000,
                t1 + 30_000 + 60_000);
    }

    @Test
    void aHolderThatLostItsLeaseMidFireCannotSettleAndTheNewOwnerRedrives()
            throws Exception {
        // A fire's relay (up to 150 s with the Session load) can outlive
        // the row's lease. The next owner must take the row over and the
        // stale holder's settle must no-op, or one lost answer would
        // produce two Harness-side runs.
        // 実行のリレーはセッション読み込みを含めて最大 150 秒かかり、行のリースより長引くことがある。
        // 次の所有者が行を引き継げるようにし、古い保持者の確定は何もしない。そうしないと応答喪失 1
        // 件から Harness 側に 2 つの実行が生まれる。
        PublicAutomation automation = define("* * * * *", "allow", "none",
                null, true);
        settings.setLease(Duration.ofSeconds(5));
        CountDownLatch inFire = new CountDownLatch(1);
        CountDownLatch stillFiring = new CountDownLatch(1);
        HookedConnector hooked = new HookedConnector(fake);
        hooked.onFire = body -> {
            if (automation.id().equals(body.get("scheduleId"))
                    && inFire.getCount() > 0) {
                inFire.countDown();
                awaitLatch(stillFiring);
            }
        };
        AutomationScanner stale = new AutomationScanner(ledger, hooked,
                settings, clock::get, "scanner-stale");
        long t1 = T0 + MINUTE + 1_000;
        clock.set(t1);
        Thread first = new Thread(() -> stale.tick(t1));
        first.start();
        awaitLatch(inFire);
        clock.set(t1 + 6_000);
        AutomationScanner next = new AutomationScanner(ledger, hooked,
                settings, clock::get, "scanner-next");
        assertThat(next.tick(clock.get())).isEqualTo(1);
        stillFiring.countDown();
        first.join(10_000);
        assertThat(first.isAlive()).isFalse();
        JdbcAutomationLedgerStore.OccurrenceRow row = occurrence(automation.id(),
                "schedule:2026-06-01T10:01:00Z");
        assertThat(row.outcome()).isEqualTo(JdbcAutomationLedgerStore
                .OUTCOME_FIRED);
        assertThat(row.attempts()).isEqualTo(0);
        assertThat(fake.fires()).isEqualTo(2);
        assertThat(fake.runCount(sessionId)).isEqualTo(1);
    }

    @Test
    void aBacklogDeeperThanThePoolStillCompletesWithinTheTick() {
        // More candidates than threads queue inside the executor (up to
        // 2×SCAN_LIMIT by construction), and the join leaves none of them
        // outstanding when the tick answers.
        // 候補数がスレッド数を超える分は実行器のキューに入る。構造上の上限は SCAN_LIMIT の 2 倍で、
        // ティックが応答するまでに join が全件を待ち、未完了を残さない。
        PublicAutomation firstAutomation = define("* * * * *", "allow",
                "none", null, true);
        PublicAutomation secondAutomation = define("* * * * *", "allow",
                "none", null, true);
        PublicAutomation thirdAutomation = define("* * * * *", "allow",
                "none", null, true);
        ThreadPoolTaskExecutor rows = rowPool(2);
        try {
            AutomationScanner pooled = scanner("scanner-backlog",
                    rows.getThreadPoolExecutor());
            clock.set(T0 + MINUTE + 1_000);
            // The join is what drains the backlog: the tick answers with
            // every submitted task's result, so a tick that returned after
            // submitting would answer less than three. Pool gauges are not
            // read here — the executor's counters move after a task's future
            // unparks this joiner, so any of them can lag the answer.
            // キューに積まれた作業を消化し切るのは join である。ティックは投入した全タスクの結果を返す
            // ため、投入直後に応答する実装なら 3 件に満たない。タスクの Future が join の待機を解いてから
            // 実行器のカウンターが動き、応答時点で値が遅れることがあるため、ここでプールの指標は読まない。
            assertThat(pooled.tick(clock.get())).isEqualTo(3);
        } finally {
            rows.destroy();
        }
        String slot = "schedule:2026-06-01T10:01:00Z";
        assertThat(occurrence(firstAutomation.id(), slot).outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(occurrence(secondAutomation.id(), slot).outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(occurrence(thirdAutomation.id(), slot).outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
    }

    @Test
    void twoDefinitionsSharingOneSessionBothFireWhenDueTogether() {
        // #15442 verify finding 1, accepted behavior (design §Residual
        // ceilings): two definitions on ONE Session are admitted
        // concurrently and both fire. Across definitions the admission
        // guards only on public Turns — automation fires never write
        // ma_turn rows, so neither executor shape suppresses the second
        // definition — and the runs still serialize in the Harness funnel.
        // #15442 の検証指摘 1 に対する想定動作（設計「Residual ceilings」）。同じ 1 セッションにある 2
        // 定義は並行して受理され、両方が実行される。定義間の受付が確認するのは公開ターンだけで、
        // 自動化の実行は ma_turn 行を書かない。どちらの実行器の構成でも 2 番目の定義は抑止されず、
        // 実行自体は Harness の共通経路で直列化される。
        PublicAutomation firstAutomation = define("* * * * *", "skip",
                "none", null, true);
        PublicAutomation secondAutomation = define("* * * * *", "skip",
                "none", null, true);
        ThreadPoolTaskExecutor rows = rowPool(2);
        try {
            AutomationScanner pooled = scanner("scanner-shared-session",
                    rows.getThreadPoolExecutor());
            clock.set(T0 + MINUTE + 1_000);
            assertThat(pooled.tick(clock.get())).isEqualTo(2);
        } finally {
            rows.destroy();
        }
        String slot = "schedule:2026-06-01T10:01:00Z";
        assertThat(occurrence(firstAutomation.id(), slot).outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        assertThat(occurrence(secondAutomation.id(), slot).outcome())
                .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
    }

    @Test
    void aTickJoinsEveryRowBeforeItReportsOneFailure() {
        // A row task that escapes claimed() — here, the claim write itself
        // going down — must not abort the tick: the other row runs to
        // completion BEFORE the tick reports the first failure. A direct
        // executor cannot pin this (its tasks finish during submission, so
        // a fail-fast break in the join survives), so on this real pool the
        // second row's claim is still in flight when the first one throws.
        // claimed() の外まで例外が出た行タスク（ここでは処理権の書き込み自体の失敗）がティックを中断して
        // はならない。最初の失敗を報告する前にもう一方の行を完了させる。直接実行器は投入中にタスクが完了
        // するため、join が最初の失敗で中断する実装でも見逃す。実際のプールを使い、最初の行が例外を出す
        // 時点でも 2 行目が処理権を取得中になるようにする。
        define("* * * * *", "allow", "none", null, true);
        define("* * * * *", "allow", "none", null, true);
        CountDownLatch firstFailed = new CountDownLatch(1);
        AtomicBoolean secondDone = new AtomicBoolean();
        AtomicInteger claims = new AtomicInteger();
        JdbcAutomationLedgerStore downAtFirstClaim =
                new JdbcAutomationLedgerStore(jdbc) {
                    @Override
                    public long claim(String tenantId, String scheduleId,
                            String owner, long leaseUntil, long now) {
                        if (claims.incrementAndGet() == 1) {
                            firstFailed.countDown();
                            throw new IllegalStateException(
                                    "claim store down");
                        }
                        try {
                            assertThat(firstFailed.await(10,
                                    TimeUnit.SECONDS)).isTrue();
                            // Stay in flight well past the first failure:
                            // a tick that stopped joining there reports
                            // before this claim ever lands.
                            // 最初の失敗より十分後まで処理を進行中に保つ。そこで join を切り上げるティックなら、
                            // この処理権が成立する前に応答してしまう。
                            Thread.sleep(300);
                        } catch (InterruptedException error) {
                            Thread.currentThread().interrupt();
                            throw new AssertionError(error);
                        }
                        long fence = super.claim(tenantId, scheduleId,
                                owner, leaseUntil, now);
                        if (fence >= 0) {
                            secondDone.set(true);
                        }
                        return fence;
                    }
                };
        ThreadPoolTaskExecutor rows = rowPool(1);
        try {
            AutomationScanner broken = new AutomationScanner(
                    downAtFirstClaim, connector, settings, clock::get,
                    "scanner-broken-store", rows.getThreadPoolExecutor());
            clock.set(T0 + MINUTE + 1_000);
            assertThatThrownBy(() -> broken.tick(clock.get()))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("claim store down");
            assertThat(secondDone).isTrue();
            assertThat(claims.get()).isEqualTo(2);
        } finally {
            rows.destroy();
        }
    }

    @Test
    void commonClaimFailuresProduceOneBoundedSummary() {
        for (int index = 0; index < 5; index++) {
            define("* * * * *", "allow", "none", null, true);
        }
        clock.set(T0 + MINUTE + 1_000);
        List<ScheduleRow> candidates = ledger.findArmed(clock.get(), 100);
        IllegalStateException firstFailure = new IllegalStateException(
                "claim store down");
        AtomicInteger claims = new AtomicInteger();
        JdbcAutomationLedgerStore downAtClaim = new JdbcAutomationLedgerStore(jdbc) {
            @Override
            public long claim(String tenantId, String scheduleId,
                    String owner, long leaseUntil, long now) {
                if (claims.incrementAndGet() == 1) {
                    throw firstFailure;
                }
                throw new IllegalStateException("claim store down "
                        + scheduleId);
            }
        };
        AutomationScanner broken = new AutomationScanner(downAtClaim,
                connector, settings, clock::get, "scanner-down-store");
        Logger log = (Logger) LoggerFactory.getLogger(AutomationScanner.class);
        ListAppender<ILoggingEvent> logged = new ListAppender<>();
        logged.start();
        log.addAppender(logged);
        try {
            assertThatThrownBy(() -> broken.tick(clock.get()))
                    .isSameAs(firstFailure);
            assertThat(claims.get()).isEqualTo(5);
            assertThat(logged.list).hasSize(1);
            ILoggingEvent summary = logged.list.getFirst();
            assertThat(summary.getThrowableProxy()).isNull();
            assertThat(summary.getFormattedMessage())
                    .contains("additionalObservedTaskFailures=4", "submitted=5");
            for (ScheduleRow row : candidates.subList(0, 3)) {
                assertThat(summary.getFormattedMessage())
                        .contains("tenant=" + row.tenantId(),
                                "schedule=" + row.scheduleId());
            }
            for (ScheduleRow row : candidates.subList(3, 5)) {
                assertThat(summary.getFormattedMessage())
                        .doesNotContain(row.scheduleId());
            }
        } finally {
            log.detachAppender(logged);
            logged.stop();
        }
    }

    @Test
    void aMessageLessRowFailureKeepsItsIdentityInTheSummary() {
        // The summary is the only record of an additional failure, so an
        // exception without a message must name its class rather than
        // render as "failure=null".
        // 追加の失敗を記録するのは要約だけである。例外にメッセージがなければ failure=null とせず、
        // クラス名を示す必要がある。
        define("* * * * *", "allow", "none", null, true);
        define("* * * * *", "allow", "none", null, true);
        clock.set(T0 + MINUTE + 1_000);
        AtomicInteger claims = new AtomicInteger();
        JdbcAutomationLedgerStore downAtClaim = new JdbcAutomationLedgerStore(jdbc) {
            @Override
            public long claim(String tenantId, String scheduleId,
                    String owner, long leaseUntil, long now) {
                if (claims.incrementAndGet() == 1) {
                    throw new IllegalStateException("claim store down");
                }
                throw new IllegalStateException();
            }
        };
        AutomationScanner broken = new AutomationScanner(downAtClaim,
                connector, settings, clock::get, "scanner-silent-store");
        Logger log = (Logger) LoggerFactory.getLogger(AutomationScanner.class);
        ListAppender<ILoggingEvent> logged = new ListAppender<>();
        logged.start();
        log.addAppender(logged);
        try {
            assertThatThrownBy(() -> broken.tick(clock.get()))
                    .hasMessage("claim store down");
            assertThat(logged.list).hasSize(1);
            String summary = logged.list.getFirst().getFormattedMessage();
            assertThat(summary).contains("failure="
                    + IllegalStateException.class.getName());
            assertThat(summary).doesNotContain("failure=null");
        } finally {
            log.detachAppender(logged);
            logged.stop();
        }
    }

    @Test
    void theScannerWorksRowsOnItsOwnBoundedPool() {
        ThreadPoolTaskExecutor executor = applicationContext.getBean(
                "automationScannerExecutor", ThreadPoolTaskExecutor.class);
        assertThat(executor).isNotSameAs(applicationContext.getBean(
                "managedAutomationScheduler"));
        assertThat(executor.getThreadNamePrefix())
                .isEqualTo("automation-scan-");
        ManagedAgentProperties properties = applicationContext
                .getBean(ManagedAgentProperties.class);
        int threads = properties.getAutomation().getScannerThreads();
        assertThat(executor.getCorePoolSize()).isEqualTo(threads);
        assertThat(executor.getMaxPoolSize()).isEqualTo(threads);
        // The scan tick joins on the row pool, so the scheduler must stay a
        // one-thread driver: scanning on its own pool would deadlock the
        // tick on the pool's only thread.
        // 走査のティックは行処理プールを join するため、スケジューラー自身は単一スレッドの駆動役に
        // とどめる。同じプールで走査すると、ティックが唯一のスレッドを保持したまま待ち合わせてしまう。
        ThreadPoolTaskScheduler scheduler = (ThreadPoolTaskScheduler)
                applicationContext.getBean("managedAutomationScheduler");
        assertThat(scheduler.getPoolSize()).isEqualTo(1);
    }

    @Test
    void aRowBothQueriesReturnIsSubmittedOnce() {
        // A row whose answer was lost comes back from the firing query, and
        // the next due slot brings the same row back from the armed query.
        // Deduping on (tenant, schedule) is the only thing keeping it one
        // task: without it the second task races the first row's claim.
        // 応答を失った行は firing のクエリに現れ、次のスロットが期限に達すると同じ行が armed のクエリに
        // も現れる。テナントとスケジュールの組で重複を排除して 1 タスクに保つ。これをしないと 2
        // つ目のタスクが同じ行の処理権を奪い合う。
        PublicAutomation automation = define("* * * * *", "skip", "none", null,
                true);
        fake.failNextFire = new IllegalStateException("answer lost");
        clock.set(T0 + MINUTE + 1_000);
        assertThat(scanner.tick(clock.get())).isZero();
        // Past the lost answer's retry backoff, the same row answers both
        // queries: the firing one for the stuck occurrence, the armed one
        // for the slot that came due meanwhile.
        // 失った応答の再試行バックオフが終わると、同じ行が 2 つのクエリに一致する。firing は停滞した発生
        // を、armed はその間に期限が来たスロットを対象にする。
        clock.set(T0 + 2 * MINUTE + 1_000);
        assertThat(ledger.findFiringSchedules(clock.get(), 100))
                .extracting(ScheduleRow::scheduleId)
                .contains(automation.id());
        assertThat(ledger.findArmed(clock.get(), 100))
                .extracting(ScheduleRow::scheduleId)
                .contains(automation.id());
        AtomicInteger claims = new AtomicInteger();
        JdbcAutomationLedgerStore counting = new JdbcAutomationLedgerStore(jdbc) {
            @Override
            public long claim(String tenantId, String scheduleId, String owner,
                    long leaseUntil, long now) {
                if (scheduleId.equals(automation.id())) {
                    claims.incrementAndGet();
                }
                return super.claim(tenantId, scheduleId, owner, leaseUntil,
                        now);
            }
        };
        ThreadPoolTaskExecutor rows = rowPool(2);
        try {
            AutomationScanner pooled = new AutomationScanner(counting,
                    connector, settings, clock::get, "scanner-dedupe",
                    rows.getThreadPoolExecutor());
            pooled.tick(clock.get());
        } finally {
            rows.destroy();
        }
        assertThat(claims.get()).isEqualTo(1);
        // The armed task is the one that has to win: only it derives slots,
        // so a tick that kept just the firing task would still claim once
        // yet never record the slot that came due meanwhile.
        // 採用すべきなのは armed のタスクである。スロットを導出するのはこのタスクだけで、firing
        // だけを残すと処理権は 1 回取得しても、その間に期限を迎えたスロットを記録できない。
        assertThat(ledger.listOccurrences(tenant, automation.id(), null, 100)
                .rows().stream()
                .map(OccurrenceView::occurrence)
                .map(JdbcAutomationLedgerStore.OccurrenceRow::occurrenceKey))
                .contains("schedule:2026-06-01T10:02:00Z");
    }

    @Test
    void anInterruptedJoinReportsTheInterruptAndLeavesTheRowItsClaim() {
        // Context close interrupts the joining thread. The tick stops
        // joining, re-asserts the interrupt and reports it as the tick's
        // failure; the row task already running keeps its own durable claim
        // instead of being shut down under it.
        // コンテキストを閉じると join 中のスレッドに割り込みが入る。ティックは待ち合わせをやめ、
        // 割り込み状態を再設定してティックの失敗として報告する。すでに動いている行タスクはその場で打ち切
        // らず、自身の永続的な処理権を維持する。
        PublicAutomation automation = define("* * * * *", "allow", "none",
                null, true);
        CountDownLatch claimEntered = new CountDownLatch(1);
        CountDownLatch releaseClaim = new CountDownLatch(1);
        CountDownLatch rowReleased = new CountDownLatch(1);
        AtomicLong fence = new AtomicLong(-1);
        JdbcAutomationLedgerStore slowClaim = new JdbcAutomationLedgerStore(jdbc) {
            @Override
            public long claim(String tenantId, String scheduleId, String owner,
                    long leaseUntil, long now) {
                claimEntered.countDown();
                awaitLatch(releaseClaim);
                long claimed = super.claim(tenantId, scheduleId, owner,
                        leaseUntil, now);
                fence.set(claimed);
                return claimed;
            }

            @Override
            public void release(String tenantId, String scheduleId,
                    String owner, long released, long now) {
                try {
                    super.release(tenantId, scheduleId, owner, released, now);
                } finally {
                    rowReleased.countDown();
                }
            }
        };
        ThreadPoolTaskExecutor rows = rowPool(1);
        AtomicReference<Throwable> failure = new AtomicReference<>();
        AtomicBoolean interrupted = new AtomicBoolean();
        try {
            AutomationScanner blocked = new AutomationScanner(slowClaim,
                    connector, settings, clock::get, "scanner-interrupted",
                    rows.getThreadPoolExecutor());
            clock.set(T0 + MINUTE + 1_000);
            Thread joining = new Thread(() -> {
                try {
                    blocked.tick(clock.get());
                } catch (RuntimeException error) {
                    failure.set(error);
                    interrupted.set(Thread.currentThread().isInterrupted());
                }
            }, "automation-join-under-test");
            joining.start();
            awaitLatch(claimEntered);
            joining.interrupt();
            try {
                joining.join(TimeUnit.SECONDS.toMillis(10));
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new AssertionError(error);
            }
            assertThat(joining.isAlive()).isFalse();
            assertThat(failure.get()).isInstanceOf(IllegalStateException.class)
                    .hasCauseInstanceOf(InterruptedException.class);
            assertThat(interrupted).isTrue();
            releaseClaim.countDown();
            awaitLatch(rowReleased);
            assertThat(fence.get()).isGreaterThanOrEqualTo(0);
            assertThat(occurrence(automation.id(),
                    "schedule:2026-06-01T10:01:00Z").outcome())
                    .isEqualTo(JdbcAutomationLedgerStore.OUTCOME_FIRED);
        } finally {
            releaseClaim.countDown();
            rows.destroy();
        }
    }

    /** A fake connector whose fires run a test hook before answering. （起動の応答を返す前にテストフックを実行する代替コネクター。） */
    static final class HookedConnector extends FakeConnector {
        private volatile Consumer<Map<String, Object>> onFire = body -> {};

        HookedConnector(AutomationHarnessFake fake) {
            super(fake);
        }

        @Override
        public Map<String, Object> runAutomationOperation(String tenantId,
                String sessionId, Map<String, Object> body) {
            if ("fire_run".equals(body.get("kind"))) {
                onFire.accept(body);
            }
            return super.runAutomationOperation(tenantId, sessionId, body);
        }
    }

    /** The connector the control plane sees: only the automation verb answers. （コントロールプレーンから見えるコネクター。応答するのは自動化の操作だけである。） */
    static class FakeConnector implements HarnessConnector {
        private final AutomationHarnessFake fake;
        /** A test seam: the Harness is not configured. （Harness が設定されていない場合を検証する差し替え箇所。） */
        volatile boolean unavailable;

        FakeConnector(AutomationHarnessFake fake) {
            this.fake = fake;
        }

        @Override
        public boolean isAvailable() {
            return true;
        }

        @Override
        public Map<String, Object> runAutomationOperation(String tenantId,
                String sessionId, Map<String, Object> body) {
            if (unavailable) {
                throw new UnsupportedOperationException();
            }
            return fake.run(sessionId, body);
        }

        @Override
        public Attachment createOrLoad(String tenantId, String sessionId,
                boolean loadExisting) {
            throw new UnsupportedOperationException();
        }

        @Override
        public Admission submit(String tenantId, String sessionId,
                String promptId, List<Map<String, Object>> input,
                String payloadDigest) {
            throw new UnsupportedOperationException();
        }

        @Override
        public SourceStream stream(String tenantId, String sessionId,
                long lastEventId, String eventEpoch) {
            throw new UnsupportedOperationException();
        }

        @Override
        public void cancel(String tenantId, String sessionId) {
            throw new UnsupportedOperationException();
        }

        @Override
        public void rename(String tenantId, String sessionId, String title) {
            throw new UnsupportedOperationException();
        }

        @Override
        public String closeSession(String tenantId, String sessionId) {
            throw new UnsupportedOperationException();
        }
    }
}
