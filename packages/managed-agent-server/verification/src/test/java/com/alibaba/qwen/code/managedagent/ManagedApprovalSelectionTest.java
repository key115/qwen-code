package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.mock;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

// 【補足】このファイルの役割: 「セッション作成時」に承認モード（approval mode）を選ぶ機能の検証。
// （作成後の変更は ManagedApprovalChangeTest が担当）
// 承認モード: default=ツール使用のたびに確認 / auto-edit=ファイル編集は自動承認 / yolo=すべて自動承認。
// 主な観点:
// - デプロイ設定（シェル実行を許可するか）によって選べるモードが変わる。シェル有効時は yolo を出さない
//   （任意コマンドを無確認で実行させないため）。
// - 不正なモードではセッションを一切作らない（DB に行を残さない）。
// - 冪等キーによる再送は、設定が変わった後でも最初に受け付けた内容（モード・ダイジェスト）で応答する。
// - エージェント定義（独自エージェント）のモードは固定で、作成時に上書きできない。
// - HTTP API（MockMvc で実サーバーなしに Spring MVC を呼ぶ）での認証・テナント境界のチェック。
// ストアは各テストが store() で個別に組み立て、設定を変えた「別デプロイ」を模擬している。
@SpringBootTest(
        properties = {
            "spring.datasource.url=jdbc:h2:mem:approval-selection;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "qwen.managed-agent.harness.enabled=false"
        })
@AutoConfigureMockMvc
class ManagedApprovalSelectionTest {
    // 【補足】Web Shell 向け REST API のベースパス。各エンドポイントは POST + JSON ボディで呼ぶ形式。
    private static final String BASE = "/api/agent/web-shell/v1";
    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Autowired private MockMvc mvc;
    @Autowired private JdbcManagedWorkspaceRegistry registry;
    @Autowired private JdbcManagedAgentDefinitionStore definitions;
    @Qualifier("managedAgentTransactionManager")
    @Autowired private PlatformTransactionManager manager;

    // 【補足】ファイル操作のみ（シェル無効）の構成では 3 つのモードすべてが選べ、選んだモードがセッションに保存されることを確認する。
    @ParameterizedTest
    @ValueSource(strings = {"default", "auto-edit", "yolo"})
    void filesPersistTheSelectedMode(String mode) {
        String tenant = workspace();
        var store = store(false, "yolo");
        assertThat(store.workspaceSessionOptions(tenant, "qwen-code").availableApprovalModes())
                .containsExactly("default", "auto-edit", "yolo");
        var admitted = create(store, tenant, "key", "qwen-code", mode);
        assertThat(store.requireSession(tenant, admitted.sessionId()).approvalMode())
                .isEqualTo(mode);
    }

    // 【補足】シェル有効の構成では「コマンド実行の承認」を残すモード（default, auto-edit）だけを提示し、
    // yolo を指定した作成は unsupported_approval_mode で拒否されることを確認する。
    // シェルは任意コマンドを実行できるため、無確認（yolo）にするとホストを壊されるリスクがある。
    // ツールプロファイルが hosted-workspace-shell/1 になることも確認している。
    @ParameterizedTest
    @ValueSource(strings = {"default", "auto-edit"})
    void shellOffersOnlyModesThatKeepCommandApproval(String mode) {
        String tenant = workspace();
        var store = store(true, "default");
        var options = store.workspaceSessionOptions(tenant, "qwen-code");
        assertThat(options.approvalMode()).isEqualTo("default");
        assertThat(options.availableApprovalModes()).containsExactly("default", "auto-edit");
        var admitted = create(store, tenant, "key", "qwen-code", mode);
        var session = store.requireSession(tenant, admitted.sessionId());
        assertThat(session.approvalMode()).isEqualTo(mode);
        assertThat(session.toolProfile()).isEqualTo("hosted-workspace-shell/1");
        assertThatThrownBy(() -> create(store, tenant, "yolo", "qwen-code", "yolo"))
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error ->
                                assertThat(error.getCode()).isEqualTo("unsupported_approval_mode"));
    }

    // 【補足】未対応・不正なモード（auto, plan, 空文字, 大文字の DEFAULT, 未知の値）は拒否され、
    // ma_session に 1 行も作られないことを確認する（中途半端なセッションが残らない＝fail closed）。
    // 大文字 "DEFAULT" を拒否するのは、大小文字を区別した厳密な一致で判定していることの確認。
    @ParameterizedTest
    @ValueSource(strings = {"auto", "plan", "", "DEFAULT", "unknown"})
    void unsupportedModesNeverCreateARegistrySession(String mode) {
        String tenant = workspace();
        assertThatThrownBy(() -> create(store(false, "yolo"), tenant, "key", "qwen-code", mode))
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error ->
                                assertThat(error.getCode()).isEqualTo("unsupported_approval_mode"));
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?",
                                Integer.class,
                                tenant))
                .isZero();
    }

    // 【補足】冪等な再送の検証。files 構成で作ったセッションを、シェル構成（yolo 不可）に変わった後に同じキーで再送しても、
    // 1. 同じセッション ID が返り、保存済みのモード yolo はそのまま（再送は新しい設定で再検証しない）。
    // 2. モード省略で作ったもの（omitted）も、省略のまま再送すれば同じ ID が返る。
    // 3. 同じキーで別のモードを送ると、リクエストダイジェスト（内容のハッシュ）が違うので idempotency_conflict。
    @Test
    void replayKeepsModeAndOldDigestAfterDeploymentChanges() {
        String tenant = workspace();
        var files = store(false, "yolo");
        var selected = create(files, tenant, "selected", "qwen-code", "yolo");
        var omitted = create(files, tenant, "omitted", "qwen-code", null);
        var shell = store(true, "default");
        assertThat(create(shell, tenant, "selected", "qwen-code", "yolo").sessionId())
                .isEqualTo(selected.sessionId());
        assertThat(create(shell, tenant, "omitted", "qwen-code", null).sessionId())
                .isEqualTo(omitted.sessionId());
        assertThat(shell.requireSession(tenant, selected.sessionId()).approvalMode())
                .isEqualTo("yolo");
        for (String changed : List.of("default", "auto-edit")) {
            assertThatThrownBy(() -> create(shell, tenant, "selected", "qwen-code", changed))
                    .isInstanceOfSatisfying(
                            ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        }
        assertThatThrownBy(() -> create(shell, tenant, "omitted", "qwen-code", "yolo"))
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
    }

    // 【補足】エージェント定義 "model" のモードは定義側で固定され、選択肢はそのモード 1 つだけ。
    // 1. 定義が default のとき、auto-edit を指定した作成は拒否される。
    // 2. その後、定義を auto-edit に更新（リビジョン 2）しても、最初のキーの再送は当時のセッション（リビジョン 1 に固定＝pin）を返す。
    // 3. 新規作成の選択肢は最新リビジョンの auto-edit だけになる。
    // 4. 他テナントからはこの定義が見えない（agent_not_found）。テナント分離の確認。
    @Test
    void definitionPolicyIsFixedAndReplaysItsOriginalPin() throws Exception {
        String tenant = workspace();
        define(tenant, "default");
        var store = store(false, "yolo");
        var options =
                transaction().execute(status -> store.workspaceSessionOptions(tenant, "model"));
        assertThat(options.approvalMode()).isEqualTo("default");
        assertThat(options.availableApprovalModes()).containsExactly("default");
        var admitted = create(store, tenant, "key", "model", "default");
        assertThatThrownBy(() -> create(store, tenant, "other", "model", "auto-edit"))
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error ->
                                assertThat(error.getCode()).isEqualTo("unsupported_approval_mode"));
        define(tenant, "auto-edit");
        assertThat(create(store, tenant, "key", "model", "default").sessionId())
                .isEqualTo(admitted.sessionId());
        var pinned = store.requireSession(tenant, admitted.sessionId());
        assertThat(pinned.agentRevision()).isEqualTo("1");
        assertThat(pinned.approvalMode()).isEqualTo("default");
        assertThat(
                        transaction()
                                .execute(status -> store.workspaceSessionOptions(tenant, "model"))
                                .availableApprovalModes())
                .containsExactly("auto-edit");
        assertThatThrownBy(
                        () ->
                                transaction()
                                        .execute(
                                                status ->
                                                        store.workspaceSessionOptions(
                                                                "another-tenant", "model")))
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("agent_not_found"));
    }

    // 【補足】HTTP API のチェック:
    // 1. 認証済みアクター（principal）が無いと 401 actor_required。
    // 2. 正しいアクターなら、既定モード yolo と 3 つの選択肢が返る。
    // 3. ヘッダーのテナント ID と、認証されたアクターのテナントが食い違うと 403 actor_scope_mismatch
    //    （ヘッダー偽装で他テナントを操作されるのを防ぐ）。
    // 4. ワークスペース一覧の capabilities に approvalModeSelection=true が載り、クライアントが機能の有無を判断できる。
    @Test
    void optionsRequireActorAndAdvertiseCompatibility() throws Exception {
        String tenant = workspace();
        mvc.perform(
                        post(BASE + "/session-options/query")
                                .header(TenantContextFilter.HEADER, tenant)
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"agentId\":\"qwen-code\"}"))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.error.code").value("actor_required"));
        mvc.perform(
                        post(BASE + "/session-options/query")
                                .header(TenantContextFilter.HEADER, tenant)
                                .principal(actor(tenant))
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"agentId\":\"qwen-code\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.approvalMode").value("yolo"))
                .andExpect(jsonPath("$.availableApprovalModes.length()").value(3));
        mvc.perform(
                        post(BASE + "/session-options/query")
                                .header(TenantContextFilter.HEADER, tenant)
                                .principal(actor("other"))
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"agentId\":\"qwen-code\"}"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("actor_scope_mismatch"));
        mvc.perform(
                        post(BASE + "/workspaces/query")
                                .header(TenantContextFilter.HEADER, tenant)
                                .principal(actor(tenant))
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.capabilities.approvalModeSelection").value(true));
    }

    // 【補足】HTTP API 経由の作成と取得:
    // 1. ワークスペースを指定して auto-edit で作成すると 202 Accepted（非同期受付）、取得すると auto-edit が返る。
    // 2. ワークスペース未指定（unbound）かつアクター無しのセッションではモード選択は不可（400 unsupported_approval_mode）。
    // 3. モードを指定しない旧来形式（legacy）の作成では、取得結果に approvalMode フィールド自体が出ない。
    @Test
    void apiReadsTheSavedModeAndRejectsUnboundSelection() throws Exception {
        String tenant = workspace();
        String body =
                "{\"agentId\":\"qwen-code\",\"idempotencyKey\":\"api\","
                        + "\"approvalMode\":\"auto-edit\",\"workspace\":{\"workspaceId\":\"ws\"}}";
        String response =
                mvc.perform(
                                post(BASE + "/sessions/create")
                                        .header(TenantContextFilter.HEADER, tenant)
                                        .principal(actor(tenant))
                                        .contentType(MediaType.APPLICATION_JSON)
                                        .content(body))
                        .andExpect(status().isAccepted())
                        .andReturn()
                        .getResponse()
                        .getContentAsString();
        String id = json.readTree(response).path("sessionId").asText();
        mvc.perform(
                        post(BASE + "/sessions/get")
                                .header(TenantContextFilter.HEADER, tenant)
                                .principal(actor(tenant))
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"sessionId\":\"" + id + "\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.approvalMode").value("auto-edit"));
        mvc.perform(
                        post(BASE + "/sessions/create")
                                .header(TenantContextFilter.HEADER, tenant)
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(
                                        "{\"agentId\":\"qwen-code\",\"idempotencyKey\":\"unbound\",\"approvalMode\":\"default\"}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("unsupported_approval_mode"));
        String legacy =
                mvc.perform(
                                post(BASE + "/sessions/create")
                                        .header(TenantContextFilter.HEADER, tenant)
                                        .principal(actor(tenant))
                                        .contentType(MediaType.APPLICATION_JSON)
                                        .content(
                                                "{\"agentId\":\"qwen-code\",\"idempotencyKey\":\"legacy\"}"))
                        .andExpect(status().isAccepted())
                        .andReturn()
                        .getResponse()
                        .getContentAsString();
        String legacyId = json.readTree(legacy).path("sessionId").asText();
        mvc.perform(
                        post(BASE + "/sessions/get")
                                .header(TenantContextFilter.HEADER, tenant)
                                .principal(actor(tenant))
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"sessionId\":\"" + legacyId + "\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.approvalMode").doesNotExist());
    }

    // 【補足】AgentStateStore インターフェースの default メソッドが、承認モード指定付きの作成要求に対して
    // UnsupportedOperationException を投げることを確認する（CALLS_REAL_METHODS で default 実装を実際に呼ぶ）。
    // 選択機能を実装していない古いストアが、指定モードを黙って無視してセッションを作る事故を防ぐ（fail closed）。
    @Test
    void storeImplementationsWithoutSelectionFailClosed() {
        AgentStateStore legacy = mock(AgentStateStore.class, CALLS_REAL_METHODS);
        assertThatThrownBy(
                        () ->
                                legacy.insertWorkspaceSessionCommand(
                                        SessionCreationCommand.builder()
                                                .tenantId("tenant")
                                                .actorId("actor")
                                                .idempotencyKey("key")
                                                .requestDigest("digest")
                                                .agentId("qwen-code")
                                                .selection(new WorkspaceSelection("ws", "."))
                                                .requestedApprovalMode("default")
                                                .build()))
                .isInstanceOf(UnsupportedOperationException.class);
    }

    // 【補足】テスト用ヘルパー: ランダムなテナント ID でワークスペース "ws" を作り、"actor" を OWNER にして、そのテナント ID を返す。
    private String workspace() {
        String tenant = UUID.randomUUID().toString();
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                    + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, 'ws',"
                    + " 1, 'storage', 'Workspace', 'config', 'policy', 'ACTIVE')",
                tenant);
        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES"
                    + " (?, 'ws', ?, 'OWNER')",
                tenant,
                "actor".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        return tenant;
    }

    // 【補足】テスト用ヘルパー: シェル有効/無効と既定の承認モードを指定してストアを組み立てる（＝デプロイ設定の違いを模擬）。
    private ManagedAgentStore store(boolean shell, String mode) {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(shell);
        properties.getHarness().setApprovalMode(mode);
        var result =
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                        jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), definitions, null);
        return result;
    }

    // 【補足】テスト用ヘルパー: 指定ストア上のサービスでワークスペースセッションを作成する。mode が null なら「モード未指定」。
    private CommandAdmission create(
            ManagedAgentStore store, String tenant, String key, String agent, String mode) {
        var service =
                new ManagedAgentService(
                        store,
                        new RequestDigests(),
                        mock(HarnessCoordinator.class),
                        mock(HarnessConnector.class),
                        registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        return transaction()
                .execute(
                        status ->
                                service.createWorkspaceSession(
                                        tenant,
                                        "actor",
                                        key,
                                        agent,
                                        null,
                                        null,
                                        null,
                                        List.of(),
                                        new WorkspaceSelection("ws", "."),
                                        mode));
    }

    // 【補足】テスト用ヘルパー: エージェント "model" の定義を作成（初回）または更新（2 回目以降、リビジョン 2）する。
    private void define(String tenant, String mode) throws Exception {
        String body =
                "{\"model\":{},\"instructions\":\"\",\"tools\":[{\"type\":\"hosted_profile\",\"profile\":\"hosted-workspace-files/1\"}],"
                    + "\"permission_policy\":{\"approval_mode\":\""
                        + mode
                        + "\"}}";
        String digest = new RequestDigests().digest(json.readTree(body));
        if (definitions.latest(tenant, "model").isEmpty()) {
            definitions.create(
                    tenant, "definition-" + mode, digest, "model", digest.substring(7), body, 1);
        } else {
            definitions.update(
                    tenant, "definition-" + mode, digest, "model", digest.substring(7), body, 2);
        }
    }

    private TransactionTemplate transaction() {
        return new TransactionTemplate(manager);
    }

    // 【補足】テスト用ヘルパー: 認証済みのアクターを表す Principal を作る（MockMvc の .principal() に渡す）。
    // Java の匿名クラスでインターフェースをその場で実装している。
    private static AuthenticatedTenantActor actor(String tenant) {
        return new AuthenticatedTenantActor() {
            public String getName() {
                return "actor";
            }

            public String tenantId() {
                return tenant;
            }

            public String actorId() {
                return "actor";
            }
        };
    }
}
