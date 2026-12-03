package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceLifecycleStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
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

import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;

import static org.assertj.core.api.Assertions.*;
import static org.awaitility.Awaitility.await;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

// 【補足】このファイルの役割: ワークスペース上のセッションを「閉じる（close）」API の結合テスト。
// - Spring Boot アプリ全体をインメモリの H2 DB（MySQL 互換モード）で起動し、MockMvc で HTTP を
//   擬似的に呼ぶ（実サーバーは立てない）。
// - close は 2 つの入口（/v1/agents/sessions/{id}/close と Web Shell 用の
//   /api/agent/web-shell/v1/sessions/close）から受け付け、非同期の CLOSE オペレーションとして
//   ACTIVE → CLOSING → CLOSED と状態遷移する。
// - 実際のランタイム停止は下の CloseRuntime（RuntimeWarmer のテスト用実装）で代替し、
//   CompletableFuture の完了タイミングをテストから制御する。
// 同じ機能を実 MySQL で検証するのが WorkspaceSessionCloseMySqlIT.java。
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:workspace-close;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver", "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.dispatch.scan-delay=20ms", "qwen.managed-agent.dispatch.retry-initial-delay=50ms",
        "qwen.managed-agent.dispatch.retry-max-delay=100ms"})
@AutoConfigureMockMvc
@Import(WorkspaceSessionCloseTest.Configuration.class)
class WorkspaceSessionCloseTest {
    @Autowired MockMvc mvc;
    @Autowired ObjectMapper mapper;
    @Autowired ManagedAgentStore store;
    @Autowired JdbcManagedSessionStore journal;
    @Autowired @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired CloseRuntime runtime;

    // 【補足】2 つの API 入口が同じ Idempotency-Key の close を 1 つのオペレーションとして再生
    // （replay）すること、そしてアクセス権を取り消された後でも永続的な後片付けが完了するまで待つことを検証する。
    // 手順:
    // 1. セッションを作り、close の結果 Future を未完了のまま用意（ランタイム停止が「処理中」の状態を作る）
    // 2. v1 API で close → 202 Accepted、ランタイムにフェンス（新規書き込み遮断）が届き状態は CLOSING
    // 3. CLOSING 中は新しい書き込み元の取得が workspace_lifecycle_claim_fenced で拒否される
    // 4. Web Shell API で同じキーの close → 同じ operationId が replayed=true で返る（二重実行しない）
    // 5. アクセス権を削除してから Future を完了 → それでも CLOSED / COMPLETED まで進む
    // 6. 権限を戻して再度 close すると同じオペレーションが返り、イベント取得やワークスペース状態も正常
    @Test
    void bothSurfacesReplayOneCloseAndWaitForDurableCleanupAfterRevocation() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = create(tenant);
        var close = runtime.results.computeIfAbsent(session, ignored -> new CompletableFuture<>());
        mvc.perform(get("/v1/agents/sessions/" + session).header(TenantContextFilter.HEADER, tenant)
                .principal(actor(tenant, "owner"))).andExpect(jsonPath("$.capabilities.session_close").value(true))
                .andExpect(jsonPath("$.capabilities.session_lifecycle").value(false));
        var admitted = mvc.perform(post("/v1/agents/sessions/" + session + "/close")
                .header(TenantContextFilter.HEADER, tenant).header("Idempotency-Key", "close")
                .principal(actor(tenant, "owner"))).andExpect(status().isAccepted()).andReturn();
        String operation = mapper.readTree(admitted.getResponse().getContentAsString()).path("id").asText();
        await().untilAsserted(() -> assertThat(runtime.fenced).containsKey(session));
        assertThat(store.requireSession(tenant, session).status()).isEqualTo("CLOSING");
        // D3: files closes on v2, so the claim gate names the fence
        // (workspace_lifecycle_claim_fenced) ahead of the v1 admission-closed code.
        // D3。files は v2 でクローズするため、処理権のガードは v1 の受付終了コードより先にフェンスの
        // workspace_lifecycle_claim_fenced を返す。
        assertThatThrownBy(() -> journal.acquireWriter(tenant, session, "a".repeat(43),
                new AcquireWriterRequest("ws", "writer", 10_000L))).isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_lifecycle_claim_fenced"));
        mvc.perform(post("/api/agent/web-shell/v1/sessions/close").header(TenantContextFilter.HEADER, tenant)
                .principal(actor(tenant, "owner")).contentType(MediaType.APPLICATION_JSON)
                .content("{\"sessionId\":\"" + session + "\",\"idempotencyKey\":\"close\"}"))
                .andExpect(status().isAccepted()).andExpect(jsonPath("$.operationId").value(operation))
                .andExpect(jsonPath("$.replayed").value(true));
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", tenant);
        close.complete(null);
        await().untilAsserted(() -> assertThat(store.requireSession(tenant, session).status()).isEqualTo("CLOSED"));
        assertThat(store.findOperation(tenant, session, operation).orElseThrow().state()).isEqualTo("COMPLETED");
        grant(tenant, "owner");
        mvc.perform(post("/v1/agents/sessions/" + session + "/close").header(TenantContextFilter.HEADER, tenant)
                .header("Idempotency-Key", "close").principal(actor(tenant, "owner")))
                .andExpect(status().isAccepted()).andExpect(jsonPath("$.id").value(operation));
        mvc.perform(get("/v1/agents/sessions/" + session + "/events").header(TenantContextFilter.HEADER, tenant)
                .principal(actor(tenant, "owner"))).andExpect(status().isOk());
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace WHERE tenant_id = ?",
                String.class, tenant)).isEqualTo("ACTIVE");
    }

    // 【補足】close の拒否条件を検証する。
    // - 閲覧者（reader）は 403、アクセス権のない者は 404（存在自体を隠す）
    // - 有効期限内のツール承認待ち（ACTION レコード）がある、または実行中（ここでは CANCELLING）の
    //   ターンがあると 409 turn_active で拒否される
    // 拒否された場合はセッションは ACTIVE のままで、ランタイムにフェンスも送られないことを確認する。
    @Test
    void readerCannotCloseAndActiveOrPendingApprovalTurnsRemainGated() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = create(tenant);
        grant(tenant, "reader");
        mvc.perform(post("/v1/agents/sessions/" + session + "/close").header(TenantContextFilter.HEADER, tenant)
                .header("Idempotency-Key", "reader").principal(actor(tenant, "reader")))
                .andExpect(status().isForbidden());
        mvc.perform(post("/v1/agents/sessions/" + session + "/close").header(TenantContextFilter.HEADER, tenant)
                .header("Idempotency-Key", "other").principal(actor(tenant, "other")))
                .andExpect(status().isNotFound());
        seedAction(tenant, session, mapper.writeValueAsString(java.util.Map.of(
                "expiresAt", System.currentTimeMillis() + 86_400_000L,
                "inputRevision", 1, "policyRevision", "policy")));
        mvc.perform(post("/v1/agents/sessions/" + session + "/close").header(TenantContextFilter.HEADER, tenant)
                .header("Idempotency-Key", "approval").principal(actor(tenant, "owner")))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.error.code").value("turn_active"));
        jdbc.update("DELETE FROM ma_session_record WHERE record_kind = 'ACTION' AND tenant_id = ?", tenant);
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                + " payload_digest, status, gmt_create, gmt_modified) VALUES (?, ?, 'turn', ?, '[]', 'digest', 'CANCELLING', 0, 0)",
                tenant, session, UUID.randomUUID().toString());
        mvc.perform(post("/v1/agents/sessions/" + session + "/close").header(TenantContextFilter.HEADER, tenant)
                .header("Idempotency-Key", "active").principal(actor(tenant, "owner")))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.error.code").value("turn_active"));
        assertThat(store.requireSession(tenant, session).status()).isEqualTo("ACTIVE");
        assertThat(runtime.fenced).doesNotContainKey(session);
    }

    // 【補足】期限切れ（expiresAt=1）や期限情報なし（{}）で判断できない承認待ちは close を妨げない
    // ことを検証する。古い承認待ちが残っているだけでセッションを永久に閉じられなくなるのを防ぐため。
    // ACTION レコード自体は削除されず 1 件残る（履歴として保持される）ことも確認する。
    @Test
    void expiredOrUndecidableApprovalDoesNotPreventClose() throws Exception {
        for (String options : java.util.List.of("{\"expiresAt\":1}", "{}")) {
            String tenant = UUID.randomUUID().toString();
            String session = create(tenant);
            seedAction(tenant, session, options);
            mvc.perform(post("/v1/agents/sessions/" + session + "/close").header(TenantContextFilter.HEADER, tenant)
                    .header("Idempotency-Key", "expired").principal(actor(tenant, "owner")))
                    .andExpect(status().isAccepted());
            await().untilAsserted(() -> assertThat(store.requireSession(tenant, session).status()).isEqualTo("CLOSED"));
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE record_kind = 'ACTION' AND tenant_id = ?",
                    Integer.class, tenant)).isEqualTo(1);
        }
    }

    // 【補足】生きている元の書き込み元（writer リースを保持中）がいる間は close が完了せず
    // CLOSING に留まり（再試行回数 attempt_count だけ増える）、書き込み元が自ら封印（seal）した後に
    // CLOSED になることを検証する。書き込み途中のジャーナルを残したまま閉じないための安全策。
    @Test
    void liveOriginalWriterPreventsCompletionUntilItSeals() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = create(tenant);
        // D3: the original writer seals itself without lifecycle authority,
        // which is v1 single-phase behavior; external-files keeps protocol 1
        // (ordinary files is v2 now, where a seal must carry the claim).
        // D3。元の書き込み元がライフサイクル権限なしで自身を封印するのは v1 の単一フェーズの動作である。
        // external-files はプロトコル 1 を維持する。通常の files はすでに v2 で、封印には処理権が必要で
        // ある。
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?",
                com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles.EXTERNAL_FILES, tenant, session);
        String token = "a".repeat(43);
        var grant = journal.acquireWriter(tenant, session, token, new AcquireWriterRequest("ws", "original", 60_000L));
        var admitted = mvc.perform(post("/v1/agents/sessions/" + session + "/close")
                .header(TenantContextFilter.HEADER, tenant).header("Idempotency-Key", "close")
                .principal(actor(tenant, "owner"))).andExpect(status().isAccepted()).andReturn();
        String operation = mapper.readTree(admitted.getResponse().getContentAsString()).path("id").asText();
        await().untilAsserted(() -> assertThat(jdbc.queryForObject("SELECT attempt_count FROM ma_operation"
                + " WHERE operation_kind = 'CLOSE' AND tenant_id = ? AND session_id = ? AND operation_id = ?", Integer.class, tenant, session, operation)).isGreaterThan(0));
        assertThat(store.requireSession(tenant, session).status()).isEqualTo("CLOSING");
        assertThat(journal.hasLiveWriter(tenant, session)).isTrue();
        journal.sealWriter(tenant, session, token, new SealWriterRequest("ws", "original", grant.writerGeneration()));
        await().untilAsserted(() -> assertThat(store.requireSession(tenant, session).status()).isEqualTo("CLOSED"));
    }

    // 【補足】ランタイム停止の成否が確認できない（409 workspace_close_identity_unverified）場合、
    // オペレーションは RECOVERY_BLOCKED になり失敗コードが API から観測でき、セッションは CLOSING の
    // まま完了扱いにしないことを検証する。その後停止成功の証拠（完了した Future）が得られれば
    // 自動再試行で CLOSED になり、失敗コードもクリアされる。
    @Test
    void uncertainStopIsObservableAndNeverCompletesUntilEvidenceArrives() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = create(tenant);
        runtime.results.put(session, CompletableFuture.failedFuture(new RuntimeBrokerException(409,
                "workspace_close_identity_unverified", "Original identity unavailable", false)));
        var result = mvc.perform(post("/v1/agents/sessions/" + session + "/close")
                .header(TenantContextFilter.HEADER, tenant).header("Idempotency-Key", "close")
                .principal(actor(tenant, "owner"))).andExpect(status().isAccepted()).andReturn();
        String operation = mapper.readTree(result.getResponse().getContentAsString()).path("id").asText();
        await().untilAsserted(() -> assertThat(store.findOperation(tenant, session, operation).orElseThrow().state())
                .isEqualTo("RECOVERY_BLOCKED"));
        mvc.perform(get("/v1/agents/sessions/" + session + "/operations/" + operation)
                .header(TenantContextFilter.HEADER, tenant).principal(actor(tenant, "owner")))
                .andExpect(status().isOk()).andExpect(jsonPath("$.failure_code").value("workspace_close_identity_unverified"));
        assertThat(store.requireSession(tenant, session).status()).isEqualTo("CLOSING");
        runtime.results.put(session, CompletableFuture.completedFuture(null));
        await().untilAsserted(() -> assertThat(store.requireSession(tenant, session).status()).isEqualTo("CLOSED"));
        assertThat(store.findOperation(tenant, session, operation).orElseThrow().failureCode()).isNull();
    }

    // 【補足】テスト用ヘルパー群:
    // - seedAction: ツール承認待ち（state=requested）の ACTION レコードを直接 DB に挿入する
    // - create: ワークスペースを登録し owner に権限を与え、API でセッションを作成して ID を返す
    // - grant: ワークスペースへのアクセス権（OPERATOR）を付与する
    // - actor: 認証済みのテナント利用者を表す Principal を作る（MockMvc の principal に渡す）
    private void seedAction(String tenant, String session, String options) {
        String action = "tool_approval_" + UUID.randomUUID().toString().replace("-", "");
        jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,record_kind,"
                        + "domain,record_id,action_id,revision,action_version,state,options_json,gmt_create,first_sequence)"
                        + " VALUES (?,?,'ACTION','action',?,?,1,1,'requested',?,0,1)",
                tenant, session, action, action, options);
    }

    private String create(String tenant) throws Exception {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES (?, 'ws', 1, 'storage', 'Workspace', ?, ?, 'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "owner");
        var result = mvc.perform(post("/v1/agents/sessions").header(TenantContextFilter.HEADER, tenant)
                .header("Idempotency-Key", "create").principal(actor(tenant, "owner"))
                .contentType(MediaType.APPLICATION_JSON).content("{\"agent_id\":\"qwen-code\",\"input\":[],"
                        + "\"workspace\":{\"workspace_id\":\"ws\"}}"))
                .andExpect(status().isAccepted()).andReturn();
        return mapper.readTree(result.getResponse().getContentAsString()).path("id").asText();
    }

    private void grant(String tenant, String actor) {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'ws', ?, 'OPERATOR')", tenant, actor.getBytes(StandardCharsets.UTF_8));
    }

    private AuthenticatedTenantActor actor(String tenant, String id) {
        return new AuthenticatedTenantActor() {
            public String getName() { return id; }
            public String tenantId() { return tenant; }
            public String actorId() { return id; }
        };
    }

    // 【補足】テスト専用の Bean 定義。@Primary で本番の Bean を上書きする。
    // - HarnessConnector: 実際のエージェント実行基盤（harness）は使わず、ライフサイクル対応だけを
    //   宣言する無効なコネクター
    // - CloseRuntime: ランタイム停止をテストから制御できる偽物
    // - ManagedAgentStore: ワークスペースのファイル機能を有効にした設定で組み立て直す
    @TestConfiguration
    static class Configuration {
        @Bean RuntimeBindingRepository lifecycleBindings(javax.sql.DataSource source) {
            return new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        }
        @Bean @Primary HarnessConnector uninitializedHarness() {
            return new UnavailableHarnessConnector() {
                public boolean supportsLifecycle() { return true; }
                // D3: the live-writer witness rides external-files (v1), whose
                // saved lifecycle the default connector does not advertise.
                // D3。生きている書き込み元の検査には external-files（v1）を使う。このプロファイルの永続化
                // ライフサイクルは既定のコネクターが対応機能として通知していない。
                public boolean supportsSavedLifecycle(String profile) {
                    return com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles.EXTERNAL_FILES.equals(profile)
                            || super.supportsSavedLifecycle(profile);
                }
                public void detachLifecycle(com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord operation) {}
            };
        }
        @Bean @Primary CloseRuntime closeRuntime() { return new CloseRuntime(); }
        @Bean @Primary ManagedAgentStore closeStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
                ObjectMapper mapper,
                JdbcManagedWorkspaceRegistry registry,
                WorktreeFiles worktreeFiles, JdbcManagedSessionSkills skills, ExtensionPackages extensions,
                @Nullable JdbcWorkspaceLifecycleStore lifecycle, @Nullable JdbcManagedAgentDefinitionStore definitions,
                @Nullable JdbcSessionWorktreeStore worktrees,
                @Lazy @Nullable JdbcManagedExtensionRecordStore records) {
            var properties = new com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties();
            properties.getHarness().setWorkspaceFilesEnabled(true);
            return new ManagedAgentStore(jdbc, mapper, java.time.Clock.systemUTC(), ignored -> {}, registry,
                    properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), worktreeFiles,
                    skills, extensions, lifecycle, definitions, worktrees, records);
        }
    }

    // 【補足】ランタイム（エージェント実行環境）のテスト用偽物。
    // - results: セッション ID ごとの close 結果。テストが未完了/失敗の Future を入れておけば、
    //   停止処理を「待ち」や「失敗」にできる。未登録なら即完了。
    // - fenced: closeWorkspace が呼ばれた（＝フェンスが届いた）セッションを記録する。
    // 旧方式の requestWorkspaceClose が呼ばれたら AssertionError にして、新方式だけが使われることを保証する。
    static class CloseRuntime implements RuntimeWarmer {
        final ConcurrentHashMap<String, CompletableFuture<Void>> results = new ConcurrentHashMap<>();
        final ConcurrentHashMap<String, String> fenced = new ConcurrentHashMap<>();
        public boolean isEnabled() { return false; }
        public boolean supportsWorkspaceClose() { return true; }
        public CompletionStage<Void> warm(String id) { return CompletableFuture.completedFuture(null); }
        public CompletionStage<Void> drain(String id) { return CompletableFuture.completedFuture(null); }
        public void requestWorkspaceClose(String tenant, String id) { throw new AssertionError("Unexpected legacy close"); }
        public CompletionStage<Void> closeWorkspace(String tenant, String id) {
            fenced.put(id, tenant);
            return results.computeIfAbsent(id, ignored -> CompletableFuture.completedFuture(null));
        }
    }
}
