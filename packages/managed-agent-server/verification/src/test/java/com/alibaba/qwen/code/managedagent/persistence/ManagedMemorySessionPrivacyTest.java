package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryRepository;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.ManagedUserMessagePolicy;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: 個人メモリ（personal memory: 特定ユーザーだけが持つ長期記憶ストア ma_memory_store）を
// 紐付けたセッションの「プライバシー」を検証するテスト。個人メモリ付きセッションは ownerOnly（作成者だけが見える）になり、
// 同じワークスペースの他のメンバー（other）からは「存在しない」（session_not_found）ように振る舞う必要がある。
// 「権限がありません」ではなく「見つかりません」にするのは、非公開セッションの存在自体を漏らさないため。
// setup: workspace-a / workspace-b を作り、owner と other の両方を OPERATOR として登録する。
// ManagedAgentService の memory フィールドはリフレクションでモックに差し替え、メモリ機能が有効な状態を作っている。
// dataSource() は protected で、ManagedMemorySessionPrivacyMySqlIT が実 MySQL に差し替える。
public class ManagedMemorySessionPrivacyTest {
    private JdbcTemplate jdbc;
    private TransactionTemplate transaction;
    private ManagedAgentStore store;
    private JdbcManagedWorkspaceRegistry workspaces;
    private ManagedAgentService service;
    private HarnessConnector harness;
    private final String tenant = UUID.randomUUID().toString();

    protected DataSource dataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:memory-privacy-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    @BeforeEach
    void setup() {
        DataSource source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        transaction = new TransactionTemplate(new DataSourceTransactionManager(source));
        workspaces = new JdbcManagedWorkspaceRegistry(jdbc);
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {}, workspaces, properties, new SdkHarnessRules());
        harness = mock(HarnessConnector.class);
        when(harness.supportsPersonalMemory()).thenReturn(true);
        service = new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class),
                harness, workspaces, new SdkHarnessRules());
        ReflectionTestUtils.setField(service, "memory", mock(MemoryRepository.class));
        for (String workspace : List.of("workspace-a", "workspace-b")) {
            jdbc.update("INSERT INTO ma_workspace (tenant_id,workspace_id,workspace_generation,storage_id,"
                            + "display_name,config_ref,policy_ref,state) VALUES (?,?,1,?,'Workspace',?,?,'ACTIVE')",
                    tenant, workspace, "storage-" + workspace, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF);
            for (String actor : List.of("owner", "other")) {
                jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role) VALUES (?,?,?,'OPERATOR')",
                        tenant, workspace, actorKey(actor));
            }
        }
    }

    // 【補足】メモリの持ち主（owner）は別ワークスペースでも同じメモリを使えるが、他人（other）が使おうとすると拒否され、
    // その際セッション行もコマンド行（冪等性キーの記録）も一切残らない（＝紐付けがアトミック）ことを確認する。
    @Test
    void bindingIsAtomicAndOnlyItsOwnerCanReuseItAcrossWorkspaces() {
        String memory = memory("owner");
        String first = workspaceSession("owner", "workspace-a", memory);
        String second = workspaceSession("owner", "workspace-b", memory);
        assertThat(store.requireSession(tenant, first).memoryStoreId()).isEqualTo(memory);
        assertThat(store.requireSession(tenant, second).ownerOnly()).isTrue();
        int before = sessionCount();
        assertThatThrownBy(() -> workspaceSession("other", "workspace-a", memory))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(sessionCount()).isEqualTo(before);
        assertThatThrownBy(() -> transaction.execute(status -> store.insertSessionCommand(
                tenant, "other", "CREATE_SESSION", "foreign-memory", "digest", "qwen-code", null,
                "title", List.of(), null, null, memory))).isInstanceOf(ManagedAgentException.class);
        assertThat(sessionCount()).isEqualTo(before);
        assertThat(store.findCommand(tenant, "CREATE_SESSION", "foreign-memory")).isEmpty();
    }

    // 【補足】共有セッションは other も読めるが、個人セッションは読み取り・ターン投入・キャンセル・改名・ユーザーメッセージ・
    // モデル変更・承認モード変更・コンテキスト圧縮のすべてで session_not_found になる（どの入口からも存在が漏れない）。
    // さらに owner 自身でもワークスペースのアクセス権を失えば見えなくなることを確認する。
    @Test
    void privateSessionIsHiddenBeforeReadsCommandsAndReplays() {
        String memory = memory("owner");
        String session = workspaceSession("owner", "workspace-a", memory);
        String shared = workspaceSession("owner", "workspace-a", null);
        assertThat(service.requireReadableSession(tenant, "other", shared).sessionId()).isEqualTo(shared);
        notFound(() -> service.requireReadableSession(tenant, "other", session));
        notFound(() -> service.submitTurn(tenant, "other", "submit", session, List.of(new InputBlock("text", "hello"))));
        notFound(() -> service.cancelTurn(tenant, "other", "cancel", session, "turn"));
        notFound(() -> service.renameSession(tenant, "other", "rename", session, "renamed"));
        notFound(() -> new ManagedUserMessagePolicy(store, new RequestDigests(), harness, workspaces)
                .authorizeUserMessageActor(tenant, "other", session));
        notFound(() -> transaction.execute(status -> store.changeSessionModel(
                tenant, "other", session, "model", "digest", "model", 0, true)));
        notFound(() -> transaction.execute(status -> store.changeSessionApproval(
                tenant, "other", session, "approval", "digest", "default", 0, true, true)));
        notFound(() -> transaction.execute(status -> store.beginContextCompression(
                tenant, session, "other", "actor-digest", "compress", "digest", 0, true)));
        assertThat(service.requireReadableSession(tenant, "owner", session).ownerOnly()).isTrue();
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id=? AND workspace_id=? AND actor_id=?",
                tenant, "workspace-a", actorKey("owner"));
        notFound(() -> service.requireReadableSession(tenant, "owner", session));
    }

    // 【補足】旧来の作成 API（createSession）でもメモリが紐付き ownerOnly になること、そして冪等性キーの再送（replay）について:
    //   - 他人が同じキーで再送 → 既存セッションを返さず session_not_found（他人のセッション ID が漏れない）
    //   - 本人が内容違いで再送 → idempotency_conflict
    //   - メモリ機能を無効化した後でも、本人の同一内容の再送は既存セッションを返す。新規作成は memory_disabled で拒否
    @Test
    void legacyCreationBindsMemoryAndItsReplayNeverEscapesToAnotherActor() {
        String memory = memory("owner");
        var first = transaction.execute(status -> service.createSession(tenant, "owner", "create-personal",
                "qwen-code", null, "title", Map.of(), List.of(), null, memory));
        assertThat(store.requireSession(tenant, first.sessionId()).ownerOnly()).isTrue();
        assertThat(service.getPublicSession(tenant, "owner", first.sessionId()).memoryStoreId()).isEqualTo(memory);
        notFound(() -> service.createSession(tenant, "other", "create-personal", "qwen-code", null,
                "title", Map.of(), List.of(), null, null));
        assertThatThrownBy(() -> service.createSession(tenant, "owner", "create-personal", "qwen-code", null,
                "title", Map.of(), List.of(), null, null)).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        ReflectionTestUtils.setField(service, "memory", null);
        assertThat(service.createSession(tenant, "owner", "create-personal", "qwen-code", null,
                "title", Map.of(), List.of(), null, memory).sessionId()).isEqualTo(first.sessionId());
        assertThatThrownBy(() -> service.createSession(tenant, "owner", "new-personal", "qwen-code", null,
                "title", Map.of(), List.of(), null, memory)).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("memory_disabled"));
    }

    // 【補足】競合の再現: Mockito の spy で findCommand を「1 回目は空（まだ無い）、2 回目は既存コマンド」と返すようにし、
    // 「確認した直後に別の人（owner）が同じキーで作成を完了した」状況を作る。この場合も再送経路でプライバシーを
    // 再確認し、other には session_not_found を返すことを検証する。
    @Test
    void creationReplayRechecksPrivacyWhenAConcurrentOwnerAppears() {
        String memory = memory("owner");
        transaction.execute(status -> service.createSession(tenant, "owner", "racing-create",
                "qwen-code", null, "title", Map.of(), List.of(), null, memory));
        var racedStore = org.mockito.Mockito.spy(store);
        org.mockito.Mockito.doReturn(java.util.Optional.empty(), store.findCommand(tenant, "CREATE_SESSION", "racing-create"))
                .when(racedStore).findCommand(tenant, "CREATE_SESSION", "racing-create");
        var racedService = new ManagedAgentService(racedStore, new RequestDigests(), mock(HarnessCoordinator.class),
                harness, workspaces, new SdkHarnessRules());
        notFound(() -> racedService.createSession(tenant, "other", "racing-create", "qwen-code", null,
                "title", Map.of(), List.of(), null, memory));
    }

    // 【補足】1 件ずつのページング（キーセット: 作成時刻 + セッション ID）で owner の一覧を全部たどると、
    // 自分の個人セッションと共有セッションだけが見え、他人の個人セッションは見えないことを確認する。
    // 取得後に Java 側で除外すると、ページが空になったり hasMore がずれたりするので、SQL の中で除外する必要がある。
    // 最後の行は、テナント ID が違えば何も返らないこと（テナント分離）を確認している。
    @Test
    void paginationFiltersPrivateSessionsInsideTheQuery() {
        String ownerMemory = memory("owner");
        String otherMemory = memory("other");
        String personal = workspaceSession("owner", "workspace-a", ownerMemory);
        String hidden = workspaceSession("other", "workspace-a", otherMemory);
        String shared = workspaceSession("other", "workspace-a", null);
        List<String> visible = new ArrayList<>();
        Long before = null;
        String after = null;
        while (true) {
            var page = store.listSessions(tenant, "owner", before, after, 1);
            page.sessions().forEach(session -> visible.add(session.sessionId()));
            if (!page.hasMore()) {
                break;
            }
            var last = page.sessions().getLast();
            before = last.createdAt();
            after = last.sessionId();
        }
        assertThat(visible).containsExactlyInAnyOrder(personal, shared).doesNotContain(hidden);
        assertThat(store.listSessions(tenant.substring(0, 31) + "other", "owner", null, null, 10).sessions()).isEmpty();
    }

    // 【補足】個人セッションから作った子セッションは ownerOnly を引き継ぐが、メモリ自体（memoryStoreId）は引き継がない。
    // 所有者の判定は creator_actor_key ではなくメモリの持ち主に基づく（親の creator を other に書き換えても子の所有者は owner）。
    // セッションが CLOSED になっても非公開のまま、other からは見えないことを確認する。
    @Test
    void childrenInheritPrivateOwnershipWithoutMemoryAccess() {
        String memory = memory("owner");
        String parent = workspaceSession("owner", "workspace-a", memory);
        jdbc.update("UPDATE ma_session SET creator_actor_key=? WHERE tenant_id=? AND session_id=?",
                "other", tenant, parent);
        String child = transaction.execute(status -> store.insertChildSessionCommand(tenant, parent,
                "child", "child-digest", "child", List.of(), null,
                new StoreModels.SessionLineage(parent, parent, "run-child", 1))).sessionId();
        var childRecord = store.requireSession(tenant, child);
        assertThat(childRecord.ownerOnly()).isTrue();
        assertThat(childRecord.memoryStoreId()).isNull();
        assertThat(workspaces.isSessionOwner(tenant, "owner", child)).isTrue();
        assertThat(childRecord.withStatus("CLOSED").ownerOnly()).isTrue();
        assertThat(store.requireSession(tenant, parent).withStatus("CLOSED").memoryStoreId()).isEqualTo(memory);
        notFound(() -> service.requireReadableSession(tenant, "other", child));
    }

    // 【補足】自動化（スケジュール実行）も個人セッションのプライバシーに従う: 個人セッションに紐付くスケジュールは
    // other からは automation_not_found で、一覧にも出ない（ゴール文などの非公開内容が漏れない）。owner には両方見える。
    @Test
    void automationReadsAndListsRespectThePrivateSessionOwner() {
        String personal = workspaceSession("owner", "workspace-a", memory("owner"));
        String shared = workspaceSession("owner", "workspace-a", null);
        String privateSchedule = schedule(personal);
        String sharedSchedule = schedule(shared);
        var ledger = new JdbcAutomationLedgerStore(jdbc);
        var automations = new com.alibaba.qwen.code.managedagent.automation.ManagedAutomationService(
                ledger, store, workspaces, harness, null, new RequestDigests(), new ObjectMapper(), new ManagedAgentProperties());
        assertThat(automations.get(tenant, "owner", privateSchedule).goal()).isEqualTo("private synthetic context");
        assertThatThrownBy(() -> automations.get(tenant, "other", privateSchedule))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("automation_not_found"));
        assertThat(ledger.listReadableSchedules(tenant, "other", null, 10).rows())
                .extracting(row -> row.scheduleId()).containsExactly(sharedSchedule);
        assertThat(ledger.listReadableSchedules(tenant, "owner", null, 10).rows()).hasSize(2);
    }

    // 【補足】ヘルパー: schedule() はスケジュール行を直接作成、workspaceSession() はワークスペースセッションを作成
    // （memory が null なら共有セッション）、memory() は指定ユーザー所有の個人メモリストア行を作成する。
    // notFound() は session_not_found の ManagedAgentException が投げられることを確認する。
    private String schedule(String session) {
        String id = "asch_" + UUID.randomUUID().toString().replace("-", "");
        jdbc.update("INSERT INTO ma_schedule (tenant_id,schedule_id,session_id,workspace_id,actor_id,record_revision,"
                        + "definition_revision,definition_digest,goal,cron,timezone,session_mode,overlap,catch_up,is_enabled,state,"
                        + "armed_at,gmt_create,gmt_modified) VALUES (?,?,?,'workspace-a',?,1,1,?,?,'0 * * * *','UTC','reuse','skip','skip',1,'armed',1,1,1)",
                tenant, id, session, actorKey("owner"), "a".repeat(64), "private synthetic context");
        return id;
    }

    private String workspaceSession(String actor, String workspace, String memory) {
        return transaction.execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant).actorId(actor).idempotencyKey(UUID.randomUUID().toString()).requestDigest("digest")
                .agentId("qwen-code").selection(new WorkspaceSelection(workspace, ".")).memoryStoreId(memory).build()))
                .sessionId();
    }

    private String memory(String actor) {
        String id = "memstore_" + UUID.randomUUID();
        jdbc.update("INSERT INTO ma_memory_store (tenant_id,memory_store_id,owner_actor_key,namespace,gmt_create)"
                        + " VALUES (?,?,?,?,1)",
                tenant, id, actor, "memory-namespace-" + UUID.randomUUID());
        return id;
    }

    private byte[] actorKey(String actor) {
        return ManagedWorkspaceRegistry.actorKey(tenant, actor);
    }

    private int sessionCount() {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=?", Integer.class, tenant);
    }

    private static void notFound(ThrowingCallable operation) {
        assertThatThrownBy(operation).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
    }
}
