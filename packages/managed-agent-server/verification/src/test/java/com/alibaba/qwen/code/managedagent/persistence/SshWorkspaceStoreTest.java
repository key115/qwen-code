package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.SshWorkspaceStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: JdbcSshWorkspaceStore（SSH 接続先のリモートマシン上のディレクトリをワークスペースとして
// 登録する処理の状態管理）のテスト。登録は外部ノードとの通信を伴うため、DB 上の「操作（operation）」として段階的に進む:
//   begin（受付、冪等キー付き）→ claim（担当者の確保、期限付き）→ reserve（物理ディレクトリを予約）
//   → ノード側で register-storage → complete（ワークスペース・所有者・アクセス権を一括作成）
// 失敗時は fail。予約後の失敗は「ノードに届いたかもしれない」ため park（保留）され、後で completeParked / releaseParked で決着する。
// 物理ディレクトリの同一性は (root, hostId, device, inode, birthTime) で判定し、親子関係で重なる登録も拒否する。
// SshWorkspaceMySqlIT が source() を差し替え、Flyway マイグレーション経由で MySQL 上でも実行する。
class SshWorkspaceStoreTest {
    JdbcTemplate jdbc;
    JdbcSshWorkspaceStore store;

    @BeforeEach
    void setup() {
        var source = source();
        jdbc = new ManagedSchemaJdbcTemplate(source);
        store = new JdbcSshWorkspaceStore(jdbc, new DataSourceTransactionManager(source));
    }

    // 【補足】H2 にスキーマを作って返す。MySQL 版がオーバーライドする（パッケージプライベートなメソッド）。
    javax.sql.DataSource source() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:ssh-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        return source;
    }

    // 【補足】正常系: claim は 1 人だけ。reserve の段階ではまだワークスペースは作られず、ランタイムからも使えない。
    // complete でワークスペース・OWNER 権限・ストレージが一度に作られ、同じ冪等キーで begin し直すと完了済みの結果が返る（再送）。
    // 物理キーは登録情報の identity から計算され、実行ストアと一致する。
    @Test
    void registrationAtomicallyCreatesWorkspaceAndOwnerAndReplaysOriginalOperation() {
        var operation = store.begin("tenant", "actor", "key", "mac", "/work/project", "Project");
        var intent = store.claim("tenant", "actor", operation.operationId(), "owner");
        assertThat(intent).isNotNull();
        assertThat(store.claim("tenant", "actor", operation.operationId(), "other")).isNull();
        var registration = registration(intent);
        store.reserve(intent, "owner", registration);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
        assertThatThrownBy(() -> store.runtimeStorage("tenant", intent.storageId())).isInstanceOf(RuntimeException.class);
        store.complete(intent, "owner");
        var completed = store.get("tenant", "actor", operation.operationId());
        assertThat(completed.status()).isEqualTo("completed");
        assertThat(completed.workspaceId()).isEqualTo(intent.workspaceId());
        assertThat(store.begin("tenant", "actor", "key", "mac", "/work/project", "Project"))
                .isEqualTo(completed);
        assertThat(jdbc.queryForObject("SELECT role FROM ma_workspace_access", String.class)).isEqualTo("OWNER");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
        assertThat(store.verify(binding(intent))).isTrue();
        assertThat(JdbcWorkspaceExecutionStore.storageKey(jdbc, binding(intent)))
                .isEqualTo(JdbcSshWorkspaceStore.physicalKey(SshWorkspaceStore.object(registration, "identity")));
    }

    // 【補足】他のアクターからの参照、同じ冪等キーで内容（パス）を変えた begin は拒否される。
    // また、別テナント・別ノード名（linux-alias）でも同じ物理ディレクトリ（identity が同じ）を二重に予約することはできない。
    @Test
    void rejectsActorReplayPayloadChangesAndPhysicalAliases() {
        var first = store.begin("tenant", "actor", "key", "mac", "/work/project", "Project");
        assertThatThrownBy(() -> store.get("tenant", "other", first.operationId())).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> store.begin("tenant", "actor", "key", "mac", "/other", "Project"))
                .isInstanceOf(ManagedAgentException.class);
        var intent = store.claim("tenant", "actor", first.operationId(), "owner");
        store.reserve(intent, "owner", registration(intent));
        var second = store.begin("other-tenant", "actor", "another", "linux-alias", "/work/project", "Other");
        var alias = store.claim("other-tenant", "actor", second.operationId(), "second");
        assertThatThrownBy(() -> store.reserve(alias, "second", registration(alias)))
                .isInstanceOf(ManagedAgentException.class).hasMessageContaining("already has an owner");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
    }

    // 【補足】SSH ワークスペースで、ローカルのマウント設定なしに初回プロンプト付きセッションを作れること。
    // shell=true なら SHELL、false なら FILES のツールプロファイルになる。SSH 機能を無効化した後は、
    // 同じ冪等キーの再送は既存セッションを返すが、新規作成は拒否される。既存セッションへの次のターン投入は引き続き可能。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void createsPromptedSshSessionsWithoutALocalMountAndKeepsAdmissionGates(boolean shell) {
        var operation = store.begin("tenant", "actor", "registration", "mac", "/work/project", "Project");
        var intent = store.claim("tenant", "actor", operation.operationId(), "registration");
        store.reserve(intent, "registration", registration(intent));
        store.complete(intent, "registration");
        var properties = sshProperties(shell);
        var ssh = properties.getRuntimeBroker().getSsh();
        var sessions = sessions(properties);
        var transaction = new org.springframework.transaction.support.TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "Read the project"));
        var selection = new WorkspaceSelection(intent.workspaceId(), ".");
        var admitted = transaction.execute(ignored -> sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId("tenant")
                .actorId("actor")
                .idempotencyKey("create")
                .requestDigest("digest")
                .agentId("qwen-code")
                .input(input)
                .payloadDigest("payload")
                .selection(selection)
                .build()));
        assertThat(admitted.turnId()).isNotNull();
        assertThat(sessions.requireSession("tenant", admitted.sessionId()).toolProfile())
                .isEqualTo(shell ? WorkspaceToolProfiles.SHELL : WorkspaceToolProfiles.FILES);
        ssh.setEnabled(false);
        assertThat(transaction.execute(ignored -> sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId("tenant")
                .actorId("actor")
                .idempotencyKey("create")
                .requestDigest("digest")
                .agentId("qwen-code")
                .input(input)
                .payloadDigest("payload")
                .selection(selection)
                .build())).sessionId()).isEqualTo(admitted.sessionId());
        assertThatThrownBy(() -> transaction.execute(ignored -> sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId("tenant")
                .actorId("actor")
                .idempotencyKey("another")
                .requestDigest("digest")
                .agentId("qwen-code")
                .input(input)
                .payloadDigest("payload")
                .selection(selection)
                .build()))).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session", Integer.class)).isEqualTo(1);
        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED' WHERE tenant_id = ? AND session_id = ?", "tenant", admitted.sessionId());
        assertThat(transaction.execute(ignored -> sessions.insertTurnCommand("tenant", "CREATE_TURN", "next-turn", "next-digest",
                admitted.sessionId(), input, "next-payload", "actor")).turnId()).isNotEqualTo(admitted.turnId());
    }

    // 【補足】MCP ツールプロファイル（ホスト側の MCP サーバーを使う構成）は SSH ワークスペースでは非対応なので、
    // そのエージェント定義でのセッション作成は拒否され、セッション行も残らない。一方、同じ定義でもローカルワークスペースなら
    // MCP で作成できる（ローカル側の挙動は変えない）。既存 SSH セッションのプロファイルを MCP に書き換えてもターン投入は拒否される。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void refusesUnsupportedRemoteProfilesWithoutChangingLocalDefinitionAdmission(boolean prompted) {
        var operation = store.begin("tenant", "actor", "registration", "mac", "/work/project", "Project");
        var intent = store.claim("tenant", "actor", operation.operationId(), "registration");
        store.reserve(intent, "registration", registration(intent));
        store.complete(intent, "registration");
        var properties = sshProperties(false);
        properties.setDefinitionToolProfiles(List.of(WorkspaceToolProfiles.MCP));
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount("tenant", "local", "/local")));
        var definitions = new JdbcManagedAgentDefinitionStore(jdbc, new RequestDigests());
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        registry.configureSsh(properties);
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                jdbc, new com.fasterxml.jackson.databind.ObjectMapper(), Clock.systemUTC(), ignored -> {},
                registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), definitions, null);
        var transaction = new org.springframework.transaction.support.TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        String agent = "agent_" + "a".repeat(32);
        transaction.executeWithoutResult(ignored -> definitions.create("tenant", "definition", "digest", agent, "d".repeat(64),
                "{\"tools\":[{\"type\":\"hosted_profile\",\"profile\":\"hosted-workspace-mcp/1\"}],"
                        + "\"mcp_servers\":[{\"server_id\":\"docs\",\"server_revision\":1,\"definition_digest\":\""
                        + "a".repeat(64) + "\"}]}", 1));
        var input = prompted ? List.<Map<String, Object>>of(Map.of("type", "text", "text", "Read")) : List.<Map<String, Object>>of();
        assertThatThrownBy(() -> transaction.execute(ignored -> sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId("tenant")
                .actorId("actor")
                .idempotencyKey("unsupported")
                .requestDigest("digest")
                .agentId(agent)
                .input(input)
                .payloadDigest("payload")
                .selection(new WorkspaceSelection(intent.workspaceId(), "."))
                .build()))).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session", Integer.class)).isZero();
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name, config_ref, policy_ref, state)"
                + " VALUES ('tenant', 'local', 1, 'local', 'Local', ?, ?, 'ACTIVE')", WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES ('tenant', 'local', ?, 'OWNER')",
                ManagedWorkspaceRegistry.actorKey("tenant", "actor"));
        var local = transaction.execute(ignored -> sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId("tenant")
                .actorId("actor")
                .idempotencyKey("local")
                .requestDigest("digest")
                .agentId(agent)
                .input(input)
                .payloadDigest("payload")
                .selection(new WorkspaceSelection("local", "."))
                .build()));
        assertThat(sessions.requireSession("tenant", local.sessionId()).toolProfile()).isEqualTo(WorkspaceToolProfiles.MCP);
        var remote = transaction.execute(ignored -> sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId("tenant")
                .actorId("actor")
                .idempotencyKey("remote")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(new WorkspaceSelection(intent.workspaceId(), "."))
                .build()));
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?", WorkspaceToolProfiles.MCP, "tenant", remote.sessionId());
        assertThatThrownBy(() -> transaction.execute(ignored -> sessions.insertTurnCommand("tenant", "CREATE_TURN", "unsupported-turn", "digest",
                remote.sessionId(), List.of(Map.of("type", "text", "text", "Read")), "payload", "actor"))).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?", Integer.class, "tenant", remote.sessionId())).isZero();
    }

    // 【補足】SSH で許可されるツールプロファイルは FILES / SHELL / SHELL_V3。MCP や未知の "hosted-workspace-shell/2" は拒否。
    @Test
    void sshLaneAdmitsTheLoopShellRevisionExactlyLikeShell1() {
        // D3: shell/3 is a public shell whose journal-based loop_wakeup/cron
        // union is runtime-agnostic, so the SSH lane admits it like shell/1.
        // D3。shell/3 は公開 Shell で、ジャーナルに基づく loop_wakeup と cron の組み合わせは Runtime
        // の種類に依存しない。SSH のレーンでは shell/1 と同様に受け付ける。
        AgentSessionPolicies.requireSshToolProfile(WorkspaceToolProfiles.FILES);
        AgentSessionPolicies.requireSshToolProfile(WorkspaceToolProfiles.SHELL);
        AgentSessionPolicies.requireSshToolProfile(WorkspaceToolProfiles.SHELL_V3);
        assertThatThrownBy(() -> AgentSessionPolicies.requireSshToolProfile(WorkspaceToolProfiles.MCP))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> AgentSessionPolicies.requireSshToolProfile("hosted-workspace-shell/2"))
                .isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】SSH ノード "mac"（/work 配下のみ許可、tenant/actor がアクセス可）を 1 台だけ設定したプロパティを作る。
    private static ManagedAgentProperties sshProperties(boolean shell) {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(shell);
        var ssh = properties.getRuntimeBroker().getSsh();
        ssh.setEnabled(true);
        ssh.setNodes(List.of(new SshRuntimeSettings.Node("mac", "Mac", "mac", "/node", "/qwen.js", "/state",
                List.of("/work"), 33222, "0.25.1", List.of(new SshRuntimeSettings.Access("tenant", "actor")))));
        return properties;
    }

    // 【補足】SSH 設定を反映したワークスペースレジストリで ManagedAgentStore を作るヘルパー。
    private ManagedAgentStore sessions(ManagedAgentProperties properties) {
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        registry.configureSsh(properties);
        return com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new com.fasterxml.jackson.databind.ObjectMapper(),
                Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    // 【補足】再試行可能な失敗（retryable=true）の後、新しい担当者が claim すると元の登録情報がそのまま引き継がれる
    // （別のディレクトリにすり替わらない）。古い担当者の complete は拒否。完了後にストレージをフェンスすると verify が失敗する。
    @Test
    void retriesOnlyItsOriginalRegistrationAndFencesExpiredClaims() {
        var operation = store.begin("tenant", "actor", "key", "mac", "/work/project", "Project");
        var intent = store.claim("tenant", "actor", operation.operationId(), "old");
        store.reserve(intent, "old", registration(intent));
        store.fail(intent, "old", "ssh_runtime_unavailable", true);
        var retry = store.claim("tenant", "actor", operation.operationId(), "new");
        assertThat(retry.registration()).isEqualTo(registration(intent));
        assertThatThrownBy(() -> store.complete(intent, "old")).isInstanceOf(ManagedAgentException.class);
        store.reserve(retry, "new", registration(intent));
        store.complete(retry, "new");
        jdbc.update("UPDATE ma_storage SET fence_operation_id = ? WHERE tenant_id = ? AND storage_id = ?", "fence",
                "tenant", intent.storageId());
        assertThatThrownBy(() -> store.verify(binding(intent))).isInstanceOf(RuntimeException.class);
    }

    // 【補足】再試行不可の失敗で recovery_blocked になった登録は claim できない。また、ローカル専用のガード
    // （requireLocalAlias）は SSH（リモート）ストレージを拒否する。
    @Test
    void aBlockedRegistrationCannotBeClaimedAndLocalGuardsRejectRemoteStorage() {
        var operation = store.begin("tenant", "actor", "key", "mac", "/work/project", "Project");
        var intent = store.claim("tenant", "actor", operation.operationId(), "owner");
        store.reserve(intent, "owner", registration(intent));
        store.fail(intent, "owner", "ssh_runtime_identity_mismatch", false);
        assertThat(store.get("tenant", "actor", operation.operationId()).status()).isEqualTo("recovery_blocked");
        assertThat(store.claim("tenant", "actor", operation.operationId(), "new")).isNull();
        assertThatThrownBy(() -> WorkspaceStorageKindGuard.requireLocalAlias(jdbc, "tenant", intent.storageId()))
                .isInstanceOf(RuntimeException.class);
    }

    // 【補足】同じ SSH ストレージを 2 つのランタイムセッションが使う場合:
    // first と second がそれぞれ claim/release しても互いの保持を壊さず、既に解放済みの first が再度 release しても
    // 後から claim した second の保持は消えない（古い解放が後継者を消さない）。
    @Test
    void independentRuntimeSessionsShareThePhysicalHolderAndStaleReleaseCannotClearItsSuccessor() {
        var operation = store.begin("tenant", "actor", "key", "mac", "/work/project", "Project");
        var intent = store.claim("tenant", "actor", operation.operationId(), "registration");
        store.reserve(intent, "registration", registration(intent));
        store.complete(intent, "registration");
        var first = runtimeSession(intent, "first");
        var second = runtimeSession(intent, "second");
        var manager = new DataSourceTransactionManager(jdbc.getDataSource());
        var one = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, manager));
        var two = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, manager));
        var binding = binding(intent);
        one.claim(binding, first);
        two.claim(binding, second);
        two.assertHeld(binding, second);
        two.release(binding, second);
        one.assertHeld(binding, first);
        one.release(binding, first);
        two.claim(binding, second);
        one.release(binding, first);
        two.assertHeld(binding, second);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session WHERE execution_storage_id IS NOT NULL", Integer.class))
                .isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner WHERE holder_id IS NOT NULL", Integer.class)).isZero();
    }

    // 【補足】ssh-process 種別のランタイムバインディングを作って構成証明（attestation）済みにし、ランタイムセッションを登録するヘルパー。
    private RuntimeSessionRecord runtimeSession(JdbcSshWorkspaceStore.Intent intent, String id) {
        var source = jdbc.getDataSource();
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var scope = new RuntimeScope(intent.tenantId(), intent.workspaceId(), "1",
                "/work/project", WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, id, "ssh-process", intent.storageId());
        var created = bindings.findOrCreate(request);
        var claimed = bindings.claimOperation(created.getBindingId(), "test", Duration.ofMinutes(5));
        var seed = claimed.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(),
                URI.create("http://127.0.0.1:9"), seed.getToken(), seed.getLeaseId(), seed.getEpoch()); // 接続しないダミー URL
        var now = Instant.now();
        var ready = bindings.compareAndSet(claimed, claimed.withAttestation(lease,
                new RuntimeResourceHandle("ssh-process", 1, Map.of("fixture", true)), now, now));
        return bindings.admitSession(new JdbcRuntimeSessionRepository(source),
                new RuntimeSessionRecord(
                        new RuntimeSession(id, UUID.randomUUID().toString(), "bootstrap", scope),
                        ready.getBindingId(), ready.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, now));
    }

    // D7-2: register-storage runs after reserve, so an unreserved
    // registration never reached its node and its refusal is final.
    // D7-2。register-storage は予約後に動く。予約のない登録はノードに一度も届いていないため、
    // その拒否は最終結果である。
    // 【補足】予約前の失敗は即 failed になり、保留一覧にも出ず、再 claim もできないことを確認する。
    @Test
    void anUnreservedRegistrationFailsOutrightAndIsNeverParked() {
        var operation = store.begin("tenant", "actor", "key", "mac", "/work/project", "Project");
        var intent = store.claim("tenant", "actor", operation.operationId(), "owner");
        store.fail(intent, "owner", "ssh_runtime_version_mismatch", false);
        var failed = store.get("tenant", "actor", operation.operationId());
        assertThat(failed.status()).isEqualTo("failed");
        assertThat(failed.failureCode()).isEqualTo("ssh_runtime_version_mismatch");
        jdbc.update("UPDATE ma_operation SET available_at = 0");
        assertThat(store.findParked(10)).isEmpty();
        assertThat(store.claim("tenant", "actor", operation.operationId(), "new")).isNull();
    }

    // A reserved one may have reached its node: it parks for one delay, so
    // a register-storage still running when its caller gave up ends first.
    // 予約済みならノードに届いた可能性がある。呼び出し元が断念してもまだ動いている register-storage
    // が先に終了できるよう、1回の遅延時間だけ保留する。
    // 【補足】予約後の失敗は BLOCKED で 60 秒超の遅延付きで保留され、遅延中は findParked に出ない。
    // 遅延を過ぎると出てきて、予約済み・元の失敗コード・元の登録情報が読める。reparkParked で再び先送りできる。
    @Test
    void aReservedRegistrationParksForTheDelayThenReadsAsReserved() {
        var intent = parkedReservation();
        assertThat(jdbc.queryForObject("SELECT delivery_state FROM ma_operation", String.class)).isEqualTo("BLOCKED");
        assertThat(jdbc.queryForObject("SELECT available_at - " + com.alibaba.qwen.code.runtimebroker.managedschema
                .ManagedSchemaTime.SQL_NOW + " > 60000 FROM ma_operation", Boolean.class)).isTrue();
        assertThat(store.findParked(10)).isEmpty();
        jdbc.update("UPDATE ma_operation SET available_at = 0");
        assertThat(store.findParked(10)).containsExactly(new StoreModels.ParkedOperation("tenant", null,
                intent.operationId(), JdbcSshWorkspaceStore.OPERATION));
        var parked = store.parked("tenant", intent.operationId()).orElseThrow();
        assertThat(parked.reserved()).isTrue();
        assertThat(parked.failureCode()).isEqualTo("ssh_runtime_identity_mismatch");
        assertThat(parked.intent().registration()).isEqualTo(registration(intent));
        assertThat(store.reparkParked("tenant", intent.operationId(), 60_000)).isTrue();
        assertThat(store.findParked(10)).isEmpty();
    }

    // Committed evidence finishes the registration as the original attempt
    // would have, exactly once.
    // コミット済みの証拠があれば、元の試行がそうするはずだったとおり、登録をちょうど1回完了する。
    // 【補足】completeParked は 1 回目だけ true。以降の complete / release はどちらも false で、ワークスペースは 1 件のまま。
    @Test
    void aParkedRegistrationWhoseMarkerLandedCompletesOnce() {
        var intent = parkedReservation();
        assertThat(store.completeParked("tenant", intent.operationId())).isTrue();
        var completed = store.get("tenant", "actor", intent.operationId());
        assertThat(completed.status()).isEqualTo("completed");
        assertThat(completed.workspaceId()).isEqualTo(intent.workspaceId());
        assertThat(store.verify(binding(intent))).isTrue();
        assertThat(jdbc.queryForObject("SELECT role FROM ma_workspace_access", String.class)).isEqualTo("OWNER");
        assertThat(store.completeParked("tenant", intent.operationId())).isFalse();
        assertThat(store.releaseParked("tenant", intent.operationId(), "x")).isFalse();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
    }

    // Evidence that the registration cannot land fails it and releases the
    // physical directory, so another registration can take it.
    // 登録が成立し得ない証拠があれば失敗とし、別の登録が利用できるよう物理ディレクトリを解放する。
    // 【補足】releaseParked で失敗確定するとストレージと所有者の予約行が消え、同じディレクトリを新しい登録が使えるようになる。
    // 解放後に遅れて来た complete / release は false（後から来た登録を壊さない）。
    @Test
    void aParkedRegistrationThatCannotLandFailsAndReleasesItsDirectory() {
        var intent = parkedReservation();
        assertThat(store.releaseParked("tenant", intent.operationId(), "ssh_runtime_identity_mismatch")).isTrue();
        var failed = store.get("tenant", "actor", intent.operationId());
        assertThat(failed.status()).isEqualTo("failed");
        assertThat(failed.failureCode()).isEqualTo("ssh_runtime_identity_mismatch");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isZero();
        assertThat(store.completeParked("tenant", intent.operationId())).isFalse();
        var next = store.begin("tenant", "actor", "key-2", "mac", "/work/project", "Project");
        var retry = store.claim("tenant", "actor", next.operationId(), "next");
        store.reserve(retry, "next", registration(retry));
        store.complete(retry, "next");
        assertThat(store.get("tenant", "actor", next.operationId()).status()).isEqualTo("completed");
        assertThat(store.completeParked("tenant", intent.operationId())).isFalse();
        assertThat(store.releaseParked("tenant", intent.operationId(), "late")).isFalse();
        assertThat(store.verify(binding(retry))).isTrue();
    }

    // 【補足】保留中に所有者行が消えた / 別登録 ID に変わった / 物理 ID が変わった場合、completeParked は workspace_unavailable で拒否し、
    // ワークスペースを作らず、ストレージは FENCE_ONLY のまま、保留も残す（別の実体に誤って結び付けないため）。
    @ParameterizedTest
    @ValueSource(strings = {"missing", "registration", "physical"})
    void publicationRequiresItsOriginalPhysicalOwner(String mismatch) {
        var intent = parkedReservation();
        if ("missing".equals(mismatch)) {
            jdbc.update("DELETE FROM ma_storage_owner");
        } else if ("registration".equals(mismatch)) {
            jdbc.update("UPDATE ma_storage_owner SET mount_registration_id = ?", UUID.randomUUID().toString());
        } else {
            jdbc.update("UPDATE ma_storage_owner SET physical_id = 'replacement'");
        }
        assertThatThrownBy(() -> store.completeParked("tenant", intent.operationId()))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner WHERE mount_state = 'READY'", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT registration_state FROM ma_storage", String.class)).isEqualTo("FENCE_ONLY");
        assertThat(store.parked("tenant", intent.operationId())).isPresent();
    }

    // A release never takes what another registration finished: it deletes
    // only this registration's unfinished reservation.
    // 他の登録が完了したものは解放せず、この登録自身の未完了の予約だけを削除する。
    // 【補足】ストレージが既に REGISTERED / READY（別経路で完了済み）なら、releaseParked はそれを削除しない。
    @Test
    void aReleaseLeavesAFinishedOwnerAlone() {
        var intent = parkedReservation();
        jdbc.update("UPDATE ma_storage SET registration_state = 'REGISTERED'");
        jdbc.update("UPDATE ma_storage_owner SET mount_state = 'READY'");
        assertThat(store.releaseParked("tenant", intent.operationId(), "x")).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
    }

    // 【補足】「予約済みで identity 不一致により失敗 → recovery_blocked で保留」の状態を作る共通ヘルパー（MySQL 版でも使う）。
    JdbcSshWorkspaceStore.Intent parkedReservation() {
        var operation = store.begin("tenant", "actor", "key", "mac", "/work/project", "Project");
        var intent = store.claim("tenant", "actor", operation.operationId(), "owner");
        store.reserve(intent, "owner", registration(intent));
        store.fail(intent, "owner", "ssh_runtime_identity_mismatch", false);
        assertThat(store.get("tenant", "actor", operation.operationId()).status()).isEqualTo("recovery_blocked");
        return intent;
    }

    // 【補足】claim の期限（claim_until）が切れた担当者の fail は無視され（状態は running のまま）、reserve は拒否され、
    // 別の担当者が claim し直せることを確認する。
    @Test
    void expiredOwnersCannotWriteFailureOrCompleteRegistration() {
        var operation = store.begin("tenant", "actor", "key", "mac", "/work/project", "Project");
        var intent = store.claim("tenant", "actor", operation.operationId(), "expired");
        jdbc.update("UPDATE ma_operation SET claim_until = "
                + com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime.SQL_NOW + " - 1000");
        store.fail(intent, "expired", "network_timeout", false);
        assertThat(store.get("tenant", "actor", operation.operationId()).status()).isEqualTo("running");
        assertThatThrownBy(() -> store.reserve(intent, "expired", registration(intent))).isInstanceOf(ManagedAgentException.class);
        assertThat(store.claim("tenant", "actor", operation.operationId(), "next")).isNotNull();
    }

    // 【補足】/work/project を予約済みのとき、別テナント・別ノード名でも子（/work/project/sub）や親（/work）は "overlaps" で拒否、
    // 無関係な /work/project-other は許可。所有者がローカル（LOCAL）種別でも重なりは同様に拒否される。
    @Test
    void rejectsParentAndChildDirectoriesAcrossNodesTenantsAndLocalOwners() {
        var operation = store.begin("tenant", "actor", "key", "mac", "/work/project", "Project");
        var intent = store.claim("tenant", "actor", operation.operationId(), "first");
        store.reserve(intent, "first", registration(intent));
        var nestedOperation = store.begin("another", "actor", "key", "alias", "/work/project/sub", "Sub");
        var nested = store.claim("another", "actor", nestedOperation.operationId(), "nested");
        assertThatThrownBy(() -> store.reserve(nested, "nested", registration(nested, "/work/project/sub", "3")))
                .hasMessageContaining("overlaps");
        assertThatThrownBy(() -> store.reserve(nested, "nested", registration(nested, "/work", "4")))
                .hasMessageContaining("overlaps");
        store.reserve(nested, "nested", registration(nested, "/work/project-other", "5"));
        jdbc.update("UPDATE ma_storage_owner SET storage_kind = 'LOCAL'");
        var localConflict = store.begin("third", "actor", "key", "alias", "/work/project/sub", "Sub");
        var candidate = store.claim("third", "actor", localConflict.operationId(), "third");
        assertThatThrownBy(() -> store.reserve(candidate, "third", registration(candidate, "/work/project/sub", "6")))
                .hasMessageContaining("overlaps");
    }

    // 【補足】親ディレクトリと子ディレクトリの予約を 2 スレッドで同時に行っても、成功は片方だけで所有者行は 1 件。
    @Test
    void concurrentParentAndChildReservationsHaveOnePhysicalWinner() throws Exception {
        var parent = store.begin("tenant", "actor", "parent", "mac", "/work/project", "Project");
        var child = store.begin("other", "actor", "child", "alias", "/work/project/sub", "Sub");
        var parentIntent = store.claim("tenant", "actor", parent.operationId(), "parent");
        var childIntent = store.claim("other", "actor", child.operationId(), "child");
        var start = new java.util.concurrent.CountDownLatch(1);
        try (var executor = java.util.concurrent.Executors.newFixedThreadPool(2)) {
            var first = executor.submit(() -> reserveAfter(start, parentIntent, "parent", registration(parentIntent)));
            var second = executor.submit(() -> reserveAfter(start, childIntent, "child",
                    registration(childIntent, "/work/project/sub", "3")));
            start.countDown();
            assertThat(java.util.List.of(first.get(), second.get())).containsExactlyInAnyOrder(true, false);
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
    }

    // 【補足】合図を待って reserve し、成功なら true、storage_overlapping_roots の競合なら false を返す。
    private boolean reserveAfter(java.util.concurrent.CountDownLatch start, JdbcSshWorkspaceStore.Intent intent,
            String owner, Map<String, Object> registration) throws InterruptedException {
        start.await();
        try {
            store.reserve(intent, owner, registration);
            return true;
        } catch (RuntimeBrokerException conflict) {
            assertThat(conflict.getCode()).isEqualTo("storage_overlapping_roots");
            return false;
        }
    }

    // 【補足】ストアの verify / 実行ストアに渡すコンテキスト紐付けを作る。
    private static ContextBinding binding(JdbcSshWorkspaceStore.Intent intent) {
        return new ContextBinding(intent.tenantId(), intent.workspaceId(), 1, intent.storageId(), ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
    }

    // 【補足】既定の登録情報（/work/project、inode=2）。
    static Map<String, Object> registration(JdbcSshWorkspaceStore.Intent intent) {
        return registration(intent, "/work/project", "2");
    }

    // 【補足】ノードから返る想定の登録情報を作る。identity はディレクトリの実体識別子、marker はノード側に書かれる
    // 登録マーカー（identity + テナント・ストレージ・登録 ID）。
    static Map<String, Object> registration(JdbcSshWorkspaceStore.Intent intent, String root, String inode) {
        Map<String, Object> identity = Map.of("root", root, "hostId", "host", "device", "1",
                "inode", inode, "birthTime", "3");
        var marker = new LinkedHashMap<String, Object>(identity);
        marker.put("version", 2);
        marker.put("tenantId", intent.tenantId());
        marker.put("storageId", intent.storageId());
        marker.put("registrationId", intent.registrationId());
        return Map.of("nodeId", intent.nodeId(), "identity", identity, "marker", marker, "qwenVersion", "0.25.1");
    }
}
