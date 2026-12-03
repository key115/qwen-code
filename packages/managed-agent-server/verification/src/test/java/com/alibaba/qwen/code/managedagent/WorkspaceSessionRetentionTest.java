package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceLifecycleStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.session.SessionLifecycleCoordinator;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Lazy;
import org.springframework.context.annotation.Primary;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.lang.Nullable;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.awaitility.Awaitility.await;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

// 【補足】このファイルの役割: クローズ後のセッションの「保持（retention）」系操作、
// つまりアーカイブ（archive）・アーカイブ解除（unarchive）・削除（delete）の結合テスト。
// - Spring Boot 全体を H2（MySQL 互換モード）で起動し、MockMvc で 2 つの API 入口
//   （公開 API /v1/agents/sessions/… と Web Shell API /api/agent/web-shell/v1/…）を呼び分ける。
// - 状態遷移の概略: ACTIVE →(close)→ CLOSED ⇄(archive/unarchive)⇄ ARCHIVED、
//   CLOSED/ARCHIVED →(delete)→ DELETED（削除後も墓標（tombstone）行が残り、記録済み操作の再生に応える）。
// - Idempotency-Key（冪等キー）による再生（replay）、権限の再チェック、ツールプロファイル
//   （files/shell/mcp 等）ごとの対応可否、ランタイムの後片付けが 1 回しか走らないことを検証する。
// - ランタイムは OnceCloseRuntime で偽装し、closeWorkspace が 2 回以上呼ばれたら失敗にする。
// 実 MySQL 版は WorkspaceSessionRetentionMySqlIT.java。
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:workspace-retention;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver", "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false", "qwen.managed-agent.dispatch.scan-delay=20ms",
        "qwen.managed-agent.dispatch.retry-initial-delay=50ms", "qwen.managed-agent.dispatch.retry-max-delay=100ms"})
@AutoConfigureMockMvc
@Import(WorkspaceSessionRetentionTest.Configuration.class)
class WorkspaceSessionRetentionTest {
    private static final String PUBLIC = "/v1/agents/sessions/";
    private static final String WEB = "/api/agent/web-shell/v1";
    @Autowired MockMvc mvc;
    @Autowired ObjectMapper mapper;
    @Autowired ManagedAgentStore store;
    @Autowired JdbcManagedSessionStore journal;
    @Autowired @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired OnceCloseRuntime runtime;
    @Autowired PlatformTransactionManager transactions;
    @Autowired SessionLifecycleCoordinator lifecycle;
    @Autowired JdbcManagedWorkspaceRegistry registry;
    @Autowired HarnessConnector harness;
    @Autowired com.alibaba.qwen.code.managedagent.session.HarnessCoordinator coordinator;

    // 【補足】close 済み（ランタイム停止の証拠あり）でも、Shell ライフサイクルに未対応の構成では
    // shell プロファイル（hosted-workspace-shell/1）のセッションに対する close/archive/unarchive/delete が
    // すべて無効になることを検証する。
    // 1. files プロファイルでは 4 つの機能（capabilities）が true
    // 2. Shell を有効にしたストアで投影（projection）を作り直しても、shell プロファイルへ切り替えると
    //    foreground_shell 以外は false（API 応答では foreground_shell も false）
    // 3. 両 API で 4 操作とも 409 workspace_unavailable になり、オペレーションや受領記録が増えない
    // 4. ランタイムの後片付けは最初の close の 1 回だけ
    // 対応していない操作を機能一覧で「可能」と見せないこと（投影と受付の一致）が目的。
    @Test
    void unsupportedShellLifecycleStaysDisabledDespiteCloseProof() throws Exception {
        String tenant = tenant();
        String session = closed(tenant, true);
        assertThat(runtime.supportsWorkspaceClose()).isTrue();
        assertThat(store.workspaceFilesEnabled()).isTrue();
        assertThat(store.workspaceShellEnabled()).isFalse();
        request(get(PUBLIC + session), tenant, "owner", null)
                .andExpect(jsonPath("$.capabilities.session_close").value(true))
                .andExpect(jsonPath("$.capabilities.session_archive").value(true))
                .andExpect(jsonPath("$.capabilities.session_unarchive").value(true))
                .andExpect(jsonPath("$.capabilities.session_delete").value(true));
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        var enabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var projection = new com.alibaba.qwen.code.managedagent.session.ManagedAgentService(enabled,
                new com.alibaba.qwen.code.managedagent.model.RequestDigests(), coordinator, harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        org.springframework.test.util.ReflectionTestUtils.setField(projection, "runtimeWarmer", runtime);
        assertThat(projection.getPublicSession(tenant, "owner", session).capabilities().sessionClose()).isTrue();
        assertThat(projection.getWebShellSession(tenant, "owner", session).capabilities().sessionDelete()).isTrue();
        int operations = jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session);
        int commands = jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session);
        jdbc.update("UPDATE ma_session SET tool_profile = ?, approval_mode = 'default', status = ?"
                + " WHERE tenant_id = ? AND session_id = ?", "hosted-workspace-shell/1", "ACTIVE", tenant, session);
        var publicCapabilities = projection.getPublicSession(tenant, "owner", session).capabilities();
        assertThat(publicCapabilities.foregroundShell()).isTrue();
        assertThat(publicCapabilities.sessionClose()).isFalse();
        assertThat(publicCapabilities.sessionArchive()).isFalse();
        assertThat(publicCapabilities.sessionUnarchive()).isFalse();
        assertThat(publicCapabilities.sessionDelete()).isFalse();
        var webCapabilities = projection.getWebShellSession(tenant, "owner", session).capabilities();
        assertThat(webCapabilities.foregroundShell()).isTrue();
        assertThat(webCapabilities.sessionClose()).isFalse();
        assertThat(webCapabilities.sessionArchive()).isFalse();
        assertThat(webCapabilities.sessionUnarchive()).isFalse();
        assertThat(webCapabilities.sessionDelete()).isFalse();
        request(get(PUBLIC + session), tenant, "owner", null)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.capabilities.foreground_shell").hasJsonPath())
                .andExpect(jsonPath("$.capabilities.foreground_shell").value(false))
                .andExpect(jsonPath("$.capabilities.session_close").value(false))
                .andExpect(jsonPath("$.capabilities.session_archive").value(false))
                .andExpect(jsonPath("$.capabilities.session_unarchive").value(false))
                .andExpect(jsonPath("$.capabilities.session_delete").value(false));
        request(post(WEB + "/sessions/get").contentType(MediaType.APPLICATION_JSON)
                .content(mapper.writeValueAsString(java.util.Map.of("sessionId", session))), tenant, "owner", null)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.capabilities.foregroundShell").hasJsonPath())
                .andExpect(jsonPath("$.capabilities.foregroundShell").value(false))
                .andExpect(jsonPath("$.capabilities.sessionClose").value(false))
                .andExpect(jsonPath("$.capabilities.sessionArchive").value(false))
                .andExpect(jsonPath("$.capabilities.sessionUnarchive").value(false))
                .andExpect(jsonPath("$.capabilities.sessionDelete").value(false));
        for (String operation : new String[] {"close", "archive", "unarchive", "delete"}) {
            web(operation, tenant, session, "owner", "shell-" + operation)
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.error.code").value("workspace_unavailable"));
            var mutation = "delete".equals(operation) ? delete(PUBLIC + session) : post(PUBLIC + session + "/" + operation);
            request(mutation, tenant, "owner", "shell-public-" + operation)
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.error.code").value("workspace_unavailable"));
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session)).isEqualTo(operations);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session)).isEqualTo(commands);
        assertThat(runtime.calls.get(session)).isEqualTo(1);
    }

    // 【補足】公開 API では拒否される shell セッションの close でも、内部の子プロセス（child run）
    // からの close（store.beginWorkspaceLifecycle を直接呼ぶ経路）は受理されることを検証する。
    // 外部向けの制限が内部の後片付けまで止めてしまわないようにするため。
    @Test
    void internalChildCloseStillAdmitsShellSessionsThatPublicLifecycleRefuses() throws Exception {
        String tenant = tenant();
        String session = create(tenant);
        jdbc.update("UPDATE ma_session SET tool_profile = 'hosted-workspace-shell/1', approval_mode = 'default'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, session);
        web("close", tenant, session, "owner", "shell-public-close")
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("workspace_unavailable"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session)).isZero();
        var admission = store.beginWorkspaceLifecycle(tenant, session, OperationKind.CLOSE, "owner",
                "owner-digest", "child-close-run", "close-digest", true);
        jdbc.update("UPDATE ma_operation SET state = 'COMPLETED', delivery_state = 'CONFIRMED',"
                + " available_at = available_at + 3600000 WHERE tenant_id = ? AND session_id = ? AND operation_id = ?",
                tenant, session, admission.operation().operationId());
        assertThat(admission.replayed()).isFalse();
        assertThat(admission.operation().kind()).isEqualTo(OperationKind.CLOSE);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session)).isEqualTo(1);
    }

    // 【補足】各ツールプロファイル（@ValueSource の 4 種類）で、アーカイブ/解除が 2 つの API 間で冪等キーを
    // 共有して再生され、セッションを再オープン（ACTIVE に戻す）せず、後片付けも繰り返さないことを検証する。
    // - 公開 API で archive → Web Shell API で同じキーを送ると replayed=true で同じ operationId が返る
    // - unarchive 後の状態は closed（再オープンではない）。X-Qwen-Idempotent-Replay ヘッダーで初回/再生を区別する
    // - 再アーカイブ後に同じキー "unarchive" を送っても新規実行されず記録済み結果が返るため、状態は archived のまま
    // - クローズ後の書き込み元取得はフェンスで拒否。イベント数（archived=2, unarchived=1）と後片付け 1 回も確認する
    @ParameterizedTest
    @ValueSource(strings = {"hosted-workspace-files/1", "hosted-workspace-files/2", "hosted-workspace-shell/1", "hosted-workspace-mcp/1"})
    void archivesAndUnarchivesAcrossSurfacesWithoutReopeningOrRepeatingCleanup(String profile) throws Exception {
        String tenant = tenant();
        String session = closed(tenant, true);
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?", profile, tenant, session);
        request(get(PUBLIC + session), tenant, "owner", null)
                .andExpect(jsonPath("$.capabilities.session_archive").value(true))
                .andExpect(jsonPath("$.capabilities.session_unarchive").value(true))
                .andExpect(jsonPath("$.capabilities.session_delete").value(true))
                .andExpect(jsonPath("$.capabilities.session_lifecycle").value(false));
        JsonNode archive = archive(tenant, session, "archive");
        assertThat(archive.path("status").asText()).isEqualTo("completed");
        web("archive", tenant, session, "owner", "archive").andExpect(status().isAccepted())
                .andExpect(jsonPath("$.operationId").value(archive.path("id").asText()))
                .andExpect(jsonPath("$.replayed").value(true));
        web("unarchive", tenant, session, "owner", "unarchive").andExpect(status().isOk())
                .andExpect(header().string("X-Qwen-Idempotent-Replay", "false"))
                .andExpect(jsonPath("$.status").value("closed"))
                .andExpect(jsonPath("$.capabilities.sessionArchive").value(true));
        request(post(PUBLIC + session + "/unarchive"), tenant, "owner", "unarchive")
                .andExpect(status().isOk()).andExpect(header().string("X-Qwen-Idempotent-Replay", "true"));
        archive(tenant, session, "archive-again");
        request(post(PUBLIC + session + "/unarchive"), tenant, "owner", "unarchive")
                .andExpect(status().isOk()).andExpect(jsonPath("$.status").value("archived"));
        // D3: the session was closed on files-v2, so a protocol-2 lifecycle
        // operation exists and the claim gate names the fence
        // (workspace_lifecycle_claim_fenced) ahead of the v1 admission-closed code.
        // D3。このセッションは files-v2 でクローズしたため、プロトコル 2 のライフサイクル操作が存在
        // する。処理権のガードは v1 の受付終了コードより先にフェンスの workspace_lifecycle_claim_fenced
        // を返す。
        assertThatThrownBy(() -> journal.acquireWriter(tenant, session, "b".repeat(43),
                new AcquireWriterRequest("ws", "late", 60_000L))).isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_lifecycle_claim_fenced"));
        assertThat(count(tenant, session, "session.archived")).isEqualTo(2);
        assertThat(count(tenant, session, "session.unarchived")).isEqualTo(1);
        assertThat(runtime.calls.get(session)).isEqualTo(1);
    }

    // 【補足】クローズ済み/アーカイブ済み（archived 引数）の各プロファイルのセッションを、ランタイムを
    // 再起動せずに削除でき、ジャーナルを退役（retire）させることを検証する。
    // - 削除完了後、セッションの取得は 404、ただしオペレーション自体は参照できる
    // - 同じキーの DELETE は再生（replayed=true）、新しいキーの DELETE や unarchive は 404
    // - ジャーナル先頭（ma_session_head）は DELETED、retirement_operation_id に削除操作の ID が記録される
    // - session.deleted イベントは 1 件、ランタイムの後片付けは close 時の 1 回だけ
    @ParameterizedTest
    @CsvSource({"false, hosted-workspace-files/1", "true, hosted-workspace-files/1",
            "false, hosted-workspace-shell/1", "true, hosted-workspace-shell/1",
            "false, hosted-workspace-mcp/1", "true, hosted-workspace-mcp/1"})
    void deletesClosedOrArchivedWithoutRuntimeAndRetiresTheJournal(boolean archived, String profile) throws Exception {
        String tenant = tenant();
        String session = closed(tenant, true);
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?", profile, tenant, session);
        if (archived) {
            archive(tenant, session, "archive");
        }
        JsonNode deletion = json(web("delete", tenant, session, "owner", "delete")
                .andExpect(status().isAccepted()));
        String id = deletion.path("operationId").asText();
        await().untilAsserted(() -> assertThat(store.findOperation(tenant, session, id).orElseThrow().state())
                .isEqualTo("COMPLETED"));
        request(get(PUBLIC + session), tenant, "owner", null).andExpect(status().isNotFound());
        request(get(PUBLIC + session + "/operations/" + id), tenant, "owner", null)
                .andExpect(status().isOk()).andExpect(jsonPath("$.admission_stage").value("java_durable"));
        request(delete(PUBLIC + session), tenant, "owner", "delete").andExpect(status().isAccepted())
                .andExpect(jsonPath("$.id").value(id)).andExpect(jsonPath("$.replayed").value(true));
        request(delete(PUBLIC + session), tenant, "owner", "fresh").andExpect(status().isNotFound());
        request(post(PUBLIC + session + "/unarchive"), tenant, "owner", "unarchive").andExpect(status().isNotFound());
        assertThat(jdbc.queryForObject("SELECT state FROM ma_session_head WHERE tenant_id = ?"
                + " AND session_id = ?", String.class, tenant, session)).isEqualTo("DELETED");
        assertThat(jdbc.queryForObject("SELECT retirement_operation_id FROM ma_session WHERE tenant_id = ?"
                + " AND session_id = ?", String.class, tenant, session)).isEqualTo(id);
        assertThat(count(tenant, session, "session.deleted")).isEqualTo(1);
        assertThat(runtime.calls.get(session)).isEqualTo(1);
    }

    // 【補足】外部 Shell プロファイル（EXTERNAL_SHELL）の ACTIVE なセッションは、close を経ずに
    // プロトコル 1 で直接削除できることを検証する。operation の lifecycle_protocol_version が 1 であることを確認する。
    @Test
    void anActiveExternalShellSessionDeletesOnItsNegotiatedProtocol() throws Exception {
        String tenant = tenant();
        String session = create(tenant);
        jdbc.update("UPDATE ma_session SET tool_profile = ?, approval_mode = 'default'"
                + " WHERE tenant_id = ? AND session_id = ?",
                WorkspaceToolProfiles.EXTERNAL_SHELL, tenant, session);
        // The external Shell lane can only ever negotiate protocol 1, so a live
        // Session on that profile must be admitted for DELETE instead of
        // falling into the closed-only protocol-0 path. Reading the advertised
        // capability first keeps the admission and the projection in step.
        // 外部 Shell のレーンでネゴシエーションできるのはプロトコル 1 だけである。このプロファイルの生存
        // 中セッションへの DELETE は、クローズ済みに限定するプロトコル 0 の経路に入れず、受理する必要が
        // ある。先に通知済みの機能を読むことで、受付と投影を一致させる。
        request(get(PUBLIC + session), tenant, "owner", null)
                .andExpect(jsonPath("$.capabilities.session_delete").value(true));
        String id = json(request(delete(PUBLIC + session), tenant, "owner", "delete")
                .andExpect(status().isAccepted())).path("id").asText();
        await().untilAsserted(() -> assertThat(store.findOperation(tenant, session, id)
                .orElseThrow().state()).isEqualTo("COMPLETED"));
        assertThat(jdbc.queryForObject("SELECT lifecycle_protocol_version FROM ma_operation"
                + " WHERE tenant_id = ? AND session_id = ? AND operation_id = ?",
                Integer.class, tenant, session, id)).isEqualTo(1);
        assertThat(store.requireSession(tenant, session).status()).isEqualTo("DELETED");
        assertThat(runtime.calls.get(session)).isEqualTo(1);
    }

    // 【補足】古いワーカー（old-worker）が処理権を取ったまま RECOVERY_BLOCKED にした削除操作を、
    // 後から復旧処理（lifecycle.recoverOperations）で完了できることを検証する。
    // 1. 削除を受け付け、old-worker が処理権を取得して 1 日後まで回復保留（blocked）にする
    // 2. 保留中は配信対象にならず、他ワーカーも処理権を取れない
    // 3. available_at を 0 にして期限到来を模擬し、recoverOperations を呼ぶ
    // 4. COMPLETED になり、claimGeneration は 2（引き継ぎで世代が進む）、失敗コードは消え、セッションは DELETED
    // ランタイムを再度呼ばずに済む（後片付けは close 時の 1 回のまま）ことも確認する。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void recoversDeletionBlockedByAnOlderCoordinatorWithoutRuntime(boolean archived) throws Exception {
        String tenant = tenant();
        String session = closed(tenant, true);
        if (archived) {
            archive(tenant, session, "archive");
        }
        String id = new TransactionTemplate(transactions).execute(ignored -> {
            var admitted = store.beginWorkspaceLifecycle(tenant, session,
                    OperationKind.DELETE,
                    "owner", "actor-digest", "delete", "digest", false);
            var claim = store.claimOperation(tenant, session, admitted.operation().operationId(),
                    "old-worker", Duration.ofMinutes(1)).orElseThrow();
            store.blockLifecycleOperation(tenant, session, claim.operationId(), "old-worker",
                    claim.claimGeneration(), "workspace_close_identity_unverified",
                    System.currentTimeMillis() + Duration.ofDays(1).toMillis());
            return claim.operationId();
        });
        assertThat(store.findOperation(tenant, session, id).orElseThrow().state()).isEqualTo("RECOVERY_BLOCKED");
        assertThat(store.findDeliverableOperations(Long.MAX_VALUE, 100)).noneMatch(target -> id.equals(target.operationId()));
        assertThat(store.claimOperation(tenant, session, id, "early-worker", Duration.ofMinutes(1))).isEmpty();
        jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE tenant_id = ? AND operation_id = ?", tenant, id);
        lifecycle.recoverOperations();
        await().untilAsserted(() -> assertThat(store.findOperation(tenant, session, id).orElseThrow().state()).isEqualTo("COMPLETED"));
        var completed = store.findOperation(tenant, session, id).orElseThrow();
        assertThat(completed.claimGeneration()).isEqualTo(2);
        assertThat(completed.failureCode()).isNull();
        assertThat(completed.admissionStage()).isEqualTo("JAVA_DURABLE");
        assertThat(store.requireSession(tenant, session).status()).isEqualTo("DELETED");
        assertThat(jdbc.queryForObject("SELECT retirement_operation_id FROM ma_session WHERE tenant_id = ?"
                + " AND session_id = ?", String.class, tenant, session)).isEqualTo(id);
        assertThat(count(tenant, session, "session.deleted")).isEqualTo(1);
        assertThat(runtime.calls.get(session)).isEqualTo(1);
    }

    // 【補足】unarchive の冪等キーの範囲を検証する。
    // - 同じキー "same" でもセッションが違えば別の要求として扱う（セッション単位のスコープ）
    // - "Same" と "same" は別キー（大文字小文字を区別する）
    // - 削除後も、記録済みのキーには最後に見えた状態（closed）で応答し続ける。新しいキーは 404
    // - ストレージの移行フェンス（migration fence）があっても、削除済み行への応答は 409 にならない
    @Test
    void unarchiveKeysAreScopedBySessionAndCaseAndReplayAfterDeletion() throws Exception {
        String tenant = tenant();
        String first = closed(tenant, false);
        String second = closed(tenant, false);
        for (String session : new String[] {first, second}) {
            archive(tenant, session, "archive");
            web("unarchive", tenant, session, "owner", "same").andExpect(status().isOk())
                    .andExpect(header().string("X-Qwen-Idempotent-Replay", "false"));
        }
        archive(tenant, first, "Archive");
        web("unarchive", tenant, first, "owner", "Same").andExpect(status().isOk())
                .andExpect(header().string("X-Qwen-Idempotent-Replay", "false"))
                .andExpect(jsonPath("$.capabilities.tasks").value(true));
        String id = json(request(delete(PUBLIC + first), tenant, "owner", "delete")
                .andExpect(status().isAccepted())).path("id").asText();
        await().untilAsserted(() -> assertThat(store.findOperation(tenant, first, id).orElseThrow().state())
                .isEqualTo("COMPLETED"));
        // A migration fence on the Session's storage must not turn the
        // tombstone's answers into the retryable 409: the fence gates work
        // the Session could still accept, and a deleted Session accepts
        // none. The recorded unarchive below keeps answering through it,
        // while the fresh key meets the same 404 every other read gets.
        // セッションのストレージに移行フェンスがあっても、削除済み行への応答は再試行可能な 409
        // に変えない。フェンスはセッションがまだ受け得る作業を制限するもので、削除済みセッションが
        // 受け付ける作業はない。記録済みのアーカイブ解除には引き続き応答し、新しいキーではほかの読み取り
        // と同じ 404 を返す。
        String fence = UUID.randomUUID().toString();
        if (jdbc.update("UPDATE ma_storage SET fence_operation_id = ? WHERE tenant_id = ? AND storage_id = ?",
                fence, tenant, "storage") == 0) {
            jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id,"
                            + " fence_operation_id) VALUES (?, 'storage', ?)",
                    tenant, fence);
        }
        // Replay-first, like every other mutation path: the recorded
        // success answers its body with the Session as last visible
        // (closed), never a 404 for the later delete — and the tombstone's
        // capabilities stop advertising the routes that now 404.
        // ほかの変更経路と同様に、先に再実行を検査する。記録済みの成功については、その後の削除による
        // 404 ではなく、最後に見えた状態（closed）のセッションを本文で返す。削除済み行の機能一覧では、
        // 現在 404 を返すルートの提示をやめる。
        web("unarchive", tenant, first, "owner", "same").andExpect(status().isOk())
                .andExpect(header().string("X-Qwen-Idempotent-Replay", "true"))
                .andExpect(jsonPath("$.status").value("closed"))
                .andExpect(jsonPath("$.capabilities.tasks").value(false))
                .andExpect(jsonPath("$.capabilities.sessionClose").value(false))
                .andExpect(jsonPath("$.capabilities.sessionArchive").value(false))
                .andExpect(jsonPath("$.capabilities.sessionUnarchive").value(false))
                .andExpect(jsonPath("$.capabilities.sessionDelete").value(false));
        web("unarchive", tenant, first, "owner", "fenced-fresh")
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("session_not_found"));
        assertThat(count(tenant, first, "session.unarchived")).isEqualTo(2);
    }

    // 【補足】権限が「変更」「再生」「削除済み行（墓標）の操作参照」のたびに再チェックされることを検証する。
    // - reader は機能一覧がすべて false で、archive/unarchive/delete は 403、権限のない者は 404
    // - owner の権限を消すと、記録済みキーの再生でも 404（再生だからといって権限確認を省かない）
    // - 削除後も、同じテナントでアクセス権のある reader はオペレーションを参照できるが、別テナントからは 404
    @Test
    void permissionsAreRecheckedForMutationsReplaysAndTombstoneOperations() throws Exception {
        String tenant = tenant();
        String session = closed(tenant, false);
        grant(tenant, "reader");
        request(post(WEB + "/sessions/get").contentType(MediaType.APPLICATION_JSON)
                .content(mapper.writeValueAsString(java.util.Map.of("sessionId", session))), tenant, "reader", null)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.capabilities.sessionClose").value(false))
                .andExpect(jsonPath("$.capabilities.sessionArchive").value(false))
                .andExpect(jsonPath("$.capabilities.sessionUnarchive").value(false))
                .andExpect(jsonPath("$.capabilities.sessionDelete").value(false));
        for (String operation : new String[] {"archive", "unarchive", "delete"}) {
            web(operation, tenant, session, "reader", "key").andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.error.code").value("session_operation_forbidden"));
            web(operation, tenant, session, "unknown", "key").andExpect(status().isNotFound());
        }
        JsonNode archive = archive(tenant, session, "archive");
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ? AND actor_id = ?",
                tenant, "owner".getBytes(StandardCharsets.UTF_8));
        web("archive", tenant, session, "owner", "archive").andExpect(status().isNotFound());
        request(get(PUBLIC + session + "/operations/" + archive.path("id").asText()), tenant, "reader", null)
                .andExpect(status().isOk());
        grant(tenant, "owner");
        String id = json(web("delete", tenant, session, "owner", "delete").andExpect(status().isAccepted()))
                .path("operationId").asText();
        await().untilAsserted(() -> assertThat(store.requireSession(tenant, session).status()).isEqualTo("DELETED"));
        request(get(PUBLIC + session + "/operations/" + id), tenant, "reader", null).andExpect(status().isOk());
        request(get(PUBLIC + session + "/operations/" + id), tenant(), "owner", null).andExpect(status().isNotFound());
    }

    // 【補足】操作の前提状態とクローズの証拠の検査を検証する。
    // - ACTIVE からの archive/unarchive は 409 session_state_conflict
    // - DB 上で状態だけ CLOSED/ARCHIVED に書き換えた（正式な close 操作＝停止の証拠がない）セッションは
    //   archive/delete/unarchive が 409 workspace_unavailable になり、機能一覧でも archive が false
    @Test
    void archiveAndUnarchiveSourceStatesAndMissingCloseProofAreRefused() throws Exception {
        String tenant = tenant();
        String session = create(tenant);
        for (String operation : new String[] {"archive", "unarchive"}) {
            web(operation, tenant, session, "owner", "key").andExpect(status().isConflict())
                    .andExpect(jsonPath("$.error.code").value("session_state_conflict"));
        }
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        for (String operation : new String[] {"archive", "delete"}) {
            web(operation, tenant, session, "owner", "key").andExpect(status().isConflict())
                    .andExpect(jsonPath("$.error.code").value("workspace_unavailable"));
        }
        jdbc.update("UPDATE ma_session SET status = 'ARCHIVED' WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        web("unarchive", tenant, session, "owner", "key").andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("workspace_unavailable"));
        request(get(PUBLIC + session), tenant, "owner", null)
                .andExpect(jsonPath("$.capabilities.session_archive").value(false));
    }

    // 【補足】空白・末尾スペース・制御文字を含む冪等キーは、trim などで勝手に正規化せず 400
    // invalid_idempotency_key で拒否することを検証する。正規化すると別々のキーが同一視される恐れがあるため。
    @ParameterizedTest
    @ValueSource(strings = {"contains space", "trailing ", "\tcontrol"})
    void invalidKeysAreRejectedWithoutNormalization(String key) throws Exception {
        String tenant = tenant();
        String session = closed(tenant, false);
        web("archive", tenant, session, "owner", key).andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_idempotency_key"));
        assertThat(store.requireSession(tenant, session).status()).isEqualTo("CLOSED");
    }

    // 【補足】クローズ後にランタイム側の close 対応がなくなっても（supportRemoved=true）、
    // アーカイブ・解除・削除といったメタデータ操作は引き続き可能であることを検証する。
    // これらは DB 上の状態変更だけでランタイムを必要としないため。close の機能は false になる。
    @Test
    void metadataSurvivesRuntimeSupportRemoval() throws Exception {
        String tenant = tenant();
        String session = closed(tenant, false);
        runtime.supportRemoved = true;
        try {
            archive(tenant, session, "archive");
            web("unarchive", tenant, session, "owner", "unarchive").andExpect(status().isOk())
                    .andExpect(jsonPath("$.capabilities.sessionClose").value(false))
                    .andExpect(jsonPath("$.capabilities.sessionArchive").value(true));
            String id = json(web("delete", tenant, session, "owner", "delete").andExpect(status().isAccepted()))
                    .path("operationId").asText();
            await().untilAsserted(() -> assertThat(store.findOperation(tenant, session, id).orElseThrow().state()).isEqualTo("COMPLETED"));
            assertThat(runtime.calls.get(session)).isEqualTo(1);
        } finally {
            runtime.supportRemoved = false;
        }
    }

    // 【補足】処理中の状態（CLOSING/DELETING）では新規の archive/unarchive/delete が 409
    // session_state_conflict になり、回復保留（RECOVERY_BLOCKED）のオペレーションが残っている場合は
    // 409 session_operation_active になることを検証する。並行する操作同士が衝突しないようにするため。
    @Test
    void pendingStatesAndBlockedOperationsRejectFreshMetadataRequests() throws Exception {
        String tenant = tenant();
        String session = closed(tenant, false);
        for (String state : new String[] {"CLOSING", "DELETING"}) {
            jdbc.update("UPDATE ma_session SET status = ? WHERE tenant_id = ? AND session_id = ?", state, tenant, session);
            for (String operation : new String[] {"archive", "unarchive", "delete"}) {
                web(operation, tenant, session, "owner", "fresh").andExpect(status().isConflict())
                        .andExpect(jsonPath("$.error.code").value("session_state_conflict"));
            }
        }
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?", tenant, session);
        String blockedOperationId = "op_" + UUID.randomUUID();
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, target_kind, target_id, request_json, phase, tenant_id, session_id, operation_id, operation_kind,"
                + " actor_digest, idempotency_key, request_digest, state, admission_stage, delivery_state,"
                + " session_status_before, available_at, gmt_create, gmt_modified)"
                + " VALUES (?, 'SESSION', ?, 'SESSION', ?, '{}', 'RECOVERY_BLOCKED', ?, ?, ?, 'CLOSE', '', 'blocked', 'digest', 'RECOVERY_BLOCKED', 'JAVA_DURABLE',"
                + " 'BLOCKED', 'ACTIVE', ?, 0, 0)",
                ManagedIdentityRefs.operationRef("CLOSE", tenant, "SESSION", session, session, blockedOperationId),
                session, session, tenant, session, blockedOperationId, Long.MAX_VALUE);
        web("archive", tenant, session, "owner", "fresh").andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("session_operation_active"));
        web("delete", tenant, session, "owner", "fresh").andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("session_operation_active"));
        jdbc.update("UPDATE ma_session SET status = 'ARCHIVED' WHERE tenant_id = ? AND session_id = ?", tenant, session);
        web("unarchive", tenant, session, "owner", "fresh").andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("session_operation_active"));
    }

    // 【補足】冪等キーは 128 文字まで受け付け、129 文字は拒否することを検証する。
    // エラーコードは入口（adapter）ごとに異なる: 公開 API は invalid_idempotency_key、Web Shell API は invalid_request。
    @Test
    void maximumLengthKeyIsAcceptedAndOversizedKeysAreRejectedByEachAdapter() throws Exception {
        String tenant = tenant();
        String session = closed(tenant, false);
        request(post(PUBLIC + session + "/archive"), tenant, "owner", "a".repeat(129)).andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_idempotency_key"));
        web("archive", tenant, session, "owner", "a".repeat(129)).andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));
        archive(tenant, session, "a".repeat(128));
        web("unarchive", tenant, session, "owner", "a".repeat(128)).andExpect(status().isOk());
    }

    // 【補足】テスト用ヘルパー群:
    // - closed: セッションを作り、withJournal なら書き込み元の取得→封印でジャーナルを用意してから close し、
    //   CLOSED になるまで待って ID を返す
    // - create: ワークスペースと owner の権限を（なければ）用意し、公開 API でセッションを作成する
    // - archive / web / request: 公開 API・Web Shell API の呼び出しを簡潔に書くためのラッパー
    //   （テナントヘッダー・認証主体・冪等キーを付与する）
    // - count: 指定種類の公開イベント（ma_public_event）の件数を数える
    private String closed(String tenant, boolean withJournal) throws Exception {
        String session = create(tenant);
        if (withJournal) {
            String token = "a".repeat(43);
            var writer = journal.acquireWriter(tenant, session, token, new AcquireWriterRequest("ws", "original", 60_000L));
            journal.sealWriter(tenant, session, token, new SealWriterRequest("ws", "original", writer.writerGeneration()));
        }
        request(post(PUBLIC + session + "/close"), tenant, "owner", "close").andExpect(status().isAccepted());
        await().untilAsserted(() -> assertThat(store.requireSession(tenant, session).status()).isEqualTo("CLOSED"));
        return session;
    }

    private String create(String tenant) throws Exception {
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace WHERE tenant_id = ?", Integer.class, tenant) == 0) {
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                    + " display_name, config_ref, policy_ref, state) VALUES (?, 'ws', 1, 'storage', 'Workspace', ?, ?, 'ACTIVE')",
                    tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
            grant(tenant, "owner");
        }
        return json(request(post("/v1/agents/sessions").contentType(MediaType.APPLICATION_JSON)
                .content("{\"agent_id\":\"qwen-code\",\"input\":[],\"workspace\":{\"workspace_id\":\"ws\"}}"),
                tenant, "owner", UUID.randomUUID().toString()).andExpect(status().isAccepted())).path("id").asText();
    }

    private JsonNode archive(String tenant, String session, String key) throws Exception {
        return json(request(post(PUBLIC + session + "/archive"), tenant, "owner", key).andExpect(status().isAccepted()));
    }

    private ResultActions web(String operation, String tenant, String session, String actor, String key) throws Exception {
        return request(post(WEB + "/sessions/" + operation).contentType(MediaType.APPLICATION_JSON)
                .content(mapper.writeValueAsString(java.util.Map.of("sessionId", session, "idempotencyKey", key))), tenant, actor, null);
    }

    private ResultActions request(MockHttpServletRequestBuilder request, String tenant, String actor, String key) throws Exception {
        request.header(TenantContextFilter.HEADER, tenant).principal(actor(tenant, actor));
        if (key != null) {
            request.header("Idempotency-Key", key);
        }
        return mvc.perform(request);
    }

    private JsonNode json(ResultActions result) throws Exception { return mapper.readTree(result.andReturn().getResponse().getContentAsString()); }
    private String tenant() { return UUID.randomUUID().toString(); }
    private int count(String tenant, String session, String type) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ? AND session_id = ? AND event_type = ?",
                Integer.class, tenant, session, type);
    }
    private void grant(String tenant, String actor) {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES (?, 'ws', ?, 'OPERATOR')",
                tenant, actor.getBytes(StandardCharsets.UTF_8));
    }
    private AuthenticatedTenantActor actor(String tenant, String id) {
        return new AuthenticatedTenantActor() {
            public String getName() { return id; }
            public String tenantId() { return tenant; }
            public String actorId() { return id; }
        };
    }

    // 【補足】テスト専用の Bean 定義（@Primary で本番 Bean を置き換える）。
    // HarnessConnector は実行基盤なしでライフサイクルにだけ対応すると宣言し、
    // ManagedAgentStore はワークスペースのファイル機能を有効にして組み立て直す。
    @TestConfiguration
    static class Configuration {
        @Bean RuntimeBindingRepository lifecycleBindings(javax.sql.DataSource source) {
            return new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        }
        @Bean @Primary HarnessConnector uninitializedHarness() {
            return new UnavailableHarnessConnector() {
                public boolean supportsLifecycle() { return true; }
                public boolean supportsSavedLifecycle(String profile) {
                    // The external Shell lane negotiates a saved lifecycle on
                    // protocol 1; its Runtime answers publish/settle directly.
                    // 外部 Shell のレーンはプロトコル 1 で永続化ライフサイクルをネゴシエーションし、その
                    // Runtime が publish と settle に直接応答する。
                    return WorkspaceToolProfiles.EXTERNAL_SHELL.equals(profile)
                            || super.supportsSavedLifecycle(profile);
                }
                public void detachLifecycle(com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord operation) {}
            };
        }
        @Bean @Primary OnceCloseRuntime retentionRuntime() { return new OnceCloseRuntime(); }
        @Bean @Primary ManagedAgentStore retentionStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
                ObjectMapper mapper, JdbcManagedWorkspaceRegistry registry,
                WorktreeFiles worktreeFiles, JdbcManagedSessionSkills skills, ExtensionPackages extensions,
                @Nullable JdbcWorkspaceLifecycleStore lifecycle, @Nullable JdbcManagedAgentDefinitionStore definitions,
                @Nullable JdbcSessionWorktreeStore worktrees,
                @Lazy @Nullable JdbcManagedExtensionRecordStore records) {
            var properties = new ManagedAgentProperties();
            properties.getHarness().setWorkspaceFilesEnabled(true);
            return new ManagedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry,
                    properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), worktreeFiles,
                    skills, extensions, lifecycle, definitions, worktrees, records);
        }
    }

    // 【補足】ランタイムのテスト用偽物。closeWorkspace の呼び出し回数をセッションごとに数え、
    // 2 回目が来たら AssertionError（"Cleanup repeated after close"）にする。アーカイブ・削除などの
    // 後続操作でランタイムの後片付けが繰り返されないことを保証するため。warm/drain や旧方式の
    // close も呼ばれてはならないので例外にしている。supportRemoved でランタイムの close 非対応を模擬する。
    static class OnceCloseRuntime implements RuntimeWarmer {
        final ConcurrentHashMap<String, Integer> calls = new ConcurrentHashMap<>();
        public boolean isEnabled() { return false; }
        volatile boolean supportRemoved;
        public boolean supportsWorkspaceClose() {
            return !supportRemoved;
        }
        public CompletionStage<Void> warm(String id) { throw new AssertionError("Unexpected warm"); }
        public CompletionStage<Void> drain(String id) { throw new AssertionError("Unexpected drain"); }
        public void requestWorkspaceClose(String tenant, String id) { throw new AssertionError("Unexpected legacy close"); }
        public CompletionStage<Void> closeWorkspace(String tenant, String id) {
            record(id);
            return CompletableFuture.completedFuture(null);
        }
        private void record(String id) {
            if (calls.merge(id, 1, Integer::sum) > 1) {
                throw new AssertionError("Cleanup repeated after close");
            }
        }
    }
}
