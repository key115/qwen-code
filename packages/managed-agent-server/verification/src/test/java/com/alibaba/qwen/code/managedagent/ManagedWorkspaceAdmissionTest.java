package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutationKind;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.catchThrowable;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.patch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

// 【補足】このファイルの役割: 「ワークスペース（Workspace）に紐付いたセッション」の受付（admission）規則を
// 網羅的に検証する大規模テスト。ワークスペースとは、テナント内で共有される作業領域（ストレージ・設定・ポリシーの組）で、
// 主体（actor）ごとに READER / OPERATOR / OWNER の権限が付与される（ma_workspace / ma_workspace_access）。
// 主な検証観点:
//   1. 作成時に固定する束縛（binding）: ワークスペース世代・ストレージ・設定/ポリシー参照などをセッションに焼き付け、
//      後でレジストリが変わっても同じ冪等キーの再送（replay）は元の結果を返す。
//   2. 権限ゲート: 権限の取り消し・別主体・READER などに対し、存在を漏らさない一律の拒否（404 / 409）を返す。
//   3. 冪等性（idempotency）: 同じキーの再送は記録済み結果を再生し、内容や主体が違えば idempotency_conflict など。
//   4. 実行の前提条件: ワークスペースファイル機能・シェル機能・マウント・ストレージのフェンス（移行中）などが
//      欠けると新しい作業（ターン投入・名前変更・ライフサイクル操作）を拒否するが、既存の受領記録は保つ。
//   5. ワークスペース一覧 API のページング・カーソル・既定ワークスペースの扱い。
// 構成: @SpringBootTest でアプリ全体を H2（MySQL 互換モード）上に起動し、MockMvc で HTTP ルート
//   （/v1/agents/... と WebShell 用 /api/agent/web-shell/v1/...）を叩く。設定違いのストアやサービスは
//   VerificationFixtures.managedAgentStore() と new ManagedAgentService(...) でテスト内で組み立てる。
// テナント ID は各テストで UUID を払い出し、共有 DB 上でもテスト同士のデータが混ざらないようにしている。
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:workspace-admission;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
@AutoConfigureMockMvc
class ManagedWorkspaceAdmissionTest {
    // 【補足】以下は Spring コンテキストから注入される本物の Bean。store / service は既定設定
    // （harness 無効・ワークスペースファイル無効）で動くため、機能を有効にした検証ではテスト内で別インスタンスを作る。
    @Autowired
    private MockMvc mvc;

    @Autowired
    private ObjectMapper mapper;

    @Autowired
    private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;

    @Autowired
    private ManagedAgentStore store;

    @Autowired
    private ManagedAgentService service;

    @Autowired
    private JdbcManagedWorkspaceRegistry registry;

    @Autowired
    private ManagedAgentProperties contextProperties;

    @Autowired
    @Qualifier("managedAgentTransactionManager")
    private PlatformTransactionManager transactionManager;

    // 【補足】公開子エージェント（public child agent）の検証。親セッションが子を起動できる設定で作られた後、
    // 親の承認モード変更やデプロイ設定で子エージェント機能が無効化されても、
    //   - 起動時スナップショット（承認モード auto-edit・モデル launch-model）どおりに子セッションが作られ、
    //   - 同じキーの再送は同じ子セッションを返し、
    //   - スナップショットと矛盾する値（auto）は child_launch_snapshot_invalid で拒否、
    //   - 子セッションへの通常のターン投入は拒否され、無効化後に新しく作る親セッションには子機能が付かない（version 0）
    // ことを確認する。
    @Test
    void publicChildrenKeepLaunchPolicyAndModelAfterParentChangesAndDeploymentDisable() throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-public-child", "storage-public-child", WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-public-child", "actor-a", true);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        assertThat(properties.getHarness().isWorkspaceChildAgentsEnabled()).isTrue();
        properties.getHarness().setApprovalMode("default");
        var enabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var tx = new TransactionTemplate(transactionManager);
        var selection = new WorkspaceSelection("ws-public-child", ".");
        var old = tx.execute(status -> enabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("old")
                .requestDigest("old-digest")
                .agentId("qwen-code")
                .selection(selection)
                .build()));
        assertThat(enabled.requireSession(tenant, old.sessionId()).publicChildAgentsVersion()).isZero();
        var parent = tx.execute(status -> enabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("public")
                .requestDigest("public-digest")
                .agentId("qwen-code")
                .selection(selection)
                .approvalSelectionSupported(true)
                .planModeSupported(true)
                .publicChildrenSupported(true)
                .build()));
        assertThat(enabled.requireSession(tenant, parent.sessionId()).publicChildAgentsVersion()).isEqualTo(1);
        var snapshot = mapper.readTree("""
                {"version":1,"sourcePromptId":"source-1","approvalMode":"auto-edit","approvalRevision":2,
                 "modelId":"launch-model","modelRevision":4,"skillsRef":null,
                 "modelRoute":{"authType":"openai","endpointDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                 "providerPin":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                 "origin":{"modelId":"source-model","authType":"openai","endpointDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                 "providerPin":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}}}
                """);
        jdbc.update("UPDATE ma_session SET selected_approval_mode = 'auto', approval_revision = 3 WHERE tenant_id = ? AND session_id = ?",
                tenant, parent.sessionId());
        properties.getHarness().setWorkspaceChildAgentsEnabled(false);
        var disabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var lineage = new com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage(parent.sessionId(), parent.sessionId(), "run-public", 1);
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "write a file"));
        var autoSnapshot = ((com.fasterxml.jackson.databind.node.ObjectNode) snapshot.deepCopy()).put("approvalMode", "auto");
        assertThatThrownBy(() -> tx.execute(status -> disabled.insertPublicChildSessionCommand(tenant, parent.sessionId(), "auto-launch", "auto-digest",
                "child", input, "payload", lineage, autoSnapshot))).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("child_launch_snapshot_invalid"));
        var child = tx.execute(status -> disabled.insertPublicChildSessionCommand(tenant, parent.sessionId(), "launch", "launch-digest",
                "child", input, "payload", lineage, snapshot));
        assertThat(disabled.requireSession(tenant, child.sessionId()).publicChildAgentsVersion()).isEqualTo(1);
        assertThat(disabled.requireSession(tenant, child.sessionId()).approvalMode()).isEqualTo("auto-edit");
        var model = disabled.findTurnModelSelection(tenant, child.sessionId(), disabled.findTurn(tenant, child.sessionId(), child.turnId()).orElseThrow().promptId());
        assertThat(model.modelId()).isEqualTo("launch-model");
        assertThat(model.revision()).isEqualTo(1);
        assertThat(tx.execute(status -> disabled.insertPublicChildSessionCommand(tenant, parent.sessionId(), "launch", "launch-digest",
                "child", input, "payload", lineage, snapshot)).sessionId()).isEqualTo(child.sessionId());
        assertThatThrownBy(() -> tx.execute(status -> disabled.insertTurnCommand(tenant, "actor-a", "new-child-turn", "digest",
                child.sessionId(), input, "payload"))).isInstanceOf(ManagedAgentException.class);
        var fresh = tx.execute(status -> disabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("disabled")
                .requestDigest("disabled-digest")
                .agentId("qwen-code")
                .selection(selection)
                .approvalSelectionSupported(true)
                .planModeSupported(true)
                .publicChildrenSupported(true)
                .build()));
        assertThat(disabled.requireSession(tenant, fresh.sessionId()).publicChildAgentsVersion()).isZero();
    }

    // 【補足】SSH ストレージ（リモートノード上の作業領域）のワークスペースでも、拡張機能の実行を無効にしたまま
    // 組み込みの公開子エージェントを受け付けられることを確認する。コンテキスト共有の SSH 設定は finally で必ず元に戻す。
    @Test
    void sshRootAdmitsBuiltinPublicChildrenWithoutExtensionExecution() throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-ssh-child", "storage-ssh-child", WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-ssh-child", "actor-a", true);
        // An open (unfenced) SSH storage registration naming the granted node.
        // 利用を許可したノードを指す、フェンスを設けていない使用可能な SSH ストレージ登録。
        jdbc.update("INSERT INTO ma_storage"
                        + " (tenant_id,storage_id,storage_kind,registration_json,fence_operation_id)"
                        + " VALUES (?,?,?,?,NULL)",
                tenant, "storage-ssh-child", "SSH_LOCAL", "{\"nodeId\":\"remote\"}");
        var node = new com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings.Node(
                "remote", "Remote", "remote-host", "/node", "/cli.js", "/state",
                List.of("/work"), 41270, "0.25.1",
                List.of(new com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings.Access(
                        tenant, "actor-a")));
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode("default");
        // D5′: the SSH arm of admitsPublicChildAgents — provisioner, a
        // configured node and session isolation; extension execution stays off.
        // D5′。admitsPublicChildAgents の SSH 分岐にはプロビジョナー、設定済みノード、セッションの分離
        // が必要で、拡張の実行は引き続き無効である。
        properties.getRuntimeBroker().setProvisioner("ssh-process");
        properties.getRuntimeBroker().getSsh().setEnabled(true);
        properties.getRuntimeBroker().getSsh().setNodes(List.of(node));
        assertThat(properties.admitsPublicChildAgents()).isTrue();
        // The autowired registry reads the context's SSH settings live; grant
        // the node access there for this test and restore afterwards.
        // 自動配線されたレジストリはコンテキストの SSH 設定をその都度読む。このテスト用にそこでノードへ
        // のアクセスを許可し、終了後に戻す。
        var contextSsh = contextProperties.getRuntimeBroker().getSsh();
        contextSsh.setEnabled(true);
        contextSsh.setNodes(List.of(node));
        try {
            var sshStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                    Clock.systemUTC(), ignored -> {}, registry, properties,
                    new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            var tx = new TransactionTemplate(transactionManager);
            var selection = new WorkspaceSelection("ws-ssh-child", ".");
            var parent = tx.execute(status -> sshStore.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId(tenant)
                    .actorId("actor-a")
                    .idempotencyKey("ssh-public")
                    .requestDigest("ssh-public-digest")
                    .agentId("qwen-code")
                    .selection(selection)
                    .approvalSelectionSupported(true)
                    .planModeSupported(true)
                    .publicChildrenSupported(true)
                    .build()));
            assertThat(sshStore.requireSession(tenant, parent.sessionId()).publicChildAgentsVersion()).isEqualTo(1);
            var lineage = new com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage(
                    parent.sessionId(), parent.sessionId(), "run-ssh", 1);
            var snapshot = mapper.readTree("""
                    {"version":1,"sourcePromptId":"source-1","approvalMode":"default","approvalRevision":0,
                     "modelId":"launch-model","modelRevision":1,"skillsRef":null,
                     "modelRoute":{"authType":"openai","endpointDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                     "providerPin":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}}
                    """);
            var child = tx.execute(status -> sshStore.insertPublicChildSessionCommand(tenant, parent.sessionId(),
                    "ssh-launch", "ssh-launch-digest", "child",
                    List.<Map<String, Object>>of(Map.of("type", "text", "text", "write a file")),
                    "payload", lineage, snapshot));
            assertThat(sshStore.requireSession(tenant, child.sessionId()).publicChildAgentsVersion()).isEqualTo(1);
            assertThat(sshStore.requireSession(tenant, child.sessionId()).approvalMode()).isEqualTo("default");
        } finally {
            contextSsh.setEnabled(false);
            contextSsh.setNodes(List.of());
        }
    }

    // 【補足】内部用「チームリーダー」セッション（INTERNAL_TEAM_LEAD プロファイル）の検証。
    //   - 作成時の承認モード・ツールプロファイル・作成者/所有者を固定し、設定が変わっても同じキーの再送は同一結果。
    //   - 機能無効化後の新規作成は workspace_unavailable、同じキーで内容違いや公開用作成ルートとの使い回しは idempotency_conflict
    //     （内部用と公開用の冪等キー空間を混ぜない）。
    //   - 子セッションは同じプロファイル・承認モードを引き継ぎ、ライフサイクル操作はプロトコル 0 で受け付ける。
    @ParameterizedTest
    @CsvSource({"false, yolo", "false, default", "false, auto-edit", "true, default", "true, auto-edit"})
    void internalTeamLeadPinsPrivatePolicyAndSeparatesPublicReplay(boolean shellEnabled, String mode) {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-lead", "storage-lead", WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-lead", "actor-a", true);
        grant(tenant, "ws-lead", "reader", false);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(shellEnabled);
        properties.getHarness().setApprovalMode(mode);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage-lead", "/workspace")));
        var admitted = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var transaction = new TransactionTemplate(transactionManager);
        var selection = new WorkspaceSelection("ws-lead", ".");
        var first = transaction.execute(status -> admitted.insertInternalTeamLeadSessionCommand(
                tenant, "actor-a", "internal", "digest", "lead", selection));
        var session = admitted.requireSession(tenant, first.sessionId());
        assertThat(session.agentId()).isEqualTo("qwen-code");
        assertThat(session.agentRevision()).isEqualTo(properties.getAgentRevision());
        assertThat(session.agentDefinitionDigest()).isNull();
        assertThat(session.approvalMode()).isEqualTo(mode);
        assertThat(session.toolProfile()).isEqualTo(WorkspaceToolProfiles.INTERNAL_TEAM_LEAD);
        assertThat(first.turnId()).isNull();
        assertThat(WorkspaceToolProfiles.isPublicShell(session.toolProfile())).isFalse();
        String actorKey = "actor-a";
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                + " AND creator_actor_key = ? AND owner_actor_key = ?", Integer.class,
                tenant, first.sessionId(), actorKey, actorKey)).isEqualTo(1);
        properties.setAgentRevision("new-deployment");
        properties.getHarness().setApprovalMode("default");
        properties.getHarness().setWorkspaceShellEnabled(!shellEnabled);
        properties.getHarness().setWorkspaceFilesEnabled(false);
        var changed = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var replay = transaction.execute(status -> changed.insertInternalTeamLeadSessionCommand(
                tenant, "actor-a", "internal", "digest", "ignored", selection));
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.sessionId()).isEqualTo(first.sessionId());
        assertThat(changed.requireSession(tenant, first.sessionId())).isEqualTo(session);
        assertRefused(() -> transaction.execute(status -> changed.insertInternalTeamLeadSessionCommand(
                tenant, "actor-a", "fresh-disabled", "digest", null, selection)), "workspace_unavailable");
        assertRefused(() -> transaction.execute(status -> changed.insertInternalTeamLeadSessionCommand(
                tenant, "actor-a", "internal", "different", null, selection)), "idempotency_conflict");
        assertRefused(() -> transaction.execute(status -> admitted.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("internal")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(selection)
                .build())), "idempotency_conflict");
        assertRefused(() -> admitted.replayWorkspaceSessionCommand(tenant, "actor-a", "internal", "digest"),
                "idempotency_conflict");
        var publicSession = transaction.execute(status -> admitted.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("public")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(selection)
                .build()));
        assertThat(admitted.requireSession(tenant, publicSession.sessionId()).toolProfile())
                .isEqualTo(shellEnabled ? WorkspaceToolProfiles.SHELL : WorkspaceToolProfiles.FILES);
        assertRefused(() -> transaction.execute(status -> admitted.insertInternalTeamLeadSessionCommand(
                tenant, "actor-a", "public", "digest", null, selection)), "idempotency_conflict");
        var turn = transaction.execute(status -> admitted.insertTurnCommand(tenant, "SUBMIT_TURN", "lead-turn",
                "turn-digest", first.sessionId(), List.of(Map.of("type", "text", "text", "go")), "turn-digest"));
        assertThat(turn.turnId()).isNotNull();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?",
                Integer.class, tenant)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ?",
                Integer.class, tenant)).isEqualTo(1);
        var projection = new ManagedAgentService(admitted, new RequestDigests(), mock(HarnessCoordinator.class),
                new UnavailableHarnessConnector(), registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(projection.getPublicSession(tenant, "actor-a", first.sessionId()).capabilities().foregroundShell()).isNull();
        var lineage = new com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage(
                first.sessionId(), first.sessionId(), "member-run", 1);
        var child = transaction.execute(status -> admitted.insertChildSessionCommand(tenant, first.sessionId(),
                "member-create", "member-digest", "member", List.of(), null, lineage));
        var childRow = admitted.requireSession(tenant, child.sessionId());
        assertThat(childRow.toolProfile()).isEqualTo(WorkspaceToolProfiles.INTERNAL_TEAM_LEAD);
        assertThat(childRow.approvalMode()).isEqualTo(mode);
        assertThat(admitted.findChildLineage(tenant, child.sessionId())).isEqualTo(lineage);
        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED' WHERE tenant_id = ? AND session_id = ?",
                tenant, first.sessionId());
        var close = transaction.execute(status -> admitted.beginWorkspaceLifecycle(tenant, first.sessionId(),
                com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind.CLOSE,
                "actor-a", "actor-digest", "close-lead", "close-digest", true, 0));
        assertThat(close.operation().lifecycleProtocolVersion()).isZero();
    }

    // 【補足】チームリーダーセッションの作成に必要な前提（ファイル機能有効・OPERATOR 権限・マウント設定・
    // 設定/ポリシー参照の一致・ワークスペースが ACTIVE・ストレージが移行フェンス中でない）のどれか 1 つでも欠けると拒否され、
    // セッション行も受領記録も一切残らないことを確認する。
    @ParameterizedTest
    @ValueSource(strings = {"files-off", "reader", "missing-mount", "config", "policy", "registry", "migration"})
    void internalTeamLeadCannotMintWithoutWorkspaceExecutionPrerequisites(String refusal) {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-lead", "storage-lead",
                "config".equals(refusal) ? "other" : WorkspaceExecutionProfile.CONFIG_REF,
                "policy".equals(refusal) ? "other" : WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-lead", "actor-a", !"reader".equals(refusal));
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(!"files-off".equals(refusal));
        if (!"missing-mount".equals(refusal)) {
            properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                    new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage-lead", "/workspace")));
        }
        if ("registry".equals(refusal)) {
            jdbc.update("UPDATE ma_workspace SET state = 'DRAINING' WHERE tenant_id = ?", tenant);
        }
        if ("migration".equals(refusal)) {
            fenceStorage(tenant, "storage-lead");
        }
        var defensive = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThatThrownBy(() -> new TransactionTemplate(transactionManager).execute(status ->
                defensive.insertInternalTeamLeadSessionCommand(tenant, "actor-a", "internal", "digest", null,
                        new WorkspaceSelection("ws-lead", "."))))
                .isInstanceOfAny(ManagedAgentException.class, com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?",
                Integer.class, tenant)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'SESSION_CREATE_ACTOR' AND tenant_id = ?",
                Integer.class, tenant)).isZero();
    }

    // 【補足】フォアグラウンドシェル機能（foregroundShell）が true になる条件の否定側の検証。ファイル機能が無効か、
    // 保存済みの承認モードが「都度確認する」モード（default / auto-edit）以外（yolo・未知・plan・空）なら false になること。
    // 承認なしでシェルを実行できる状態を API が「使える」と表示しないための確認。
    @ParameterizedTest
    @CsvSource({"true, yolo", "true, unknown", "true, plan", "true, ''", "false, default", "false, auto-edit"})
    void foregroundShellRequiresFilesAndPersistedAskingApproval(boolean filesEnabled, String mode) {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-shell", "storage-shell", WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-shell", "actor-a", true);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode("default");
        var enabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String session = new TransactionTemplate(transactionManager).execute(status ->
                enabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(tenant)
                        .actorId("actor-a")
                        .idempotencyKey("create")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection("ws-shell", "."))
                        .build()).sessionId());
        jdbc.update("UPDATE ma_session SET approval_mode = ? WHERE tenant_id = ? AND session_id = ?", mode, tenant, session);
        properties.getHarness().setWorkspaceFilesEnabled(filesEnabled);
        var defensive = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var projection = new ManagedAgentService(defensive, new RequestDigests(), mock(HarnessCoordinator.class),
                new UnavailableHarnessConnector(), registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(projection.getPublicSession(tenant, "actor-a", session).capabilities().foregroundShell()).isFalse();
        assertThat(projection.getWebShellSession(tenant, "actor-a", session).capabilities().foregroundShell()).isFalse();
    }

    // 【補足】ファイル専用プロファイルのセッションと、ワークスペースに紐付かないセッションでは、作成応答・取得 API・
    // WebShell 取得 API のいずれでも foreground_shell キー自体を出さない（false ではなく省略）ことを確認する。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void sessionReadsOmitForegroundShellForFilesAndUnbound(boolean bound) throws Exception {
        String tenant = UUID.randomUUID().toString();
        if (bound) {
            register(tenant, "ws-a", "storage-a");
            grant(tenant, "ws-a", "actor-a", true);
        }
        String body = bound
                ? "{\"agent_id\":\"qwen-code\",\"workspace\":{\"workspace_id\":\"ws-a\"}}"
                : "{\"agent_id\":\"qwen-code\"}";
        var created = mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "create")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.capabilities").isMap())
                .andExpect(jsonPath("$.capabilities.foreground_shell").doesNotHaveJsonPath())
                .andReturn();
        String session = mapper.readTree(created.getResponse().getContentAsString()).get("id").asText();
        assertThat(store.requireSession(tenant, session).toolProfile())
                .isEqualTo(bound ? "hosted-workspace-files/1" : null);
        mvc.perform(get("/v1/agents/sessions/" + session)
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.capabilities").isMap())
                .andExpect(jsonPath("$.capabilities.foreground_shell").doesNotHaveJsonPath());
        mvc.perform(post("/api/agent/web-shell/v1/sessions/get")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + session + "\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.capabilities").isMap())
                .andExpect(jsonPath("$.capabilities.foregroundShell").doesNotHaveJsonPath());
    }

    // 【補足】シェル機能を後から無効にしたときの振る舞い。
    //   - 既存の作成・ターン投入の再送（同じキー）は元の結果を返し、キャンセルも受け付ける。
    //   - 新しいターン投入は workspace_unavailable、close / archive / delete / unarchive などのライフサイクル操作も拒否。
    //   - 能力（capabilities）表示もシェル・close・delete を false にする。
    //   - 一方で新たに作るセッションはファイル専用プロファイルになり、通常どおり使える。
    @ParameterizedTest
    @ValueSource(strings = {"default", "auto-edit"})
    void shellFlagChangesPreserveCreationAndTurnReplayButBlockFreshWorkAndLifecycle(String mode) {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-shell", "storage-shell", WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-shell", "actor-a", true);
        grant(tenant, "ws-shell", "reader", false);
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode(mode);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage-shell", "/workspace")));
        ManagedAgentStore enabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var transaction = new TransactionTemplate(transactionManager);
        String digest = "sha256:" + "a".repeat(64);
        var selection = new WorkspaceSelection("ws-shell", ".");
        String session = transaction.execute(status -> enabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create-shell")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(selection)
                .build())).sessionId();
        var initial = transaction.execute(status -> enabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("initial-shell")
                .requestDigest(digest)
                .agentId("qwen-code")
                .input(List.of(Map.of("type", "text", "text", "initial")))
                .payloadDigest(digest)
                .selection(selection)
                .build()));
        String actorKey = "actor-a";
        for (String id : List.of(session, initial.sessionId())) {
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                    + " AND creator_actor_key = ? AND owner_actor_key = ?", Integer.class,
                    tenant, id, actorKey, actorKey)).isEqualTo(1);
            assertThat(enabled.requireSession(tenant, id).toolProfile()).isEqualTo("hosted-workspace-shell/1");
            assertThat(enabled.requireSession(tenant, id).approvalMode()).isEqualTo(mode);
        }
        UnavailableHarnessConnector harness = new UnavailableHarnessConnector() {
            @Override
            public boolean isAvailable() { return true; }
            @Override
            public boolean isWorkspaceFilesAvailable() { return true; }
            @Override
            public boolean supportsInputAttachments() { return true; }
        };
        var coordinator = mock(com.alibaba.qwen.code.managedagent.session.HarnessCoordinator.class);
        ManagedAgentService admitted = new ManagedAgentService(enabled, new RequestDigests(), coordinator, harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        List<InputBlock> input = List.of(new InputBlock("text", "go"));
        var original = transaction.execute(status -> admitted.submitTurn(tenant, "actor-a", "original", session, input));
        assertThat(admitted.getPublicSession(tenant, "actor-a", session).capabilities().foregroundShell()).isTrue();
        properties.getHarness().setWorkspaceShellEnabled(false);
        ManagedAgentStore disabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        ManagedAgentService stopped = new ManagedAgentService(disabled, new RequestDigests(), coordinator, harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(transaction.execute(status -> disabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create-shell")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(selection)
                .build())).sessionId())
                .isEqualTo(session);
        assertThat(transaction.execute(status -> stopped.submitTurn(tenant, "actor-a", "original", session, input)).turnId())
                .isEqualTo(original.turnId());
        assertThatThrownBy(() -> transaction.execute(status -> stopped.submitTurn(tenant, "actor-a", "fresh", session, input)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        assertThatThrownBy(() -> stopped.submitTurn(tenant, "reader", "original", session, input))
                .isInstanceOf(ManagedAgentException.class);
        var capabilities = stopped.getWebShellSession(tenant, "actor-a", session).capabilities();
        assertThat(capabilities.workspaceTurns()).isTrue();
        assertThat(capabilities.inputAttachments()).isTrue();
        assertThat(capabilities.foregroundShell()).isFalse();
        assertThat(capabilities.sessionClose()).isFalse();
        assertThat(capabilities.sessionDelete()).isFalse();
        var cancellation = transaction.execute(status -> stopped.cancelTurn(tenant, "actor-a", "cancel", session, original.turnId()));
        assertThat(cancellation.turnId()).isEqualTo(original.turnId());
        assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id = ? AND turn_id = ?",
                String.class, tenant, original.turnId())).isEqualTo("CANCELLING");
        verify(coordinator).cancel(tenant, session, original.turnId());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session)).isEqualTo(1);
        for (String state : List.of("ACTIVE", "CLOSED", "ARCHIVED")) {
            jdbc.update("UPDATE ma_session SET status = ? WHERE tenant_id = ? AND session_id = ?", state, tenant, session);
            for (var kind : List.of(com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind.CLOSE,
                    com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind.ARCHIVE,
                    com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind.DELETE)) {
                assertThatThrownBy(() -> transaction.execute(status -> disabled.beginWorkspaceLifecycle(tenant, session,
                        kind, "actor-a", digest, state + kind, digest, true, 1))).isInstanceOf(ManagedAgentException.class);
            }
            assertThatThrownBy(() -> transaction.execute(status -> disabled.unarchiveWorkspaceSession(tenant, session,
                    "actor-a", "unarchive-" + state, digest))).isInstanceOf(ManagedAgentException.class);
            var read = stopped.getPublicSession(tenant, "actor-a", session).capabilities();
            assertThat(read.sessionArchive()).isFalse();
            assertThat(read.sessionUnarchive()).isFalse();
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE tenant_id = ? AND session_id = ?"
                + " AND operation_kind NOT IN ('SUBMIT_INPUT', 'CANCEL')", Integer.class, tenant, session)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE tenant_id = ? AND session_id = ?"
                + " AND operation_kind IN ('SUBMIT_INPUT', 'CANCEL')", Integer.class, tenant, session)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session)).isEqualTo(2);
        String files = transaction.execute(status -> disabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create-files")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(selection)
                .build())).sessionId();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                + " AND creator_actor_key = ? AND owner_actor_key = ?", Integer.class,
                tenant, files, actorKey, actorKey)).isEqualTo(1);
        assertThat(disabled.requireSession(tenant, files).toolProfile()).isEqualTo("hosted-workspace-files/1");
        assertThat(stopped.getPublicSession(tenant, "actor-a", files).capabilities().foregroundShell()).isNull();
        var fileTurn = transaction.execute(status -> stopped.submitTurn(tenant, "actor-a", "files-turn", files, input));
        assertThat(fileTurn).isNotNull();
        // A bound Session whose Workspace files admission is off must not
        // borrow the unbound arm: reds if the workspace()==null guard is
        // deleted from the capability disjunct.
        // 関連付け済みのセッションで Workspace ファイルの受付が無効なら、未関連付け用の分岐を使っては
        // ならない。機能判定の選択肢から workspace が null であるというガードを削ると失敗する。
        UnavailableHarnessConnector filesOffAttachments = new UnavailableHarnessConnector() {
            @Override
            public boolean isAvailable() { return true; }
            @Override
            public boolean isWorkspaceFilesAvailable() { return false; }
            @Override
            public boolean supportsInputAttachments() { return true; }
        };
        ManagedAgentService filesOff = new ManagedAgentService(disabled, new RequestDigests(), coordinator, filesOffAttachments, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(filesOff.getWebShellSession(tenant, "actor-a", files).capabilities().inputAttachments()).isFalse();
    }

    // 【補足】ストレージに移行フェンス（fence_operation_id）が立つと、新しいターン投入や名前変更は
    // 「Workspace execution authority is unavailable.」で拒否されるが、フェンス前に記録したターン・名前変更の再送は
    // 記録済み結果を返し続けること（クライアントの再試行が壊れない）を確認する。
    @Test
    void migrationFenceBlocksNewTurnsAndMutationsButPreservesReceipts() throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-migration", "storage-migration",
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-migration", "actor-a", true);
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore enabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var transaction = new TransactionTemplate(transactionManager);
        String digest = "sha256:" + "a".repeat(64);
        String session = transaction.execute(status -> enabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create-migration")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-migration", "."))
                .build())).sessionId();
        var original = transaction.execute(status -> enabled.insertTurnCommand(tenant, "SUBMIT_TURN",
                "original-turn", digest, session, List.of(Map.of("type", "text", "text", "go")), digest));
        jdbc.update("UPDATE ma_turn SET status = 'SUCCEEDED' WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        transaction.executeWithoutResult(status -> {
            enabled.beginSessionMutation(tenant, "RENAME_SESSION", "original-rename", digest, session,
                    SessionMutationKind.RENAME);
            enabled.completeSessionMutation(tenant, "RENAME_SESSION", "original-rename", session,
                    SessionMutationKind.RENAME, "original", null);
        });
        fenceStorage(tenant, "storage-migration");
        assertThat(transaction.execute(status -> enabled.insertTurnCommand(tenant, "SUBMIT_TURN",
                "original-turn", digest, session, List.of(), digest)).turnId()).isEqualTo(original.turnId());
        assertThat(transaction.execute(status -> enabled.beginSessionMutation(tenant, "RENAME_SESSION",
                "original-rename", digest, session, SessionMutationKind.RENAME)).replayed()).isTrue();
        assertThatThrownBy(() -> transaction.execute(status -> enabled.insertTurnCommand(tenant, "SUBMIT_TURN",
                "new-turn", digest, session, List.of(), digest))).isInstanceOf(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class)
                .hasMessage("Workspace execution authority is unavailable.");
        assertThatThrownBy(() -> transaction.execute(status -> enabled.beginSessionMutation(tenant, "RENAME_SESSION",
                "new-rename", digest, session, SessionMutationKind.RENAME))).isInstanceOf(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class)
                .hasMessage("Workspace execution authority is unavailable.");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                Long.class, tenant, session)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT title FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isEqualTo("original");
    }

    // 【補足】ワークスペース一覧 API（GET /v1/agents/workspaces と WebShell の workspaces/query）の検証。
    //   - 見えないワークスペース（権限なし）を除外してからページングする（limit=1 でも見える最初の 1 件が返る）。
    //   - 既定ワークスペースはページとは別枠（default_workspace）で返す。
    //   - カーソルは発行時の limit などに結び付いており、条件を変えた再利用は invalid_workspace_cursor。
    //   - 内部情報（物理 ID・設定/ポリシー参照）を応答に含めず、Cache-Control: no-store を付ける。
    //   - DRAINING は閲覧可だが作成不可、REMOVED の既定は null、権限削除後は 404。
    @Test
    void discoveryFiltersBeforePagingAndKeepsDefaultOutsidePage()
            throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "a-hidden", "physical-a");
        register(tenant, "b-visible", "physical-b");
        register(tenant, "c-readonly", "physical-c");
        register(tenant, "d-default", "physical-d");
        grant(tenant, "a-hidden", "other", true);
        grant(tenant, "b-visible", "actor-a", true);
        grant(tenant, "c-readonly", "actor-a", false);
        grant(tenant, "d-default", "actor-a", true);
        setDefaultWorkspace(tenant, "d-default");
        var response = mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .param("limit", "1"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].id")
                        .value("b-visible"))
                .andExpect(jsonPath("$.data[0].object")
                        .value("agent.workspace"))
                .andExpect(jsonPath("$.data[0].state").value("active"))
                .andExpect(jsonPath("$.default_workspace.id")
                        .value("d-default"))
                .andExpect(jsonPath("$.default_workspace.object")
                        .value("agent.workspace"))
                .andExpect(jsonPath("$.has_more").value(true))
                .andExpect(jsonPath("$.capabilities.workspace_binding")
                        .value(true))
                .andExpect(jsonPath("$.capabilities.workspace_context")
                        .value(false))
                .andReturn();
        assertThat(response.getResponse().getHeader("Cache-Control"))
                .contains("no-store");
        assertThat(response.getResponse().getContentAsString())
                .doesNotContain("physical-b", "config-b-visible",
                        "policy-b-visible");
        String cursor = mapper.readTree(response.getResponse()
                .getContentAsString()).get("next_cursor").asText();
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .param("limit", "1").param("cursor", cursor))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].id")
                        .value("c-readonly"))
                .andExpect(jsonPath("$.data[0].can_create_session")
                        .value(false));
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "other"))
                        .param("limit", "1").param("cursor", cursor))
                .andExpect(status().isBadRequest());
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .param("limit", "2").param("cursor", cursor))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code")
                        .value("invalid_workspace_cursor"));
        mvc.perform(post("/api/agent/web-shell/v1/workspaces/query")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(mapper.writeValueAsString(Map.of(
                                "limit", 2, "cursor", cursor))))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code")
                        .value("invalid_workspace_cursor"));
        String longActor = "界".repeat(36);
        grant(tenant, "b-visible", longActor, true);
        grant(tenant, "d-default", longActor, true);
        var longActorPage = mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, longActor))
                        .param("limit", "1"))
                .andExpect(status().isOk()).andReturn();
        String longActorCursor = mapper.readTree(longActorPage.getResponse()
                .getContentAsString()).get("next_cursor").asText();
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, longActor))
                        .param("limit", "1")
                        .param("cursor", longActorCursor))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].id")
                        .value("d-default"));
        mvc.perform(get("/v1/agents/workspaces/a-hidden")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isNotFound());
        mvc.perform(post("/api/agent/web-shell/v1/workspaces/query")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"limit\":1}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].workspaceId")
                        .value("b-visible"))
                .andExpect(jsonPath("$.data[0].state").value("active"))
                .andExpect(jsonPath("$.defaultWorkspace.workspaceId")
                        .value("d-default"))
                .andExpect(jsonPath("$.defaultWorkspace.state")
                        .value("active"));
        mvc.perform(post("/api/agent/web-shell/v1/workspaces/get")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceId\":\"b-visible\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.workspaceId").value("b-visible"))
                .andExpect(jsonPath("$.state").value("active"));
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant))
                .andExpect(status().isUnauthorized());
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor("another-tenant", "actor-a")))
                .andExpect(status().isForbidden());
        jdbc.update("UPDATE ma_workspace SET state = 'DRAINING'"
                + " WHERE tenant_id = ? AND workspace_id = ?", tenant,
                "b-visible");
        mvc.perform(get("/v1/agents/workspaces/b-visible")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.id").value("b-visible"))
                .andExpect(jsonPath("$.object").value("agent.workspace"))
                .andExpect(jsonPath("$.state").value("draining"))
                .andExpect(jsonPath("$.can_create_session").value(false));
        jdbc.update("UPDATE ma_workspace SET state = 'REMOVED'"
                + " WHERE tenant_id = ? AND workspace_id = ?", tenant,
                "d-default");
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.default_workspace").value((Object) null));
        jdbc.update("DELETE FROM ma_workspace_access"
                        + " WHERE tenant_id = ? AND workspace_id = ?",
                tenant, "b-visible");
        mvc.perform(get("/v1/agents/workspaces/b-visible")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isNotFound());
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(2))
                .andExpect(jsonPath("$.data[0].id")
                        .value("c-readonly"))
                .andExpect(jsonPath("$.data[1].id")
                        .value("d-default"));
        mvc.perform(post("/api/agent/web-shell/v1/workspaces/query")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(2))
                .andExpect(jsonPath("$.data[0].workspaceId")
                        .value("c-readonly"))
                .andExpect(jsonPath("$.data[1].workspaceId")
                        .value("d-default"));
    }

    // 【補足】ページサイズ limit は 1〜100。範囲外（0 と 101）は両ルートとも 400 になること。
    @ParameterizedTest
    @ValueSource(ints = {0, 101})
    void discoveryRejectsOutOfRangePageSizes(int limit) throws Exception {
        String tenant = UUID.randomUUID().toString();
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .param("limit", Integer.toString(limit)))
                .andExpect(status().isBadRequest());
        mvc.perform(post("/api/agent/web-shell/v1/workspaces/query")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(mapper.writeValueAsString(Map.of("limit", limit))))
                .andExpect(status().isBadRequest());
    }

    // 【補足】公開 API でのセッション作成時に、ワークスペースの束縛情報（テナント・世代・ストレージ・コンテキスト版数・
    // 設定参照・ダイジェストなど 7 項目）をセッションへ固定し、cwd_relative を正規化（services/./api → services/api）すること。
    // その後ワークスペースが世代 2・DRAINING に変わっても、同じキーの再送は元のセッションと束縛を返し、
    // 新しいキーは workspace_unavailable、主体なしは actor_required になることを確認する。
    @Test
    void publicCreationPinsSevenFieldBindingAndReplaysAfterRegistryChange()
            throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        String body = """
                {"agent_id":"qwen-code","input":[],
                 "workspace":{"workspace_id":"ws-a",
                              "cwd_relative":"services/./api"}}
                """;
        var first = mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "create-a")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.workspace.workspace_id")
                        .value("ws-a"))
                .andExpect(jsonPath("$.workspace.cwd_relative")
                        .value("services/api"))
                .andReturn();
        String sessionId = mapper.readTree(first.getResponse()
                .getContentAsString()).get("id").asText();
        ContextBinding binding = store.requireSession(tenant, sessionId)
                .workspace();
        assertThat(store.requireSession(tenant, sessionId).toolProfile())
                .isEqualTo("hosted-workspace-files/1");
        assertThat(binding.getTenantId()).isEqualTo(tenant);
        assertThat(binding.getWorkspaceGeneration()).isEqualTo(1);
        assertThat(binding.getStorageId()).isEqualTo("storage-a");
        assertThat(binding.getContextRevision()).isEqualTo(1);
        assertThat(binding.getContextConfigRef()).isEqualTo(
                "sha256:6ed28bc26a1bf7f36cb3943d200ca1352a29fcc5867683a8a62845f1d32d1cab");
        assertThat(binding.getContextDigest()).startsWith("sha256:");
        assertThat(jdbc.queryForObject("SELECT workspace_config_ref FROM"
                + " ma_session WHERE session_id = ?",
                String.class, sessionId)).isEqualTo("config-ws-a");
        assertThat(jdbc.queryForObject("SELECT workspace_policy_ref FROM"
                + " ma_session WHERE session_id = ?",
                String.class, sessionId)).isEqualTo("policy-ws-a");

        jdbc.update("UPDATE ma_workspace SET"
                        + " workspace_generation = 2, state = 'DRAINING'"
                        + " WHERE tenant_id = ? AND workspace_id = ?",
                tenant, "ws-a");
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "create-a")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.id").value(sessionId));
        assertThat(store.requireSession(tenant, sessionId).workspace())
                .isEqualTo(binding);
        assertThat(store.requireSession(tenant, sessionId).toolProfile())
                .isEqualTo("hosted-workspace-files/1");
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "create-b")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("workspace_unavailable"));
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "create-c")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.error.code").value("actor_required"));
    }

    // 【補足】ワークスペース権限の取り消しの検証。既定設定（ファイル機能無効）ではターン投入・名前変更が
    // workspace_unavailable で、受領記録も残らない。権限を削除すると、セッションの取得・一覧・items・events・
    // トランスクリプト・作成の再送（公開 API と WebShell 両方）・名前変更のすべてが 404（存在を隠す）になることを確認する。
    @Test
    void revocationHidesBoundSessionAndBlocksRetry() throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        String body = """
                {"agent_id":"qwen-code","input":[],
                 "workspace":{"workspace_id":"ws-a"}}
                """;
        var first = mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "create")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isAccepted()).andReturn();
        String sessionId = mapper.readTree(first.getResponse()
                .getContentAsString()).get("id").asText();
        mvc.perform(post("/v1/agents/sessions/" + sessionId + "/events")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "turn")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"type":"agent.session.input.message",
                                 "input":[{"type":"text","text":"hello"}]}
                                """))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("workspace_unavailable"));
        mvc.perform(patch("/v1/agents/sessions/" + sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "rename")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"title\":\"new title\"}"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("workspace_unavailable"));
        mvc.perform(get("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].id").value(sessionId));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_request_receipt WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ?"
                        + " AND session_id = ?", Integer.class, tenant,
                sessionId)).isZero();
        jdbc.update("DELETE FROM ma_workspace_access"
                        + " WHERE tenant_id = ? AND workspace_id = ?"
                        + " AND actor_id = ?", tenant, "ws-a",
                "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        for (String suffix : List.of("/items", "/events")) {
            mvc.perform(get("/v1/agents/sessions/" + sessionId + suffix)
                            .header(TenantContextFilter.HEADER, tenant)
                            .principal(actor(tenant, "actor-a")))
                    .andExpect(status().isNotFound());
        }
        mvc.perform(post("/api/agent/web-shell/v1/transcript/query")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(mapper.writeValueAsString(Map.of("sessionId", sessionId))))
                .andExpect(status().isNotFound());
        mvc.perform(get("/v1/agents/sessions/" + sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isNotFound());
        mvc.perform(get("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data").isEmpty());
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "create")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isNotFound());
        // The WebShell create route has no post-service re-read that could
        // mask the replay probe: with the grant revoked, the recorded
        // creation command must answer 404 here, never a 202 replay.
        // WebShell の作成ルートはサービス呼び出し後に再読み取りしないため、再実行の判定を隠せない。
        // 許可を取り消した後は、記録済み作成コマンドへの応答は 404 であり、202 の再生を返してはなら
        // ない。
        mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"idempotencyKey":"create",
                                 "agentId":"qwen-code","input":[],
                                 "workspace":{"workspaceId":"ws-a"}}
                                """))
                .andExpect(status().isNotFound());
        mvc.perform(patch("/v1/agents/sessions/" + sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "rename")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"title\":\"new title\"}"))
                .andExpect(status().isNotFound());
        assertThatThrownBy(() -> service.renameSession(tenant, "actor-a",
                "invalid-rename", sessionId, ""))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("session_not_found"));
    }

    // 【補足】記録済みのターン投入（submit）の再生は、そのセッションに権限のある作成者だけに返すことの確認。
    // 同じテナントの別 OPERATOR（actor-b）には本文の同異にかかわらず workspace_unavailable、
    // 権限のない actor-c には session_not_found を返す。
    @Test
    void aRecordedSubmitAnswersOnlyToAnActorAuthorizedForTheSession() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a",
                        "."))
                .build())
                .sessionId();
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        UnavailableHarnessConnector harness =
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isAvailable() {
                        return true;
                    }

                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return true;
                    }
                };
        ManagedAgentService service = new ManagedAgentService(gated,
                new RequestDigests(), mock(HarnessCoordinator.class), harness,
                registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        // The plain store instance is no Spring proxy, so its @Transactional
        // boundaries come from the template.
        // 直接生成したストアは Spring プロキシではないため、@Transactional の境界はテンプレートで設定
        // する。
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        List<InputBlock> input = List.of(new InputBlock("text", "go"));
        transaction.executeWithoutResult(status -> assertThat(
                service.submitTurn(tenant, "actor-a", "submit", sessionId,
                        input).replayed()).isFalse());
        // The creator's own retry replays the recorded outcome.
        // 作成者自身の再試行では記録済みの結果を再生する。
        transaction.executeWithoutResult(status -> assertThat(
                service.submitTurn(tenant, "actor-a", "submit", sessionId,
                        input).replayed()).isTrue());

        // A second actor in the same tenant must never see it — not with
        // the same body, and not with a different one (which would turn the
        // 409 into an oracle confirming the key is live).
        // 同じテナントの別の実行主体には、本文が同じでも異なっても結果を見せてはならない。
        // 本文違いのときだけ 409 を返すと、そのキーが現存することを確認できてしまう。
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.submitTurn(tenant, "actor-b",
                        "submit", sessionId, input))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("workspace_unavailable")));
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.submitTurn(tenant, "actor-b",
                        "submit", sessionId, List.of(new InputBlock("text",
                                "other"))))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("workspace_unavailable")));
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.submitTurn(tenant, "actor-c",
                        "submit", sessionId, input))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("session_not_found")));
    }

    // 【補足】ワークスペースに紐付いたセッションを削除した後でも、作成者による名前変更の再送は、削除前の状態
    // （closed）を含む記録済み結果を返すこと。作成者以外・権限なしの主体には session_not_found を返すことを確認する。
    @Test
    void aBoundRenameReplaysItsRecordedOutcomeAfterTheSessionWasDeleted() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a",
                        "."))
                .build())
                .sessionId();
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        UnavailableHarnessConnector harness =
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isAvailable() {
                        return true;
                    }

                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return true;
                    }

                    @Override
                    public Attachment createOrLoad(String tenantId,
                            String sessionId, boolean loadExisting) {
                        return new Attachment("boot");
                    }

                    @Override
                    public boolean supportsFencedTitles() {
                        return true;
                    }

                    @Override
                    public void rename(String tenantId, String sessionId,
                            String title) {
                    }
                };
        ManagedAgentService service = new ManagedAgentService(gated,
                new RequestDigests(), mock(HarnessCoordinator.class), harness,
                registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-a", "rename", sessionId,
                        "new title").replayed()).isFalse());

        // The delete flow's durable footprint for a bound Session: the
        // operation row records the last-visible status — CLOSED or
        // ARCHIVED, the two pre-delete states a bound delete admits — and
        // the Session row becomes a tombstone.
        // 関連付け済みセッションの削除で残る永続状態を確認する。操作行は最後に可視だった CLOSED または
        // ARCHIVED を記録し、セッション行は削除済みを示す行になる。この 2 状態が関連付け済みセッションで
        // 削除を受け付ける開始状態である。
        recordDelete(tenant, sessionId, "CLOSED");

        // The recorded rename answers with the Session as last visible —
        // its pre-delete status — rather than a 404 or a 409.
        // 記録済みの名前変更は 404 や 409 ではなく、最後に参照できた削除前のセッション状態を返す。
        transaction.executeWithoutResult(status -> {
            var replay = service.renameSession(tenant, "actor-a", "rename",
                    sessionId, "new title");
            assertThat(replay.replayed()).isTrue();
            assertThat(replay.body().status()).isEqualTo("closed");
        });

        // The outcome answers only to the Session's own actor: on a
        // tombstone a readable non-creator meets the reads' not-found —
        // workspace_unavailable is the live-Session refusal — and an actor
        // without a grant gets the same not-found.
        // 結果を返すのはそのセッション自身の実行主体に限る。削除済みの行を読める作成者以外の主体には、
        // 読み取り時と同じ未検出を返す。workspace_unavailable は生存中のセッションでの拒否である。
        // 許可を持たない主体も同じ未検出となる。
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.renameSession(tenant,
                        "actor-b", "rename", sessionId, "new title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("session_not_found")));
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.renameSession(tenant,
                        "actor-c", "rename", sessionId, "new title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("session_not_found")));
    }

    // The settle arm answers a recorded outcome through the same TOCTOU
    // window as the COMPLETED read-back below it: a non-creator OPERATOR
    // whose pre-read missed the recorder's row must meet the same creator
    // gate there, never a 200 the COMPLETED arm refuses with 409.
    // 確定処理（settle）の分岐は、その下の COMPLETED 読み戻しと同じ TOCTOU（確認時と使用時のずれ）の
    // 時間窓を通って記録済みの結果を返す。事前読み取りで記録者の行を見逃した、作成者でない OPERATOR も、
    // そこで同じ作成者ゲートに当たらなければならない。COMPLETED の分岐が 409 で拒否するのに、こちらで
    // 200 を返すことがあってはならない。
    // 【補足】Mockito の delegatesTo で本物のストアに委譲するモック（racing）を作り、findCommand の初回だけ
    // 「行が無い」と返させることで、「事前確認の後に別の主体がコミットした」競合タイミングを再現している。
    @Test
    void theSettleArmKeepsTheCreatorGateForANonCreatorOperator() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a",
                        "."))
                .build())
                .sessionId();
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        UnavailableHarnessConnector harness =
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isAvailable() {
                        return true;
                    }

                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return true;
                    }

                    @Override
                    public Attachment createOrLoad(String tenantId,
                            String sessionId, boolean loadExisting) {
                        return new Attachment("boot");
                    }

                    @Override
                    public boolean supportsFencedTitles() {
                        return true;
                    }

                    @Override
                    public void rename(String tenantId, String sessionId,
                            String title) {
                    }
                };
        // actor-a settles the rename synchronously; the receipt is COMPLETED
        // before actor-b's raced call below.
        // actor-a は名前変更を同期的に確定する。下の actor-b の呼び出しと競合する時点では、受領記録は
        // COMPLETED となっている。
        ManagedAgentService recorder = new ManagedAgentService(gated,
                new RequestDigests(), mock(HarnessCoordinator.class), harness,
                registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        transaction.executeWithoutResult(status -> assertThat(
                recorder.renameSession(tenant, "actor-a", "rename", sessionId,
                        "new title").replayed()).isFalse());
        com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore racing =
                mock(com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore.class,
                        org.mockito.AdditionalAnswers.delegatesTo(gated));
        // actor-b's pre-read misses the row the recorder committed after
        // it in the raced timeline; every later read sees the row.
        // 競合した時系列では、actor-b の事前読み取りは、その後に記録者がコミットした行を見逃す。それ以降の
        // 読み取りではすべてその行が見える。（AtomicBoolean.compareAndSet で「最初の 1 回だけ」空を返す）
        java.util.concurrent.atomic.AtomicBoolean preRead =
                new java.util.concurrent.atomic.AtomicBoolean(true);
        org.mockito.Mockito.doAnswer(call -> {
            if (preRead.compareAndSet(true, false)) {
                return java.util.Optional.empty();
            }
            return gated.findCommand(call.getArgument(0),
                    call.getArgument(1), call.getArgument(2));
        }).when(racing).findCommand(
                org.mockito.ArgumentMatchers.anyString(),
                org.mockito.ArgumentMatchers.anyString(),
                org.mockito.ArgumentMatchers.anyString());
        ManagedAgentService settleService = new ManagedAgentService(racing,
                new RequestDigests(), mock(HarnessCoordinator.class), harness,
                registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        // Through the settle arm: the live-Session creator refusal, not a
        // 200 carrying the recorder's outcome. The pre-read missed the row,
        // so the settlement's own replay-owner gate must refuse actor-b.
        // 確定処理の分岐を通った場合、返すのは生存中セッションの作成者による拒否であり、記録者の結果を
        // 載せた 200 ではない。事前読み取りは行を見逃したので、確定処理自身の「再生の所有者」ゲートが
        // actor-b を拒否しなければならない。
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> settleService.renameSession(tenant,
                        "actor-b", "rename", sessionId, "new title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getStatus()).isEqualTo(409);
                            assertThat(error.getCode())
                                    .isEqualTo("workspace_unavailable");
                        }));
        assertThat(store.findCommand(tenant, "RENAME_SESSION", "rename")
                .orElseThrow().status()).isEqualTo("COMPLETED");
        // The COMPLETED arm answers the identical request identically.
        // COMPLETED の分岐でも同じ要求には同じ応答を返す。
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> settleService.renameSession(tenant,
                        "actor-b", "rename", sessionId, "new title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getStatus()).isEqualTo(409);
                            assertThat(error.getCode())
                                    .isEqualTo("workspace_unavailable");
                        }));
        // The recorder still replays its own completed outcome.
        // 記録した本人は引き続き自身の完了済みの結果を再生できる。
        transaction.executeWithoutResult(status -> {
            var replay = settleService.renameSession(tenant, "actor-a",
                    "rename", sessionId, "new title");
            assertThat(replay.replayed()).isTrue();
            assertThat(replay.body().metadata().get("title"))
                    .isEqualTo("new title");
        });
    }

    // The grant-less arm of the rename replay gate: with the key recorded
    // as a completed rename of the Session, every title shape — over-long,
    // blank, control-bearing — must answer the same 404 a fresh key
    // answers, never the invalid_title the digest evaluation would throw
    // ahead of the actor gates.
    // 名前変更の再生ゲートのうち「許可を持たない主体」の分岐。キーがこのセッションの完了済み名前変更として
    // 記録されていても、タイトルが長すぎる・空・制御文字を含むなどどんな形でも、新しいキーと同じ 404 を
    // 返さなければならない。主体のゲートより先にダイジェスト評価が投げる invalid_title を返してはならない。
    // 【補足】応答が違うと、権限の無い主体が「そのキーやセッションが存在する」ことを推測できてしまう（情報漏えい）。
    @Test
    void aRecordedRenameAnswers404ToAGrantlessActorForEveryTitleShape() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a",
                        "."))
                .build())
                .sessionId();
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        UnavailableHarnessConnector harness =
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isAvailable() {
                        return true;
                    }

                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return true;
                    }

                    @Override
                    public Attachment createOrLoad(String tenantId,
                            String sessionId, boolean loadExisting) {
                        return new Attachment("boot");
                    }

                    @Override
                    public boolean supportsFencedTitles() {
                        return true;
                    }

                    @Override
                    public void rename(String tenantId, String sessionId,
                            String title) {
                    }
                };
        ManagedAgentService service = new ManagedAgentService(gated,
                new RequestDigests(), mock(HarnessCoordinator.class), harness,
                registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-a", "rename", sessionId,
                        "new title").replayed()).isFalse());

        // actor-z holds no grant row at all: the recorded key and a fresh
        // key answer alike for every title shape.
        // actor-z には許可行が一切ない。どの形式のタイトルでも、記録済みキーと新しいキーで同じ応答と
        // なる。
        for (String title : new String[] {"t".repeat(300), "",
                "bad\ntitle", "new title"}) {
            assertNotFound(service, transaction, tenant, sessionId, "rename",
                    title);
            assertNotFound(service, transaction, tenant, sessionId, "fresh",
                    title);
        }
    }

    private void assertNotFound(ManagedAgentService service,
            TransactionTemplate transaction, String tenant, String sessionId,
            String key, String title) {
        transaction.executeWithoutResult(status -> assertThatThrownBy(
                () -> service.renameSession(tenant, "actor-z", key, sessionId,
                        title))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus())
                            .isEqualTo(HttpStatus.NOT_FOUND.value());
                    assertThat(error.getCode())
                            .isEqualTo("session_not_found");
                }));
    }

    // The rename key is tenant-global — its SESSION_COMMAND receipt is
    // keyed by (tenant, operation, idempotency key), with no session and no
    // actor — so a key actor-a's Session X consumed is not actor-b's request
    // for his own Session Y, and the replay probe must not fire on it. The
    // fall-through answers idempotency_conflict, which tells the client to
    // retry under a fresh key; the pre-guard probe instead ran the actor
    // gate against the recorded Session X and answered session_not_found for
    // a Session that exists and is actor-b's.
    // 名前変更のキーはテナント全体で共通である。SESSION_COMMAND の受領記録は（テナント、操作、冪等キー）を
    // キーとし、セッションや主体を含まない。そのため actor-a のセッション X が消費したキーは、actor-b が自分の
    // セッション Y に対して送った要求ではなく、再生の判定を発動させてはならない。判定をすり抜けた先では
    // idempotency_conflict を返し、クライアントに新しいキーでの再試行を促す。以前のガード前の判定は、記録済みの
    // セッション X に対して主体ゲートを実行してしまい、実在する actor-b 自身のセッションに session_not_found を返していた。
    @Test
    void aKeyConsumedByAnotherSessionAnswersIdempotencyConflict() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        register(tenant, "ws-b", "storage-b",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-b", "actor-b", true);
        String sessionX = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create-x")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build()).sessionId();
        String sessionY = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-b")
                .idempotencyKey("create-y")
                .requestDigest("sha256:" + "b".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-b", "."))
                .build()).sessionId();
        ManagedAgentService service = boundServiceWithWorkingHarness();
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-a", "rename", sessionX,
                        "new title").replayed()).isFalse());

        // Same key and same title, but a different Session: not the
        // recorded request, so no replay — and Y keeps its title.
        // キーとタイトルが同じでも、セッションが違えば記録済みの要求には該当しない。再生は行わず、Y
        // のタイトルは変わらない。
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.renameSession(tenant,
                        "actor-b", "rename", sessionY, "new title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getCode())
                                    .isEqualTo("idempotency_conflict");
                            assertThat(error.getStatus())
                                    .isEqualTo(HttpStatus.CONFLICT.value());
                        }));
        assertThat(jdbc.queryForObject(
                "SELECT title FROM ma_session WHERE tenant_id = ?"
                        + " AND session_id = ?",
                String.class, tenant, sessionY)).isNull();
    }

    // The recorded rename's actor gate covers the UNFINISHED row too, not
    // only the completed outcome: the settlement compares key, Session and
    // digest, never the actor, so without the gate a non-recorder OPERATOR
    // replaying the key while the row is PENDING would settle the recorder's
    // command to COMPLETED and answer 200 replayed — the recorded outcome
    // the contract reserves for the actor who recorded it.
    // 記録済み名前変更の主体ゲートは、完了済みの結果だけでなく未完了（UNFINISHED）の行にも及ぶ。確定処理は
    // キー・セッション・ダイジェストを比較するが主体は比較しないので、ゲートがないと、行が PENDING の間に
    // 記録者以外の OPERATOR がキーを再送すると、記録者のコマンドを COMPLETED に確定させて「200 replayed」を
    // 返してしまう。この記録済みの結果は、契約上それを記録した主体だけに返すものである。
    @Test
    void aPendingRenameReplayKeepsTheRecorderGate() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a",
                        "."))
                .build())
                .sessionId();
        ManagedAgentService service = boundServiceWithWorkingHarness();
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        // The recorder's unfinished row, written exactly as the service
        // writes it but never driven to completion. The autowired store
        // runs the default workspace-disabled profile, whose rename gate
        // refuses, so the row is written through an enabled one.
        // 記録者の未完了の行。サービスが書くのとまったく同じ形で書くが、完了までは進めない。自動配線された
        // ストアは既定の「ワークスペース無効」設定で動き、名前変更ゲートが拒否するため、有効化した設定の
        // ストア経由で行を書く。
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String digest = new RequestDigests().digest(Map.of("sessionId",
                sessionId, "title", "new title"));
        transaction.executeWithoutResult(status -> gated.beginSessionMutation(
                tenant, "RENAME_SESSION", "rename", digest, sessionId,
                SessionMutationKind.RENAME, "actor-a"));

        // The non-recorder OPERATOR's same-title replay meets the same
        // refusal the completed outcome answers, and the recorder's row
        // stays untouched.
        // 記録者以外の OPERATOR が同じタイトルで再送しても、完了済みの結果と同じ拒否を返し、記録者の行を
        // 変更しない。
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.renameSession(tenant,
                        "actor-b", "rename", sessionId, "new title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getStatus())
                                    .isEqualTo(HttpStatus.CONFLICT.value());
                            assertThat(error.getCode())
                                    .isEqualTo("workspace_unavailable");
                        }));
        assertThat(jdbc.queryForObject("SELECT state FROM"
                        + " ma_request_receipt WHERE namespace ="
                        + " 'SESSION_COMMAND' AND tenant_id = ?"
                        + " AND operation = 'RENAME_SESSION'"
                        + " AND idempotency_key = ?", String.class,
                tenant, "rename")).isEqualTo("PENDING");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_operation WHERE operation_kind = 'RENAME'"
                        + " AND tenant_id = ? AND session_id = ?",
                Integer.class, tenant, sessionId)).isZero();

        // The recorder's own retry resumes the settlement to completion.
        // 記録者自身の再試行は確定処理を再開し、完了させる。
        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-a", "rename", sessionId,
                        "new title").replayed()).isTrue());
        assertThat(jdbc.queryForObject("SELECT title FROM"
                        + " ma_session WHERE tenant_id = ?"
                        + " AND session_id = ?", String.class, tenant,
                sessionId)).isEqualTo("new title");
    }

    // A different-title replay of the same unfinished row answers the
    // uniform refusal too: without the gate, beginSessionMutation's
    // idempotency_conflict names the live key the answer must keep hidden.
    // 同じ未完了の行に対して別のタイトルで再送した場合も、一律の拒否を返す。ゲートがないと
    // beginSessionMutation の idempotency_conflict が、応答で隠すべき有効なキーの存在を明かしてしまう。
    @Test
    void aPendingRenameReplayWithADifferentTitleKeepsTheUniformRefusal() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a",
                        "."))
                .build())
                .sessionId();
        ManagedAgentService service = boundServiceWithWorkingHarness();
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String digest = new RequestDigests().digest(Map.of("sessionId",
                sessionId, "title", "new title"));
        transaction.executeWithoutResult(status -> gated.beginSessionMutation(
                tenant, "RENAME_SESSION", "rename", digest, sessionId,
                SessionMutationKind.RENAME, "actor-a"));

        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.renameSession(tenant,
                        "actor-b", "rename", sessionId, "other title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getStatus())
                                    .isEqualTo(HttpStatus.CONFLICT.value());
                            assertThat(error.getCode())
                                    .isEqualTo("workspace_unavailable");
                        }));
    }

    // 【補足】ワークスペース指定を省略して作成すると既定ワークスペース（ws-a）が使われる。その後既定を ws-b に
    // 変えても、同じキーの再送は元の ws-a のセッションを返し、新しいキーだけが ws-b になる。
    // ダイジェスト違いの再送は idempotency_conflict。
    @Test
    void retryOfOmittedSelectionKeepsOriginalDefault() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        register(tenant, "ws-b", "storage-b");
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-b", "actor-a", true);
        setDefaultWorkspace(tenant, "ws-a");
        var first = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("key")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .build());
        setDefaultWorkspace(tenant, "ws-b");
        var retry = store.replayWorkspaceSessionCommand(tenant, "actor-a",
                "key", "sha256:" + "a".repeat(64));
        assertThat(retry.sessionId()).isEqualTo(first.sessionId());
        assertThat(store.requireSession(tenant, first.sessionId())
                .workspace().getWorkspaceId()).isEqualTo("ws-a");
        var second = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("new-key")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .build());
        assertThat(store.requireSession(tenant, second.sessionId())
                .workspace().getWorkspaceId()).isEqualTo("ws-b");
        assertThatThrownBy(() -> store.replayWorkspaceSessionCommand(tenant,
                "actor-a", "key", "sha256:" + "b".repeat(64)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("idempotency_conflict"));
    }

    // 【補足】エージェントのリビジョンが 1 → 2 に上がった後でも、リビジョン 1 を要求した作成の再送は
    // （リビジョン検査より先に）記録済み結果を返す。新しいキーでリビジョン 1 を要求すると unsupported_feature。
    @Test
    void boundRetriesReplayBeforeCheckingTheRevision() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        WorkspaceSelection selection = new WorkspaceSelection("ws-a", ".");
        String digest = "sha256:" + "a".repeat(64);
        var first = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("key")
                .requestDigest(digest)
                .agentId("qwen-code")
                .requestedRevision("1")
                .selection(selection)
                .build());
        ManagedAgentProperties changed = new ManagedAgentProperties();
        changed.setAgentRevision("2");
        ManagedAgentStore upgraded = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, changed, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());

        assertThat(upgraded.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("key")
                .requestDigest(digest)
                .agentId("qwen-code")
                .requestedRevision("1")
                .selection(selection)
                .build()).sessionId()).isEqualTo(first.sessionId());
        assertThatThrownBy(() -> upgraded.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("new-key")
                .requestDigest(digest)
                .agentId("qwen-code")
                .requestedRevision("1")
                .selection(selection)
                .build()))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("unsupported_feature"));
    }

    // 【補足】既定設定（ワークスペースファイル無効）のストアを、サービス層を飛ばして直接呼んでも、
    // 入力付きの作成・ターン投入・キャンセル・名前変更の開始/完了がすべて workspace_unavailable で拒否され、
    // ターンや受領記録が書かれないこと（防御の二重化: サービスの検査をすり抜けてもストアが止める）。
    @Test
    void storeCannotCreateOrDispatchBoundTurnsWhenServiceIsBypassed() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        var selection = new WorkspaceSelection("ws-a", ".");
        List<Map<String, Object>> input = List.of(
                Map.of("type", "text", "text", "go"));
        assertThatThrownBy(() -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("nonempty")
                .requestDigest("digest")
                .agentId("qwen-code")
                .input(input)
                .payloadDigest("payload")
                .selection(selection)
                .build()))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("workspace_unavailable"));
        var created = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("empty")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(selection)
                .build());
        String sessionId = created.sessionId();
        assertThatThrownBy(() -> store.insertTurnCommand(tenant, "SUBMIT",
                "turn", "digest", sessionId, input, "payload"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("workspace_unavailable"));
        assertThatThrownBy(() -> store.insertCancelCommand(tenant, "CANCEL",
                "cancel", "digest", sessionId, "turn-id"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("workspace_unavailable"));
        assertThatThrownBy(() -> store.beginSessionMutation(tenant,
                "RENAME", "rename", "digest", sessionId,
                SessionMutationKind.RENAME))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("workspace_unavailable"));
        assertThatThrownBy(() -> store.completeSessionMutation(tenant,
                "RENAME", "rename", sessionId, SessionMutationKind.RENAME,
                "new title", "boot"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_turn WHERE tenant_id = ?",
                Integer.class, tenant)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_request_receipt WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ?",
                Integer.class, tenant)).isZero();
    }

    // An out-of-enum stored role — reachable only by an out-of-band write
    // past V53's CHECK — fails closed at the unfiltered role reads: the
    // plain access read answers NONE (the invisible-404 shape a caller
    // already meets below a valid role) and creation keeps its domain
    // 404, instead of a valueOf IllegalArgumentException surfacing a 500.
    // 保存済みのロールが列挙値の範囲外なら、ロールをあらかじめ絞らない読み取りでも権限を与えない。
    // この値が存在し得るのは V53 の CHECK 制約を経由しない外部の書き込みがあった場合だけである。
    // 通常のアクセス読み取りは NONE とし、有効なロールに満たない呼び出し元がすでに受ける、存在を明かさ
    // ない 404 と同じ扱いにする。作成もそのドメインの 404 を維持し、valueOf の
    // IllegalArgumentException による 500 を返さない。
    @Test
    void anOutOfEnumStoredRoleFailsClosedAtEveryRoleRead() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        String digest = "sha256:" + "a".repeat(64);
        store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build());
        jdbc.update("ALTER TABLE ma_workspace_access DROP CONSTRAINT ck_ma_access_role");
        try {
            jdbc.update("UPDATE ma_workspace_access SET role = 'BROKEN'"
                            + " WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                    tenant, "ws-a", "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
            assertThat(registry.accessOf(tenant, "actor-a", "ws-a"))
                    .isEqualTo(com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess.NONE);
            assertThat(registry.canRead(tenant, "actor-a", "ws-a")).isFalse();
            assertRefused(() -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId(tenant)
                    .actorId("actor-a")
                    .idempotencyKey("create-2")
                    .requestDigest(digest)
                    .agentId("qwen-code")
                    .selection(new WorkspaceSelection("ws-a", "."))
                    .build()),
                    "workspace_not_found");
        } finally {
            jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'"
                            + " WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                    tenant, "ws-a", "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
            String constraint = com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.ddl()
                    .lines().filter(line -> line.contains("CONSTRAINT ck_ma_access_role CHECK"))
                    .findFirst().orElseThrow().trim().replaceFirst(",$", "");
            jdbc.update("ALTER TABLE ma_workspace_access ADD " + constraint);
        }
    }

    // 【補足】セッション行の owner/creator が NULL（異常データ）なら、誰もセッション所有者とみなさない（fail closed）。
    @Test
    void aSessionWithNoPersistedOwnerFailsClosed() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        String digest = "sha256:" + "a".repeat(64);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
        jdbc.update("UPDATE ma_session SET owner_actor_key ="
                + " NULL, creator_actor_key = NULL WHERE tenant_id = ?"
                + " AND session_id = ?", tenant, sessionId);
        assertThat(registry.isSessionOwner(tenant, "actor-a", sessionId))
                .isFalse();
        assertThat(registry.isSessionOwner(tenant, "actor-b", sessionId))
                .isFalse();
    }

    // 【補足】ワークスペースファイル機能を有効にしたストアでの、作成者による 2 回目以降のターン投入の検証。
    // createdSession() は「その主体がこのセッションを作ったか」だけを判定し、別テナント・別セッションでは false。
    // 有効化ストアではターン投入・名前変更・キャンセルは通るが、アーカイブ解除は引き続き拒否される。
    @Test
    void enabledStoreAdmitsALaterTurnForTheBoundSessionCreator() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        String digest = "sha256:" + "a".repeat(64);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
        List<Map<String, Object>> input = List.of(
                Map.of("type", "text", "text", "again"));

        // The creator lookup gates the service; other readers are not creators.
        // サービスの利用可否は作成者の照会結果で判定する。他の読み取り可能な主体は作成者として扱わない。
        assertThat(registry.createdSession(tenant, "actor-a", sessionId))
                .isTrue();
        assertThat(registry.createdSession(tenant, "actor-b", sessionId))
                .isFalse();
        assertThat(registry.createdSession(UUID.randomUUID().toString(),
                "actor-a", sessionId)).isFalse();
        // The lookup pins this Session, not any bound Session the actor
        // created in the tenant: actor-b's own Session does not admit
        // actor-a, and vice versa.
        // 照会はテナント内でその主体が作成した任意の関連付け済みセッションではなく、対象セッション自身を
        // 指定する。actor-b のセッションは actor-a を受け付けず、その逆も同様である。
        String otherSession = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-b")
                .idempotencyKey("create-b")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
        assertThat(registry.createdSession(tenant, "actor-a", otherSession))
                .isFalse();

        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        var admission = transaction.execute(status ->
                gated.insertTurnCommand(tenant, "SUBMIT", "later", digest,
                        sessionId, input, digest));
        assertThat(admission.sessionId()).isEqualTo(sessionId);
        assertThat(admission.turnId()).isNotBlank();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_turn WHERE tenant_id = ?"
                        + " AND session_id = ?",
                Integer.class, tenant, sessionId)).isEqualTo(1);
        // Unarchive stays gated for bound Sessions even under the opt-in.
        // It throws before any command row is written, so the rename probe
        // after it cannot collide with a leftover PENDING operation.
        // オプトインが有効でも、ワークスペースに関連付いたセッションのアーカイブ解除は拒否する。
        // コマンド行の書き込み前に例外となるので、後の名前変更の検査が残存する PENDING 操作と競合する
        // ことはない。
        assertThatThrownBy(() -> transaction.execute(status ->
                gated.beginSessionMutation(tenant, "UNARCHIVE_SESSION",
                        "unarchive-1", digest, sessionId,
                        SessionMutationKind.UNARCHIVE)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("workspace_unavailable"));
        // Rename is the one lifecycle-adjacent mutation the enabled store
        // opens for a bound Session: it begins PENDING and completes with
        // the new title.
        // 有効化したストアが関連付け済みセッションに許可するライフサイクルに近い更新は、名前変更だけで
        // ある。PENDING で始まり、新しいタイトルで完了する。
        var rename = transaction.execute(status ->
                gated.beginSessionMutation(tenant, "RENAME_SESSION",
                        "rename-1", digest, sessionId,
                        SessionMutationKind.RENAME));
        assertThat(rename.status()).isEqualTo("PENDING");
        assertThat(transaction.execute(status ->
                gated.completeSessionMutation(tenant, "RENAME_SESSION",
                        "rename-1", sessionId, SessionMutationKind.RENAME,
                        "renamed title", "boot")).title())
                .isEqualTo("renamed title");
        // Cancel stays open for a bound Session under the opt-in.
        // オプトインを有効にした関連付け済みセッションでは、引き続きキャンセルできる。
        assertThat(gated.insertCancelCommand(tenant, "CANCEL", "cancel-1",
                digest, sessionId, admission.turnId()).turnId())
                .isEqualTo(admission.turnId());
    }

    // 【補足】後続ターンを受け付けるかは、セッション作成時に固定した「エージェント」と「プロファイル参照（設定/ポリシー）」で
    // 判定することの確認。保存済みエージェント定義に固定したセッション（pinned）と、規定のプロファイル参照を持つ
    // qwen-code のセッション（control）は受付可、プロファイル参照がずれたセッション（drifted）は不可。
    // ハーネスがファイル機能を提供しない（UnavailableHarnessConnector の既定）サービスから見ると control も不可。
    @Test
    void boundLaterTurnAdmissionReadsTheAgentPinAndFrozenProfile() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        String digest = "sha256:" + "a".repeat(64);
        // A Session pinned to a compiled stored definition (D8c-1) passes
        // the later-Turn gate exactly like qwen-code.
        // 保存済み定義をコンパイルして固定したセッション（D8c-1）は、qwen-code と同じく後続ターンの受付
        // 判定を通る。
        String agentId = "agent_" + "b".repeat(32);
        new JdbcManagedAgentDefinitionStore(jdbc, new RequestDigests()).create(tenant, "def",
                "def-digest", agentId, "c".repeat(64),
                "{\"model\":{},\"instructions\":\"\","
                        + "\"tools\":[{\"type\":\"hosted_profile\","
                        + "\"profile\":\"hosted-workspace-files/1\"}],"
                        + "\"permission_policy\":{}}", 1L);
        String pinnedId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest(digest)
                .agentId(agentId)
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
        // A Session whose snapshotted profile refs are not the frozen pair
        // is refused too, even with the qwen-code agent.
        // セッションに保存したプロファイル参照が固定済みの組と異なれば、エージェントが qwen-code
        // でも拒否する。
        register(tenant, "ws-drift", "storage-drift");
        grant(tenant, "ws-drift", "actor-a", true);
        String driftedId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create-drift")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-drift", "."))
                .build())
                .sessionId();
        String controlId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create-control")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
        UnavailableHarnessConnector enabledHarness =
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return true;
                    }
                };
        ManagedAgentService enabled = new ManagedAgentService(store,
                new RequestDigests(), null, enabledHarness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());

        assertThat(enabled.getWebShellSession(tenant, "actor-a", pinnedId)
                .capabilities().workspaceTurns()).isTrue();
        assertThat(enabled.getWebShellSession(tenant, "actor-a", driftedId)
                .capabilities().workspaceTurns()).isFalse();
        assertThatThrownBy(() -> enabled.submitTurn(tenant, "actor-a",
                "later", driftedId,
                List.of(new InputBlock("text", "go"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("workspace_unavailable"));
        // The same shape on the frozen profile with the qwen-code agent
        // stays admitted.
        // 同じ形でも、固定済みのプロファイルと qwen-code エージェントの組み合わせなら引き続き
        // 受け付ける。
        assertThat(enabled.getWebShellSession(tenant, "actor-a", controlId)
                .capabilities().workspaceTurns()).isTrue();
        ManagedAgentService disabled = new ManagedAgentService(store,
                new RequestDigests(), null, new UnavailableHarnessConnector(), registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(disabled.getWebShellSession(tenant, "actor-a", controlId)
                .capabilities().workspaceTurns()).isFalse();
    }

    // 【補足】名前変更時のハーネスへの通知が失敗（4xx）しても、DB のタイトル更新と受領記録の完了は成立し、
    // PENDING が残って次の名前変更を妨げないこと（通知はベストエフォート）。
    @Test
    void aFailedTitleNotificationStillCompletesTheRenameAndAdmitsTheNextOne() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        String digest = "sha256:" + "a".repeat(64);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        // A Harness that lost the Session answers the notification with a
        // 4xx (a HarnessHttpFailure). The notification is best-effort, so the
        // rename still completes synchronously.
        // セッションを失った Harness は通知に 4xx（HarnessHttpFailure）を返す。通知は可能な範囲で行う
        // ため、名前変更自体は同期的に完了する。
        HarnessHttpFailure lost = mock(HarnessHttpFailure.class);
        UnavailableHarnessConnector harness =
                new UnavailableHarnessConnector() {
                    private int renames;

                    @Override
                    public boolean isAvailable() {
                        return true;
                    }

                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return true;
                    }

                    @Override
                    public Attachment createOrLoad(String tenantId,
                            String sessionId, boolean loadExisting) {
                        return new Attachment("boot");
                    }

                    @Override
                    public boolean supportsFencedTitles() {
                        return true;
                    }

                    @Override
                    public void rename(String tenantId, String sessionId,
                            String title) {
                        if (renames++ == 0) {
                            throw lost;
                        }
                    }
                };
        ManagedAgentService service = new ManagedAgentService(gated,
                new RequestDigests(), null, harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);

        // The lost notification never fails the request: the SQL title is
        // already durable, so the rename answers 200 and its receipt completes.
        // 通知を失っても要求は失敗しない。SQL のタイトルはすでに永続化されているので、名前変更は 200
        // を返し、受領記録は完了する。
        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-a", "rename-1", sessionId,
                        "first").replayed()).isFalse());
        assertThat(jdbc.queryForObject("SELECT title FROM"
                        + " ma_session WHERE tenant_id = ?"
                        + " AND session_id = ?", String.class, tenant,
                sessionId)).isEqualTo("first");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_request_receipt WHERE namespace = 'SESSION_COMMAND'"
                        + " AND tenant_id = ? AND operation = 'RENAME_SESSION' AND idempotency_key = ?",
                String.class, tenant, "rename-1")).isEqualTo("COMPLETED");
        // No pending row survives to wedge a fresh key on session_operation_active.
        // 保留行は残らないため、新しいキーが session_operation_active で妨げられることはない。
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_request_receipt WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ?"
                        + " AND session_id = ? AND state = 'PENDING'",
                Integer.class, tenant, sessionId)).isZero();

        transaction.executeWithoutResult(status -> service.renameSession(
                tenant, "actor-a", "rename-2", sessionId, "second"));
        assertThat(jdbc.queryForObject("SELECT title FROM"
                        + " ma_session WHERE tenant_id = ?"
                        + " AND session_id = ?", String.class, tenant,
                sessionId)).isEqualTo("second");
    }

    // 【補足】作成時の防御的な検査: ポリシー参照が規定と違うワークスペース（ws-policy）と、マウント設定が別テナントの
    // ストレージ（ws-tenant）は「Hosted Workspace execution is not available.」（409）で拒否し、何も書き込まない。
    // 全条件を満たす ws-valid は同じストアで作成できることを対照として確認する。
    @Test
    void enabledCreationRefusesPolicyDriftAndAnotherTenantsMount() {
        String tenant = UUID.randomUUID().toString();
        String otherTenant = UUID.randomUUID().toString();
        // Each Workspace differs from the admitted one in exactly one guard.
        // 各ワークスペースは、受理されるワークスペースとちょうど 1 つのガード条件だけが異なる。
        register(tenant, "ws-valid", "storage-valid",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        register(tenant, "ws-policy", "storage-policy",
                WorkspaceExecutionProfile.CONFIG_REF,
                "preapproved-workspace-tools/2");
        register(tenant, "ws-tenant", "storage-shared",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        for (String workspace : List.of("ws-valid", "ws-policy", "ws-tenant")) {
            grant(tenant, workspace, "actor-a", true);
        }
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        enabled.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                        tenant, "storage-valid", "/unused/valid"),
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                        tenant, "storage-policy", "/unused/policy"),
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                        otherTenant, "storage-shared", "/unused/shared")));
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        // An unproxied store has no @Transactional; creation resolves the
        // Workspace only inside a transaction, as the Spring bean provides.
        // プロキシを経由しないストアでは @Transactional は適用されない。作成時のワークスペースの解決は、
        // Spring Bean が通常提供するのと同じくトランザクション内でのみ行う。
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        List<Map<String, Object>> input = List.of(
                Map.of("type", "text", "text", "go"));
        String digest = "sha256:" + "a".repeat(64);

        for (String workspace : List.of("ws-policy", "ws-tenant")) {
            // Captured first so the label survives when nothing is thrown.
            // 例外が発生しなかった場合にもラベルを残せるよう、先に取得する。
            Throwable thrown = catchThrowable(() -> transaction.execute(status ->
                    gated.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                            .tenantId(tenant)
                            .actorId("actor-a")
                            .idempotencyKey(workspace)
                            .requestDigest(digest)
                            .agentId("qwen-code")
                            .input(input)
                            .payloadDigest(digest)
                            .selection(new WorkspaceSelection(workspace, "."))
                            .build())));
            assertThat(thrown).as(workspace)
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        // The store's message, not the registry's "Workspace is
                        // unavailable.", ties the refusal to the store guard.
                        // 拒否がストア側のガードによるものだと特定するため、レジストリの「Workspace is
                        // unavailable.」ではなくストアからのメッセージを確認する。
                        assertThat(error.getMessage()).isEqualTo(
                                "Hosted Workspace execution is not available.");
                        assertThat(error.getStatus())
                                .isEqualTo(HttpStatus.CONFLICT.value());
                        assertThat(error.getCode())
                                .isEqualTo("workspace_unavailable");
                    });
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_session WHERE tenant_id = ?",
                Integer.class, tenant)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_turn WHERE tenant_id = ?",
                Integer.class, tenant)).isZero();

        // The same store admits the Workspace that passes every guard, so the
        // refusals above come from the policy and mount-tenant checks alone.
        // 同じストアがすべてのガードを満たすワークスペースを受け付けるので、上の拒否はポリシーとマウント
        // のテナントの検査だけに由来すると分かる。
        assertThat(transaction.execute(status ->
                gated.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(tenant)
                        .actorId("actor-a")
                        .idempotencyKey("ws-valid")
                        .requestDigest(digest)
                        .agentId("qwen-code")
                        .input(input)
                        .payloadDigest(digest)
                        .selection(new WorkspaceSelection("ws-valid", "."))
                        .build()))
                .sessionId()).isNotBlank();
    }

    // 【補足】WebShell の作成ルートでは、入力なしのセッションはメタデータとして作成できる（cwdRelative も正規化）が、
    // 実行の前提が満たされない現状ではターン不可（workspaceTurns=false）で、入力付きの作成は workspace_unavailable。
    @Test
    void webShellCreationIsMetadataOnlyUntilExecutionIsWired()
            throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        var created = mvc.perform(post(
                        "/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"idempotencyKey":"web-create",
                                 "agentId":"qwen-code","input":[],
                                 "workspace":{"workspaceId":"ws-a",
                                              "cwdRelative":"services/./api"}}
                                """))
                .andExpect(status().isAccepted())
                .andReturn();
        String sessionId = mapper.readTree(created.getResponse()
                .getContentAsString()).get("sessionId").asText();
        assertThat(store.requireSession(tenant, sessionId).toolProfile())
                .isEqualTo("hosted-workspace-files/1");
        mvc.perform(post("/api/agent/web-shell/v1/sessions/get")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + sessionId + "\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.workspace.workspaceId")
                        .value("ws-a"))
                .andExpect(jsonPath("$.workspace.cwdRelative").value("services/api"))
                // The opt-in is off and the 3-arg registration's profile
                // refs are drifted, so the refusal is over-determined and
                // cannot isolate the isWorkspaceFilesAvailable clause.
                // オプトインが無効で、3 引数版登録のプロファイル参照も規定から外れている。拒否理由が複数成立
                // するため、このケースだけでは isWorkspaceFilesAvailable の条件を切り分けられない。
                .andExpect(jsonPath("$.capabilities.workspaceTurns")
                        .value(false));
        mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"idempotencyKey":"web-turn",
                                 "agentId":"qwen-code",
                                 "input":[{"type":"text","text":"go"}],
                                 "workspace":{"workspaceId":"ws-a"}}
                                """))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("workspace_unavailable"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_session WHERE tenant_id = ?",
                Integer.class, tenant)).isEqualTo(1);
    }

    // 【補足】同じ冪等キーを「ワークスペース付き作成」と「ワークスペースなし作成」で使い回すと、順序に関係なく
    // 2 回目が idempotency_conflict になり、セッションは 1 件だけ作られることを確認する。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void rejectsIdempotencyKeyReuseAcrossCreationShapes(boolean boundFirst)
            throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        String unbound = "{\"agent_id\":\"qwen-code\"}";
        String bound = """
                {"agent_id":"qwen-code","workspace":{"workspace_id":"ws-a"}}
                """;
        for (int attempt = 0; attempt < 2; attempt++) {
            String body = (attempt == 0) == boundFirst ? bound : unbound;
            var response = mvc.perform(post("/v1/agents/sessions")
                    .header(TenantContextFilter.HEADER, tenant)
                    .header("Idempotency-Key", "same-key")
                    .principal(actor(tenant, "actor-a"))
                    .contentType(MediaType.APPLICATION_JSON).content(body));
            if (attempt == 0) {
                response.andExpect(status().isAccepted());
            } else {
                response.andExpect(status().isConflict())
                        .andExpect(jsonPath("$.error.code").value("idempotency_conflict"));
            }
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session"
                + " WHERE tenant_id = ?", Integer.class, tenant)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT tool_profile FROM ma_session"
                + " WHERE tenant_id = ?", String.class, tenant))
                .isEqualTo(boundFirst ? "hosted-workspace-files/1" : null);
    }

    // 【補足】上のケースの並行版。CyclicBarrier で 2 スレッドを同時に開始し、同じキーで「ワークスペース付き」と
    // 「従来形式」の作成を競わせる。一方だけが成功し、もう一方は idempotency_conflict（DB の一意制約で守られる）。
    @Test
    void concurrentCreationShapesCannotBothCommit() throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        CyclicBarrier start = new CyclicBarrier(2);
        try (var executor = Executors.newFixedThreadPool(2)) {
            var futures = List.of(false, true).stream().map(bound -> executor.submit(() -> {
                start.await();
                try {
                    if (bound) {
                        store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                                .tenantId(tenant)
                                .actorId("actor-a")
                                .idempotencyKey("key")
                                .requestDigest("bound-digest")
                                .agentId("qwen-code")
                                .selection(new WorkspaceSelection("ws-a", "."))
                                .build());
                    } else {
                        store.insertSessionCommand(tenant, "CREATE_SESSION", "key",
                                "legacy-digest", "qwen-code", null, null, List.of(), null);
                    }
                    return "created";
                } catch (ManagedAgentException error) {
                    return error.getCode();
                }
            })).toList();
            assertThat(List.of(futures.get(0).get(5, TimeUnit.SECONDS),
                    futures.get(1).get(5, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder("created", "idempotency_conflict");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session"
                + " WHERE tenant_id = ?", Integer.class, tenant)).isEqualTo(1);
    }

    // 【補足】作成の冪等キーは主体ごとに別管理（actor-a と actor-b が同じキーでも別セッション）。同じ主体が
    // 同じキーでワークスペースや cwd_relative を変えて送ると idempotency_conflict。
    @Test
    void changingWorkspaceIntentConflictsAndActorsKeepSeparateReceipts()
            throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        register(tenant, "ws-b", "storage-b");
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        grant(tenant, "ws-b", "actor-a", true);
        for (String actorId : List.of("actor-a", "actor-b")) {
            mvc.perform(post("/v1/agents/sessions")
                            .header(TenantContextFilter.HEADER, tenant)
                            .header("Idempotency-Key", "same-key")
                            .principal(actor(tenant, actorId))
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("""
                                    {"agent_id":"qwen-code",
                                     "workspace":{"workspace_id":"ws-a"}}
                                    """))
                    .andExpect(status().isAccepted());
        }
        for (Map<String, String> workspace : List.of(
                Map.of("workspace_id", "ws-b"),
                Map.of("workspace_id", "ws-a", "cwd_relative", "src"))) {
            mvc.perform(post("/v1/agents/sessions")
                            .header(TenantContextFilter.HEADER, tenant)
                            .header("Idempotency-Key", "same-key")
                            .principal(actor(tenant, "actor-a"))
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(mapper.writeValueAsString(Map.of(
                                    "agent_id", "qwen-code", "workspace", workspace))))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.error.code").value("idempotency_conflict"));
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session"
                + " WHERE tenant_id = ?", Integer.class, tenant)).isEqualTo(2);
    }

    // 【補足】"workspace": null の明示は、省略（既定ワークスペースを使う）とは区別して 400 invalid_request にする。
    @Test
    void rejectsNullWorkspaceOnBothCreationRoutes() throws Exception {
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, "tenant-null")
                        .header("Idempotency-Key", "null")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"agent_id\":\"qwen-code\",\"workspace\":null}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));
        mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, "tenant-null")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"agentId":"qwen-code","idempotencyKey":"null",
                                 "workspace":null}
                                """))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));
    }

    // 【補足】作成時のエラーコードの使い分け: 権限なし → workspace_not_found（存在を隠す）、READER → workspace_forbidden、
    // REMOVED のワークスペース → workspace_unavailable。いずれもセッションは作られない。
    @Test
    void rejectsMissingGrantsCreateDenialAndRemovedWorkspace() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        var selection = new WorkspaceSelection("ws-a", ".");
        assertCreateError(tenant, selection, "workspace_not_found");
        grant(tenant, "ws-a", "actor-a", false);
        assertCreateError(tenant, selection, "workspace_forbidden");
        jdbc.update("DELETE FROM ma_workspace_access"
                + " WHERE tenant_id = ?", tenant);
        assertCreateError(tenant, selection, "workspace_not_found");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                + " workspace_id, actor_id, role) VALUES (?, 'ws-a', ?,"
                + " 'OPERATOR')", tenant,
                "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        jdbc.update("UPDATE ma_workspace SET state = 'REMOVED'"
                + " WHERE tenant_id = ?", tenant);
        assertCreateError(tenant, selection, "workspace_unavailable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session"
                + " WHERE tenant_id = ?", Integer.class, tenant)).isZero();
    }

    // The widening and its creator-keyed limit in one witness: while the
    // creator keeps OPERATOR, a second operator submits; once only the
    // creator drops, submit and rename meet the family's domain 409 — and
    // cancel, exempt from the facts, still aborts that live Turn.
    // 受付範囲の拡大と作成者に基づく制限を 1 つのケースで検証する。作成者が OPERATOR を保つ間は 2
    // 人目のオペレーターも送信できる。作成者だけが降格すると送信と名前変更はこの操作系列の
    // ドメインエラー 409 を返すが、この条件を必要としないキャンセルは実行中のターンを引き続き中断
    // する。
    @Test
    void aSecondOperatorSubmitsUntilTheCreatorsFactsFail() {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        grant(tenant, "ws-a", "operator2", true);
        ManagedAgentService service = boundServiceWithWorkingHarness();
        List<InputBlock> input = List.of(new InputBlock("text", "go"));

        CommandAdmission admitted = service.submitTurn(tenant, "operator2",
                "submit-1", sessionId, input);
        assertThat(admitted.replayed()).isFalse();
        assertThat(service.getWebShellSession(tenant, "operator2", sessionId)
                .capabilities().workspaceTurns()).isTrue();

        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'"
                + " WHERE tenant_id = ? AND workspace_id = 'ws-a'"
                + " AND actor_id = ?", tenant,
                "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertThat(service.getWebShellSession(tenant, "operator2", sessionId)
                .capabilities().workspaceTurns()).isFalse();
        assertRefused(() -> service.submitTurn(tenant, "operator2",
                "submit-2", sessionId, input), "workspace_unavailable");
        assertRefused(() -> service.renameSession(tenant, "operator2",
                "rename-1", sessionId, "still other title"),
                "workspace_unavailable");
        // Cancel is the exception that needs no facts: admission reaches
        // the Turn lookup for the operator even after the creator falls.
        // キャンセルはこれらの事実を必要としない例外である。作成者が降格した後でも、オペレーターの要求は
        // ターンの検索まで進む。
        assertRefused(() -> service.cancelTurn(tenant, "operator2",
                "cancel-1", sessionId, "turn_missing"), "turn_not_found");
    }

    // 【補足】コンテキスト圧縮（context compression）機能の表示条件: 閲覧者が OPERATOR 以上で、かつ作成者の権限など
    // 作成時に固定した前提が成り立つこと。READER や、作成者が降格した後は false。
    @Test
    void compressionCapabilityRequiresTheOperatorAndFrozenFacts() {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        grant(tenant, "ws-a", "operator2", true);
        grant(tenant, "ws-a", "reader", false);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsContextCompression()).thenReturn(true);
        var enabled = boundServiceWith(harness);
        org.springframework.test.util.ReflectionTestUtils.setField(enabled, "runtimeWarmer",
                mock(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class));
        var summary = enabled.getWebShellSession(tenant, "operator2", session);
        assertThat(summary.capabilities().cwdChange()).isFalse();
        assertThat(summary.capabilities().contextCompression()).isTrue();
        assertThat(summary.compactionRevision()).isZero();
        assertThat(enabled.getWebShellSession(tenant, "reader", session).capabilities().contextCompression()).isFalse();
        jdbc.update("UPDATE ma_workspace_access SET role='READER' WHERE tenant_id=? AND actor_id=?", tenant,
                "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertThat(enabled.getWebShellSession(tenant, "operator2", session).capabilities().contextCompression()).isFalse();
    }

    // 【補足】名前変更（rename）機能の表示は、ロールと固定済みの前提だけで決まり、ターンの承認モード対応状況
    // （workspaceTurns が false になる設定）には左右されないこと。
    @Test
    void renameCapabilityUsesTheRoleAndFrozenFactsIndependentlyOfTurnApprovalSupport() {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        grant(tenant, "ws-a", "operator2", true);
        grant(tenant, "ws-a", "reader", false);
        ManagedAgentService enabled = boundServiceWithWorkingHarness();
        assertThat(enabled.getWebShellSession(tenant, "operator2", session).capabilities().rename()).isTrue();
        assertThat(enabled.getWebShellSession(tenant, "reader", session).capabilities().rename()).isFalse();

        jdbc.update("UPDATE ma_session SET selected_approval_mode='default', approval_revision=1"
                + " WHERE tenant_id=? AND session_id=?", tenant, session);
        var summary = enabled.getWebShellSession(tenant, "operator2", session);
        assertThat(summary.capabilities().workspaceTurns()).isFalse();
        assertThat(summary.capabilities().rename()).isTrue();

        jdbc.update("UPDATE ma_workspace_access SET role='READER' WHERE tenant_id=? AND actor_id=?", tenant,
                "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertThat(enabled.getWebShellSession(tenant, "operator2", session).capabilities().rename()).isFalse();
    }

    // 【補足】ワークスペースの世代・ストレージ ID・状態（DRAINING）のどれかが作成時から変わったら、名前変更は不可になる。
    @ParameterizedTest
    @ValueSource(strings = {"workspace_generation=workspace_generation+1", "storage_id='replacement'", "state='DRAINING'"})
    void renameCapabilityRefusesAChangedWorkspaceBinding(String changedFact) {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        ManagedAgentService enabled = boundServiceWithWorkingHarness();
        assertThat(enabled.getWebShellSession(tenant, "actor-a", session).capabilities().rename()).isTrue();
        jdbc.update("UPDATE ma_workspace SET " + changedFact + " WHERE tenant_id=?", tenant);
        assertThat(enabled.getWebShellSession(tenant, "actor-a", session).capabilities().rename()).isFalse();
    }

    // 【補足】名前変更が可能なのは、ハーネスが利用可能・フェンス付きタイトル更新に対応・ワークスペースファイル対応の
    // 3 条件がすべて true のときだけ（4 通りの組み合わせで確認）。
    @ParameterizedTest
    @CsvSource({"false,true,true", "true,false,true", "true,true,false", "true,true,true"})
    void renameCapabilityRequiresAvailableFencedTitlesAndWorkspaceFiles(boolean available,
            boolean fencedTitles, boolean workspaceFiles) {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(available);
        when(harness.supportsFencedTitles()).thenReturn(fencedTitles);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(workspaceFiles);
        var enabled = boundServiceWith(harness);
        assertThat(enabled.getWebShellSession(tenant, "actor-a", session).capabilities().rename())
                .isEqualTo(available && fencedTitles && workspaceFiles);
    }

    // 【補足】キャンセルと新しい作業の条件の違い。新しいターン投入には作成者の権限などの前提が必要だが、
    // キャンセル（実行中作業の中断）に必要なのはロールだけ。READER へ降格した作成者は 403 session_operation_forbidden、
    // OPERATOR の actor-b は投入では 409、キャンセルではターン検索まで進む（turn_not_found）。
    @Test
    void cancellationNeedsOnlyTheRoleWhileNewWorkNeedsTheFacts() {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        grant(tenant, "ws-a", "actor-b", true);
        ManagedAgentService enabled = boundService(true);
        ManagedAgentService optedOut = boundService(false);
        assertThat(enabled.getWebShellSession(tenant, "actor-a", sessionId)
                .capabilities().workspaceTurns()).isTrue();
        // The opt-in clause: the same caller and Session without it.
        // オプトインの条件を確認する。同じ呼び出し元とセッションでオプトインだけを無効にする。
        assertThat(optedOut.getWebShellSession(tenant, "actor-a", sessionId)
                .capabilities().workspaceTurns()).isFalse();

        // Only the creator drops; actor-b keeps OPERATOR and the Workspace
        // drains, so the Session's creator-keyed facts fail while the
        // second operator's own role is intact.
        // 降格するのは作成者だけである。actor-b は OPERATOR を保ち、ワークスペースはドレイン状態に入る。
        // 2 人目自身のロールは維持されるが、セッションの作成者に基づく条件が成立しなくなる。
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'"
                + " WHERE tenant_id = ? AND workspace_id = 'ws-a'"
                + " AND actor_id = ?", tenant,
                "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        jdbc.update("UPDATE ma_workspace SET state = 'DRAINING'"
                + " WHERE tenant_id = ?", tenant);
        assertThat(enabled.getWebShellSession(tenant, "actor-a", sessionId)
                .capabilities().workspaceTurns()).isFalse();
        assertThat(enabled.getWebShellSession(tenant, "actor-b", sessionId)
                .capabilities().workspaceTurns()).isFalse();
        // New work splits the readable-below-OPERATOR 403 from the
        // admitted-OPERATOR 409 domain refusal.
        // 新しい作業では、読み取り可能だが OPERATOR 未満の主体に対する 403 と、OPERATOR として受理された
        // 後のドメインによる 409 拒否を区別する。
        assertRefused(() -> enabled.submitTurn(tenant, "actor-a", "submit",
                sessionId, List.of(new InputBlock("text", "go"))),
                "session_operation_forbidden");
        assertRefused(() -> enabled.submitTurn(tenant, "actor-b",
                "submit-b", sessionId, List.of(new InputBlock("text", "go"))),
                "workspace_unavailable");
        // Cancelling aborts work already running and needs role and shape
        // alone: the OPERATOR passes admission and meets the missing Turn.
        // キャンセルはすでに実行中の作業を中断するもので、必要なのはロールと受付形式だけである。
        // OPERATOR は受付を通過し、対象ターンがないことを示す結果に到達する。
        assertRefused(() -> enabled.cancelTurn(tenant, "actor-b", "cancel-b",
                sessionId, "turn_missing"), "turn_not_found");
        assertRefused(() -> enabled.cancelTurn(tenant, "actor-a", "cancel",
                sessionId, "turn_missing"), "session_operation_forbidden");
        assertRefused(() -> optedOut.cancelTurn(tenant, "actor-b",
                "cancel-off", sessionId, "turn_missing"),
                "workspace_unavailable");
    }

    // 【補足】CLOSED になったセッションでは、もう実行され得ないターンへのキャンセルは workspace_unavailable で拒否し、
    // CANCEL_TURN の受領記録も書かない。
    @Test
    void cancelRefusesABoundSessionThatCanNoLongerExecute() {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        ManagedAgentService service = boundServiceWithWorkingHarness();
        String turnId = service.submitTurn(tenant, "actor-a", "submit-1",
                sessionId, List.of(new InputBlock("text", "go"))).turnId();

        // Cancelling cites the admission shape, so closing the Session
        // restores the legacy refusal instead of writing a CANCEL command
        // for a Turn that can no longer run.
        // キャンセルは受付時の形式を考慮するため、セッションのクローズ後は従来どおり拒否する。
        // もう実行できないターンに対して CANCEL コマンドは書かない。
        jdbc.update("UPDATE ma_session SET status = 'CLOSED'"
                + " WHERE tenant_id = ? AND session_id = ?",
                tenant, sessionId);
        assertRefused(() -> service.cancelTurn(tenant, "actor-a", "cancel-1",
                sessionId, turnId), "workspace_unavailable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                + " ma_request_receipt WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ?"
                + " AND operation = 'CANCEL_TURN'", Integer.class, tenant))
                .isZero();
    }

    // 【補足】ワークスペースの再登録（世代の更新、またはストレージの差し替え）後は、ターン投入・名前変更を
    // コマンドを書く前に拒否する（PENDING が残らない）。キャンセルは引き続きターン検索まで進む。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void reRegistrationRefusesLaterWorkBeforeAnyCommandIsWritten(boolean storageOnly) {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        ManagedAgentService enabled = boundService(true);
        jdbc.update("UPDATE ma_workspace SET"
                + (storageOnly ? " storage_id = 'replacement-storage'"
                        : " workspace_generation = workspace_generation + 1")
                + " WHERE tenant_id = ?", tenant);

        assertThat(enabled.getWebShellSession(tenant, "actor-a", sessionId)
                .capabilities().workspaceTurns()).isFalse();
        assertRefused(() -> enabled.submitTurn(tenant, "actor-a", "submit",
                sessionId, List.of(new InputBlock("text", "go"))),
                "workspace_unavailable");
        assertRefused(() -> enabled.renameSession(tenant, "actor-a",
                "rename", sessionId, "Renamed"), "workspace_unavailable");
        // The rename was refused before its command was written, so no
        // PENDING command blocks a later operation.
        // 名前変更はコマンドを書き込む前に拒否された。後続操作を妨げる PENDING コマンドは残らない。
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                + " ma_request_receipt WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ? AND"
                + " state = 'PENDING'", Integer.class, tenant))
                .isZero();
        assertRefused(() -> enabled.cancelTurn(tenant, "actor-a", "cancel",
                sessionId, "turn_missing"), "turn_not_found");
    }

    // 【補足】ワークスペースの閲覧権限すらない主体が他人のキーで再送しても、記録済み結果ではなく session_not_found。
    @Test
    void sameKeySubmitReplayRequiresWorkspaceReadAccess() {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        ManagedAgentService service = boundServiceWithWorkingHarness();
        List<InputBlock> input = List.of(new InputBlock("text", "go"));
        CommandAdmission first = service.submitTurn(tenant, "actor-a",
                "submit-1", sessionId, input);
        assertThat(first.replayed()).isFalse();
        assertThat(first.turnId()).isNotBlank();

        assertRefused(() -> service.submitTurn(tenant, "actor-b",
                "submit-1", sessionId, input), "session_not_found");
    }

    // 【補足】READER の actor-b が他人のキーで再送した場合、内容の同異にかかわらず 403（ロールゲートが再生より先）。
    // OPERATOR 本人の再送は記録済みのターンを再生する。
    @Test
    void sameKeyReplayStaysBehindTheRoleGate() {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        grant(tenant, "ws-a", "actor-b", false);
        ManagedAgentService service = boundServiceWithWorkingHarness();
        List<InputBlock> input = List.of(new InputBlock("text", "go"));
        CommandAdmission first = service.submitTurn(tenant, "actor-a",
                "submit-1", sessionId, input);
        assertThat(first.replayed()).isFalse();
        service.renameSession(tenant, "actor-a", "rename-1", sessionId,
                "renamed title");

        // The submitter family's command replay is not actor-scoped, so the
        // role gate runs before any recorded key is honoured: a READER
        // retrying another caller's key with identical content is refused
        // 403, and the OPERATOR's own retry replays its recorded admission.
        // 送信側の操作系列ではコマンドの再生を実行主体のスコープで分けないため、保存済みキーを認める前に
        // ロールを検査する。READER が別の呼び出し元のキーを同じ内容で再送しても 403 を返し、OPERATOR
        // 本人の再試行には記録済みの受付を再生する。
        assertRefused(() -> service.submitTurn(tenant, "actor-b",
                "submit-1", sessionId, input), "session_operation_forbidden");
        assertRefused(() -> service.submitTurn(tenant, "actor-b",
                "submit-1", sessionId,
                List.of(new InputBlock("text", "other"))),
                "session_operation_forbidden");
        assertRefused(() -> service.renameSession(tenant, "actor-b",
                "rename-1", sessionId, "renamed title"),
                "session_operation_forbidden");
        CommandAdmission replay = service.submitTurn(tenant, "actor-a",
                "submit-1", sessionId, input);
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.turnId()).isEqualTo(first.turnId());
    }

    // 【補足】再登録で新規受付ができなくなっても、同じキーのターン投入の再送は記録済みの受付を返す（再生は記録の読み取り）。
    @Test
    void sameKeySubmitReplaysTheRecordedAdmissionAfterReRegistration() {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        ManagedAgentService service = boundServiceWithWorkingHarness();

        CommandAdmission first = service.submitTurn(tenant, "actor-a",
                "submit-1", sessionId,
                List.of(new InputBlock("text", "go")));
        assertThat(first.replayed()).isFalse();
        assertThat(first.turnId()).isNotBlank();

        // Re-registration flips the admission gate off; the recorded
        // admission must still answer the same-key retry — replay is a read
        // of the record, not a re-admission.
        // 再登録で受付を無効にしても、同じキーの再試行には記録済みの受付を返す。再生は記録の読み取りで
        // あり、新しい受付は行わない。
        jdbc.update("UPDATE ma_workspace SET"
                + " workspace_generation = workspace_generation + 1"
                + " WHERE tenant_id = ?", tenant);
        assertThat(service.getWebShellSession(tenant, "actor-a", sessionId)
                .capabilities().workspaceTurns()).isFalse();

        CommandAdmission second = service.submitTurn(tenant, "actor-a",
                "submit-1", sessionId,
                List.of(new InputBlock("text", "go")));
        assertThat(second.replayed()).isTrue();
        assertThat(second.turnId()).isEqualTo(first.turnId());
    }

    // 【補足】名前変更版。再登録後、新しいキーは workspace_unavailable だが、同じキーの再送は記録済みのタイトルを返す。
    @Test
    void sameKeyRenameReplaysTheRecordedOutcomeAfterReRegistration() {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        ManagedAgentService service = boundServiceWithWorkingHarness();

        var first = service.renameSession(tenant, "actor-a", "rename-1",
                sessionId, "renamed title");
        assertThat(first.replayed()).isFalse();
        assertThat(first.body().metadata())
                .containsEntry("title", "renamed title");

        jdbc.update("UPDATE ma_workspace SET"
                + " workspace_generation = workspace_generation + 1"
                + " WHERE tenant_id = ?", tenant);
        assertRefused(() -> service.renameSession(tenant, "actor-a",
                "rename-fresh", sessionId, "other"), "workspace_unavailable");

        var second = service.renameSession(tenant, "actor-a", "rename-1",
                sessionId, "renamed title");
        assertThat(second.replayed()).isTrue();
        assertThat(second.body().metadata())
                .containsEntry("title", "renamed title");
    }

    // 【補足】ワークスペースファイル機能が停止していても、記録済みの作成の再送には応答し、新しいキーだけを拒否する。
    @Test
    void aRecordedWorkspaceCreateReplaysWhileWorkspaceFilesAreOff() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        var selection = new WorkspaceSelection("ws-a", ".");
        List<InputBlock> input = List.of(new InputBlock("text", "go"));
        // Workspace resolution runs inside the creation transaction.
        // ワークスペースは作成トランザクション内で解決する。
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        CommandAdmission first = transaction.execute(status ->
                workspaceFilesService(tenant, true).createWorkspaceSession(
                        tenant, "actor-a", "create-1", "qwen-code", null,
                        "a title", null, input, selection));
        assertThat(first.replayed()).isFalse();
        // The recorded create answers through a files outage; only a fresh
        // key meets the availability refusal.
        // files が利用できない間も、記録済みの作成には応答できる。可用性を理由に拒否するのは新規のキー
        // だけである。
        CommandAdmission replay = transaction.execute(status ->
                workspaceFilesService(tenant, false).createWorkspaceSession(
                        tenant, "actor-a", "create-1", "qwen-code", null,
                        "a title", null, input, selection));
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.sessionId()).isEqualTo(first.sessionId());
        assertRefused(() -> transaction.execute(status ->
                workspaceFilesService(tenant, false).createWorkspaceSession(
                        tenant, "actor-a", "create-2", "qwen-code", null,
                        "a title", null, input, selection)),
                "workspace_unavailable");
    }

    // 【補足】入力なしで作成したセッションだけ、事前にランタイムを温める（warmSession）要求を出す。入力付きの作成は
    // すぐターンが実行されるため、温め要求は出さない（verify(..., never()) で確認）。
    @Test
    void onlyAWorkspaceCreateWithoutInputRequestsTheSessionCreateWarm() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        var selection = new WorkspaceSelection("ws-a", ".");
        HarnessCoordinator coordinator = mock(HarnessCoordinator.class);
        ManagedAgentService warming = workspaceFilesService(tenant, true,
                coordinator);
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        CommandAdmission empty = transaction.execute(status ->
                warming.createWorkspaceSession(tenant, "actor-a",
                        "create-empty", "qwen-code", null, "empty", null,
                        List.of(), selection));
        CommandAdmission prompted = transaction.execute(status ->
                warming.createWorkspaceSession(tenant, "actor-a",
                        "create-prompted", "qwen-code", null, "prompted",
                        null, List.of(new InputBlock("text", "go")),
                        selection));
        assertThat(empty.turnId()).isNull();
        assertThat(prompted.turnId()).isNotNull();
        verify(coordinator).warmSession(tenant, empty.sessionId());
        verify(coordinator, never()).warmSession(tenant,
                prompted.sessionId());
    }

    private ManagedAgentService workspaceFilesService(String tenant,
            boolean workspaceFiles) {
        return workspaceFilesService(tenant, workspaceFiles, null);
    }

    // 【補足】セッション用の Git worktree を準備中（PREPARING）のとき、セッション情報は作業先（.qwen-managed-worktrees/...）と
    // 状態 changing / preparing を表示するが、追加の入力は worktree_preparing で拒否する。
    @Test
    void preparingWorktreesProjectTheirTargetWithoutAdmittingMoreInput() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        persistWorktree(tenant, session, "PREPARING");
        ManagedAgentService enabled = boundServiceWithWorkingHarness();
        var summary = enabled.getWebShellSession(tenant, "actor-a", session);
        assertThat(summary.workspace().state()).isEqualTo("changing");
        assertThat(summary.workspace().cwdRelative()).startsWith(".qwen-managed-worktrees/");
        assertThat(summary.worktree().state()).isEqualTo("preparing");
        assertThat(summary.capabilities().workspaceTurns()).isFalse();
        assertRefused(() -> enabled.submitTurn(tenant, "actor-a", "next", session,
                List.of(new InputBlock("text", "go"))), "worktree_preparing");
        mvc.perform(get("/v1/agents/sessions/{sessionId}", session).header(TenantContextFilter.HEADER, tenant).principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.worktree.session_id").value(session))
                .andExpect(jsonPath("$.worktree.base_commit").value("a".repeat(40)))
                .andExpect(jsonPath("$.worktree.state").value("preparing"));
    }

    // 【補足】worktree が未準備（PREPARING / FAILED / BLOCKED / REMOVING / REMOVED）の間も、キュー済みユーザーメッセージの
    // 閲覧・編集・取り下げはできるが、新規投入・再開・ターン投入・名前変更は worktree_<状態> で拒否し、
    // ハーネスのセッション生成（createOrLoad）も呼ばない。
    @ParameterizedTest
    @ValueSource(strings = {"PREPARING", "FAILED", "BLOCKED", "REMOVING", "REMOVED"})
    void unreadyWorktreesAllowQueueManagementButKeepRuntimeActionsGated(String state) throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        grant(tenant, "ws-a", "operator2", true);
        grant(tenant, "ws-a", "reader", false);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsFencedTitles()).thenReturn(true);
        when(harness.supportsUserMessageQueue()).thenReturn(true);
        var enabled = boundServiceWith(harness);
        var messages = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcManagedUserMessageStore(jdbc, mapper, new RequestDigests(), enabled));
        var transaction = new TransactionTemplate(transactionManager);
        var input = List.of(new InputBlock("text", "queued"));
        var first = transaction.execute(status -> messages.command(tenant, "actor-a", session, "seed",
                new JdbcManagedUserMessageStore.Command("submit", null, null, input))).messages().getFirst();
        persistWorktree(tenant, session, state);

        assertThat(transaction.execute(status -> messages.queryMessages(tenant, "operator2", session)).messages()).hasSize(1);
        var edited = transaction.execute(status -> messages.command(tenant, "operator2", session, "edit",
                new JdbcManagedUserMessageStore.Command("edit", first.id(), 1L, List.of(new InputBlock("text", "edited")))));
        assertThat(edited.messages().getFirst().revision()).isEqualTo(2);
        assertThat(edited.messages().getFirst().input().getFirst().get("text")).isEqualTo("edited");
        assertRefused(() -> transaction.execute(status -> messages.command(tenant, "operator2", session, "new",
                new JdbcManagedUserMessageStore.Command("submit", null, null, input))), "worktree_" + state.toLowerCase(java.util.Locale.ROOT));
        assertRefused(() -> transaction.execute(status -> messages.command(tenant, "operator2", session, "resume",
                new JdbcManagedUserMessageStore.Command("resume", null, null, null))), "worktree_" + state.toLowerCase(java.util.Locale.ROOT));
        assertThat(transaction.execute(status -> messages.command(tenant, "operator2", session, "withdraw",
                new JdbcManagedUserMessageStore.Command("withdraw", first.id(), 2L, null))).messages()).isEmpty();
        assertRefused(() -> enabled.submitTurn(tenant, "operator2", "submit", session, input),
                "worktree_" + state.toLowerCase(java.util.Locale.ROOT));
        assertRefused(() -> enabled.renameSession(tenant, "operator2", "rename", session, "renamed"),
                "worktree_" + state.toLowerCase(java.util.Locale.ROOT));
        assertThat(enabled.getWebShellSession(tenant, "operator2", session).capabilities().rename()).isFalse();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?", Integer.class, tenant, session)).isZero();
        verify(harness, never()).createOrLoad(org.mockito.ArgumentMatchers.anyString(), org.mockito.ArgumentMatchers.anyString(),
                org.mockito.ArgumentMatchers.anyBoolean(), org.mockito.ArgumentMatchers.anyBoolean());
        assertRefused(() -> enabled.authorizeUserMessages(tenant, "reader", session), "session_operation_forbidden");
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                tenant, "ws-a", "actor-a");
        assertRefused(() -> enabled.authorizeUserMessages(tenant, "operator2", session), "workspace_unavailable");
    }

    // 【補足】セッション一覧（公開・WebShell）でも worktree の状態と受付不可を正しく表示する。READY でも保存された識別情報が
    // 実環境と合わない（テストの偽データ）場合は BLOCKED に落として表示・保存することを確認する。
    @Test
    void sessionPagesPreserveWorktreeGatingAndBlockInvalidReadyIdentities() throws Exception {
        for (String state : List.of("PREPARING", "FAILED", "READY")) {
            String tenant = UUID.randomUUID().toString();
            String session = boundSession(tenant);
            persistWorktree(tenant, session, state);
            var enabled = boundServiceWithWorkingHarness();
            var publicPage = enabled.listPublicSessions(tenant, "actor-a", null, 1).data();
            assertThat(publicPage).hasSize(1);
            String expected = "READY".equals(state) ? "blocked" : state.toLowerCase(java.util.Locale.ROOT);
            assertThat(publicPage.getFirst().worktree().sessionId()).isEqualTo(session);
            assertThat(publicPage.getFirst().worktree().state()).isEqualTo(expected);
            var page = enabled.listWebShellSessions(tenant, "actor-a", null, 1).data();
            assertThat(page).hasSize(1);
            assertThat(page.getFirst().worktree().state()).isEqualTo(expected);
            assertThat(page.getFirst().capabilities().workspaceTurns()).isFalse();
            if ("READY".equals(state)) {
                assertThat(jdbc.queryForObject("SELECT state FROM ma_session_worktree WHERE tenant_id = ? AND session_id = ?",
                        String.class, tenant, session)).isEqualTo("BLOCKED");
            }
        }
    }

    // 【補足】worktree 準備中はターンの配信（findDispatchable / claimTurn）対象から外れるが、キャンセルされると
    // 配信対象に戻り、受付前キャンセルとして CANCELLED に確定できること。
    @Test
    void worktreePreparationGatesDispatchButPreservesCancellation() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        var enabled = boundServiceWithWorkingHarness();
        var admission = enabled.submitTurn(tenant, "actor-a", "initial", session, List.of(new InputBlock("text", "go")));
        persistWorktree(tenant, session, "PREPARING");
        assertThat(store.findDispatchable(System.currentTimeMillis(), 1000))
                .noneMatch(target -> target.sessionId().equals(session));
        assertThat(store.claimTurn(tenant, session, admission.turnId(), "owner", Duration.ofSeconds(30))).isEmpty();

        enabled.cancelTurn(tenant, "actor-a", "cancel-initial", session, admission.turnId());
        assertThat(store.findDispatchable(System.currentTimeMillis(), 1000))
                .anyMatch(target -> target.sessionId().equals(session));
        assertThat(store.claimTurn(tenant, session, admission.turnId(), "owner", Duration.ofSeconds(30))).isPresent();
        store.cancelBeforeAdmission(tenant, session, admission.turnId(), "owner");
        assertThat(store.findTurn(tenant, session, admission.turnId()).orElseThrow().status()).isEqualTo("CANCELLED");
    }

    // 【補足】worktree が FAILED / BLOCKED でも、実行待ちターンのキャンセル（CANCELLING への遷移）は受け付ける。
    @Test
    @Transactional("managedAgentTransactionManager")
    void failedAndBlockedWorktreesStillAllowCancellation() throws Exception {
        for (String state : List.of("FAILED", "BLOCKED")) {
            String tenant = UUID.randomUUID().toString();
            String session = boundSession(tenant);
            var enabled = boundServiceWithWorkingHarness();
            var admission = enabled.submitTurn(tenant, "actor-a", "initial", session, List.of(new InputBlock("text", "go")));
            persistWorktree(tenant, session, state);
            enabled.cancelTurn(tenant, "actor-a", "cancel-initial", session, admission.turnId());
            assertThat(store.findTurn(tenant, session, admission.turnId()).orElseThrow().status()).isEqualTo("CANCELLING");
        }
    }

    // 【補足】worktree 準備失敗時に初回入力のターンを FAILED に確定する処理を 2 回呼んでも、turn.failed イベントは
    // 1 件だけ（冪等）であることを確認する。
    @Test
    void failedWorktreePreparationSettlesInitialInputOnce() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        var admission = boundServiceWithWorkingHarness().submitTurn(tenant, "actor-a", "initial", session,
                List.of(new InputBlock("text", "go")));
        persistWorktree(tenant, session, "FAILED");
        store.failWorktreeInitialTurns(tenant, session, "worktree_prepare_failed");
        store.failWorktreeInitialTurns(tenant, session, "worktree_prepare_failed");
        assertThat(store.findTurn(tenant, session, admission.turnId()).orElseThrow().status()).isEqualTo("FAILED");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                + " AND event_type = 'turn.failed'", Integer.class, tenant, session)).isEqualTo(1);
    }

    // 【補足】テスト用に worktree の状態を直接 DB へ書き込むヘルパー。セッションの cwd を worktree 配下に変え、
    // SESSION_WORKTREE 操作行と ma_session_worktree 行（計画 JSON 付き）を指定状態で作る。識別情報はダミー値。
    private void persistWorktree(String tenant, String session, String state) throws Exception {
        String id = UUID.randomUUID().toString().replace("-", "");
        String cwd = ".qwen-managed-worktrees/" + id;
        var binding = store.requireSession(tenant, session).workspace();
        var plan = new JdbcSessionWorktreeStore.Plan(tenant, "ws-a", 1, "storage-a", ".",
                binding.getContextConfigRef(), 1, "/workspace", "root-identity", ".", ".",
                "/workspace/.git", "common-identity", "main", "a".repeat(40), id, cwd, cwd, "qwen/" + id);
        jdbc.update("UPDATE ma_session SET cwd_relative = ? WHERE tenant_id = ? AND session_id = ?", cwd, tenant, session);
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind, tenant_id,"
                + " session_id, target_kind, target_id, request_digest, request_json, state, phase, gmt_create, gmt_modified)"
                + " VALUES (?, 'TENANT', ?, ?, 'SESSION_WORKTREE', ?, ?, 'SESSION', ?, 'digest', '{}', ?, ?, 1, 1)",
                ManagedIdentityRefs.tenantOperationRef("SESSION_WORKTREE", tenant, id), tenant, id, tenant, session,
                session, state, state);
        jdbc.update("INSERT INTO ma_session_worktree (tenant_id, session_id, workspace_id, storage_id, physical_id,"
                + " worktree_id, owner_actor_key, state, revision, plan_json, operation_id, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'ws-a', 'storage-a', ?, ?, ?, ?, 1, ?, ?, 1, 1)", tenant, session,
                com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.key(tenant, "storage-a"),
                id, "actor-a", state, mapper.writeValueAsString(plan), id);
    }

    // 【補足】ファイル機能の有効/無効と、tenant の storage-a を /workspace にマウントする設定でサービスを作るヘルパー。
    private ManagedAgentService workspaceFilesService(String tenant,
            boolean workspaceFiles, HarnessCoordinator coordinator) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(workspaceFiles);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant,
                        "storage-a", "/workspace")));
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        return new ManagedAgentService(gated, new RequestDigests(), coordinator,
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return workspaceFiles;
                    }
                }, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    // 【補足】ファイル機能有効のストアと「常に利用可能でタイトル更新にも対応する」偽ハーネスでサービスを作るヘルパー。
    private ManagedAgentService boundServiceWithWorkingHarness() {
        return boundServiceWith(new UnavailableHarnessConnector() {
            @Override
            public boolean isAvailable() {
                return true;
            }

            @Override
            public boolean isWorkspaceFilesAvailable() {
                return true;
            }

            @Override
            public Attachment createOrLoad(String tenantId, String sessionId,
                    boolean loadExisting) {
                return new Attachment("boot");
            }

            @Override
            public boolean supportsFencedTitles() {
                return true;
            }

            @Override
            public void rename(String tenantId, String sessionId,
                    String title) {
            }
        });
    }

    // 【補足】ファイル機能有効のストアと、何もしない（dispatch/cancel が空実装の）HarnessCoordinator で、
    // 指定のハーネスを使うサービスを作る。
    private ManagedAgentService boundServiceWith(HarnessConnector harness) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        HarnessCoordinator noopCoordinator = new HarnessCoordinator(null,
                null, null, null, null, Clock.systemUTC(),
                new ManagedAgentProperties()) {
            @Override
            public void dispatch(String tenantId, String sessionId,
                    String turnId) {
            }

            @Override
            public void cancel(String tenantId, String sessionId,
                    String turnId) {
            }
        };
        return new ManagedAgentService(gated, new RequestDigests(),
                noopCoordinator, harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    // 【補足】規定プロファイルの ws-a を登録し、actor-a に OPERATOR を付けて、ワークスペース付きセッションを 1 つ作る。
    private String boundSession(String tenant) {
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        return store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
    }

    // 【補足】coordinator なし（null）でサービスを作る。workspaceFiles でファイル機能の有効/無効を切り替える。
    private ManagedAgentService boundService(boolean workspaceFiles) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(workspaceFiles);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        return new ManagedAgentService(gated, new RequestDigests(), null,
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return workspaceFiles;
                    }
                }, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    // 【補足】ManagedAgentException が投げられ、エラーコードが code と一致することを確認する共通アサーション。
    private static void assertRefused(ThrowingCallable call, String code) {
        assertThatThrownBy(call).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }

    // 【補足】actor-a によるワークスペース付き作成が、期待したエラーコードで失敗することを確認する。
    private void assertCreateError(String tenant, WorkspaceSelection selection,
            String expected) {
        assertThatThrownBy(() -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("key")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(selection)
                .build())).isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo(expected));
    }

    // 【補足】束縛情報の列（workspace_generation / context_revision）は NULL にできない（DB 制約）。また
    // workspace_config_ref が書き換えられた行を読むと、セッション ID とテナントを含む IllegalStateException で検出する。
    @Test
    void rejectsIncompleteBindingsAndIdentifiesDescriptorDrift() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        String session = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("key")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build()).sessionId();
        for (String column : List.of("workspace_generation", "context_revision")) {
            assertThatThrownBy(() -> jdbc.update("UPDATE ma_session SET "
                    + column + " = NULL WHERE session_id = ?", session))
                    .isInstanceOf(DataIntegrityViolationException.class);
        }
        jdbc.update("UPDATE ma_session SET workspace_config_ref = 'changed'"
                + " WHERE session_id = ?", session);
        try {
            assertThatThrownBy(() -> store.requireSession(tenant, session))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining(session).hasMessageContaining(tenant);
        } finally {
            jdbc.update("UPDATE ma_session SET workspace_config_ref = 'config-ws-a'"
                    + " WHERE session_id = ?", session);
        }
    }

    // 【補足】レジストリの不正データ（空白を含むストレージ ID）は利用者の誤りではなくサーバー側の異常として 500 internal_error。
    @Test
    void invalidRegistryDataIsReportedAsServerFailure() throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "invalid storage");
        grant(tenant, "ws-a", "actor-a", true);
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "bad-registry")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"agent_id":"qwen-code",
                                 "workspace":{"workspace_id":"ws-a"}}
                                """))
                .andExpect(status().isInternalServerError())
                .andExpect(jsonPath("$.error.code").value("internal_error"));
    }

    // 【補足】ストレージ行に fence_operation_id を入れて「移行中（フェンス）」状態にする。
    private void fenceStorage(String tenant, String storageId) {
        jdbc.update("INSERT INTO ma_storage"
                        + " (tenant_id,storage_id,fence_operation_id)"
                        + " VALUES (?,?,?)",
                tenant, storageId, UUID.randomUUID().toString());
    }

    // 【補足】テナントの既定ワークスペースを 1 つに切り替える（全行の is_default を下ろしてから対象だけ立てる）。
    private void setDefaultWorkspace(String tenant, String workspaceId) {
        new TransactionTemplate(transactionManager).executeWithoutResult(status -> {
            jdbc.update("UPDATE ma_workspace SET is_default = FALSE WHERE tenant_id = ?", tenant);
            jdbc.update("UPDATE ma_workspace SET is_default = TRUE"
                    + " WHERE tenant_id = ? AND workspace_id = ?", tenant, workspaceId);
        });
    }

    // 【補足】ワークスペースを登録する（3 引数版は設定/ポリシー参照が規定値と異なる "config-<id>" / "policy-<id>" になる。
    // 規定のプロファイルが必要なテストは 5 引数版で WorkspaceExecutionProfile の値を渡す）。
    private void register(String tenant, String id, String storageId) {
        register(tenant, id, storageId, "config-" + id, "policy-" + id);
    }

    private void register(String tenant, String id, String storageId,
            String configRef, String policyRef) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                        + " workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, ?, 1, ?, ?, ?, ?, 'ACTIVE')",
                tenant, id, storageId, id, configRef, policyRef);
    }

    // 【補足】主体に権限を付与する。canCreate=true なら OPERATOR、false なら READER。actor_id は UTF-8 バイト列で保存。
    private void grant(String tenant, String workspaceId, String actorId,
            boolean canCreate) {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, ?)",
                tenant, workspaceId,
                actorId.getBytes(java.nio.charset.StandardCharsets.UTF_8),
                canCreate ? "OPERATOR" : "READER");
    }

    // 【補足】MockMvc の principal に渡す、認証済み主体（テナント + 主体 ID）のテスト用実装。
    private static AuthenticatedTenantActor actor(String tenant,
            String actorId) {
        return new AuthenticatedTenantActor() {
            @Override
            public String getName() {
                return actorId;
            }

            @Override
            public String tenantId() {
                return tenant;
            }

            @Override
            public String actorId() {
                return actorId;
            }
        };
    }

    // The delete flow's durable footprint, as the lifecycle admission
    // writes it: a DELETE operation row naming the last-visible status,
    // then the Session row as a tombstone.
    // ライフサイクルの受付が永続化する削除の記録。まず DELETE の操作行に最後に可視だった状態を記録し、
    // 次にセッション行を削除済みとして残す。
    private void recordDelete(String tenant, String sessionId,
            String statusBefore) {
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id,"
                        + " operation_id, operation_kind,"
                        + " tenant_id, session_id, target_kind,"
                        + " target_id, actor_digest, idempotency_key,"
                        + " idempotency_digest, request_digest, request_json,"
                        + " state, phase, admission_stage, delivery_state,"
                        + " session_status_before, available_at, gmt_create,"
                        + " gmt_modified, completed_at) VALUES (?, 'SESSION', ?,"
                        + " 'op-del', 'DELETE', ?, ?, 'SESSION', ?, '',"
                        + " 'delete', ?, 'delete-digest', '{}', 'COMPLETED',"
                        + " 'COMPLETED', 'JAVA_DURABLE', 'CONFIRMED', ?, 0, 0,"
                        + " 0, 0)",
                ManagedIdentityRefs.operationRef(
                        ManagedSchemaContract.OperationKind.DELETE.name(),
                        tenant, "SESSION", sessionId, sessionId, "op-del"),
                sessionId, tenant, sessionId, sessionId,
                ManagedSchemaKeys.key("delete"), statusBefore);
        jdbc.update("UPDATE ma_session SET status = 'DELETED',"
                        + " deleted_at = 1, gmt_modified = 1, version ="
                        + " version + 1 WHERE tenant_id = ? AND session_id"
                        + " = ?",
                tenant, sessionId);
    }
}
