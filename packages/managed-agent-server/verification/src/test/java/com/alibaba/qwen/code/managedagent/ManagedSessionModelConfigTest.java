package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: Session 作成時に指定できる「Session 専用のモデル接続設定」（SessionModelConfig。
// protocol / model / base_url / api_key / generation_config）の扱いを検証するテスト。
// - 設定は API キーを含む秘密情報なので、ma_session に AES-GCM で暗号化して保存し（ManagedSessionModelConfigs）、
//   正規化した JSON のダイジェスト（sha256:...）で同一性を判定する。作成後は変更不可（immutable）。
// - Hosted Harness は内部 API（/internal/managed-session-store/v1/sessions/{id}/model-config:query）で、
//   Writer の資格情報を示して復号済みの設定を読み出す。その認可順序も確認する。
// - 接続先 base_url は管理者が許可したもの（modelConfigBaseUrls）だけ受け付ける（任意の URL へ API キーを送らせないため）。
// ManagedSessionModelConfigMySqlIT が同じテストを MySQL で実行する。

import com.alibaba.qwen.code.managedagent.api.ManagedSessionStoreController;
import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessBoundary;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSessionModelConfigs;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:session-model-config;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedSessionModelConfigTest {
    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Autowired private JdbcManagedWorkspaceRegistry registry;
    @Autowired private PlatformTransactionManager manager;
    private final String token = "synthetic-writer-token-0123456789012345";
    private String tenant;
    private ManagedAgentProperties properties;
    private ManagedSessionModelConfigs configs;
    private ManagedAgentStore store;
    private ManagedAgentService service;
    private HarnessConnector harness;
    private DefaultListableBeanFactory beans;

    // 【補足】準備: テナントごとにワークスペース ws と actor の OWNER 権限を登録し、設定（許可 base_url・モデルカタログ・
    // ワークスペースのマウント先）を用意する。暗号化鍵（protector）は DefaultListableBeanFactory に登録し、
    // テスト中に削除・差し替えできるようにしている（鍵が無い・鍵が変わった場合の検証用）。
    // HarnessConnector はモックで、モデル設定・モデル選択の両機能に対応している体にする。
    @BeforeEach
    void setup() {
        tenant = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_workspace (tenant_id,workspace_id,workspace_generation,storage_id,"
                + "display_name,config_ref,policy_ref,state) VALUES (?,'ws',1,'storage','Workspace',?,?,'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role) VALUES (?,'ws',?,'OWNER')",
                tenant, "actor".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.setModelConfigBaseUrls(List.of("https://models.example/v1")); // 【補足】許可する接続先 base_url の一覧
        var model = new ManagedAgentProperties.ModelOption();
        model.setModelId("catalog");
        model.setLabel("Catalog model");
        properties.setModelCatalog(List.of(model));
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp/model-config")));
        beans = new DefaultListableBeanFactory();
        beans.registerSingleton("protector", new AesGcmSecretProtector("test-key", new byte[32]));
        configs = repository();
        store = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {},
                registry, properties, new SdkHarnessRules(),
                new com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles(),
                new JdbcManagedSessionSkills(jdbc, json, new RequestDigests(), null),
                null, null, null, null, null, configs);
        harness = mock(HarnessConnector.class);
        when(harness.supportsModelConfiguration()).thenReturn(true);
        when(harness.supportsModelSelection()).thenReturn(true);
        service = new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class), new SdkHarnessBoundary(harness), registry,
                new SdkHarnessRules());
    }

    // 【補足】従来の作成 API（createSession）でも設定が保存・読み出せること。さらに、許可 URL を空にし Harness を非対応にしても、
    // 同じ冪等性キーでの再送は（受付ポリシーより先に）既存の Session をそのまま返すことを確認する。
    @Test
    void legacyCreationPersistsConfigurationAndReplaysBeforeAdmissionPolicy() {
        var config = config("legacy-key");
        String session = new TransactionTemplate(manager).execute(status -> service.createSession(
                tenant, "actor", "legacy", "qwen-code", null, null, null, List.of(), config)).sessionId();
        assertThat(store.requireSession(tenant, session).modelConfigDigest()).isEqualTo(config.digest());
        assertThat(configs.read(tenant, session, config.digest()).wireValue()).isEqualTo(config.wireValue());
        properties.setModelConfigBaseUrls(List.of());
        when(harness.supportsModelConfiguration()).thenReturn(false);
        assertThat(new TransactionTemplate(manager).execute(status -> service.createSession(
                tenant, "actor", "legacy", "qwen-code", null, null, null, List.of(), config)).sessionId()).isEqualTo(session);
    }

    // 【補足】(1) DB の行に API キー・URL・モデル名が平文で現れない（暗号化されている）。新しいリポジトリでも復号できる。
    // (2) ポリシーを厳しくしても同じキーの再送は同じ Session を返す。(3) 同じキーで設定を変えると idempotency_conflict、
    // 新しいキーなら現行ポリシーで unsupported_feature。(4) 設定済み Session のモデル切り替えは model_config_immutable。
    @Test
    void freezesEncryptedConfigurationAndReplaysBeforeMutableAdmissionGates() {
        var config = config("synthetic-key-a");
        String session = create("create", config);
        assertThat(store.requireSession(tenant, session).modelConfigDigest()).isEqualTo(config.digest());
        var row = jdbc.queryForMap("SELECT model_config_digest, model_config_key_id, model_config_ciphertext"
                + " FROM ma_session WHERE tenant_id=? AND session_id=?", tenant, session);
        assertThat(row.toString()).doesNotContain("synthetic-key-a", "models.example", "session-model");
        assertThat(repository().read(tenant, session, config.digest()).wireValue()).isEqualTo(config.wireValue());
        when(harness.supportsModelConfiguration()).thenReturn(false);
        properties.setModelConfigBaseUrls(List.of());
        assertThat(create("create", config)).isEqualTo(session);
        assertCode(() -> create("create", config("different-key")), "idempotency_conflict");
        assertCode(() -> create("new", config), "unsupported_feature");
        assertCode(() -> new TransactionTemplate(manager).execute(status ->
                store.changeSessionModel(tenant, "actor", session, "switch", "digest", "catalog", 0, true)),
                "model_config_immutable");
    }

    // 【補足】設定の正規化 JSON（ワイヤー形式）とダイジェストが過去の値とバイト単位で一致することを固定する。
    // ダイジェストが変わると既存 Session の設定と照合できなくなるため、シリアライズ方法の変更を検出する目的。
    @Test
    void preservesHistoricalWireJsonAndDigest() throws Exception {
        var config = config("synthetic-key-a");
        assertThat(json.writeValueAsString(config.wireValue())).isEqualTo(
                "{\"protocol\":\"openai\",\"model\":\"session-model\","
                        + "\"base_url\":\"https://models.example/v1\",\"api_key\":\"synthetic-key-a\"," // 【補足】キー順も固定
                        + "\"generation_config\":{\"temperature\":0.4}}");
        assertThat(config.digest()).isEqualTo(
                "sha256:3d201abd9923bc43dea7629963073a1c64ff4f4bf60460da13de82cc93df6023");
    }

    // 【補足】generation_config が「無い」場合と「空オブジェクト」の場合を区別して保持し（ダイジェストが変わるため）、
    // 返す Map は変更不可であること。generation_config 自体や中の値が null の場合は invalid_model_config で拒否する。
    @Test
    void preservesAbsentAndEmptyGenerationAndRejectsNulls() {
        assertThat(SessionModelConfig.parse(null)).isNull();
        ObjectNode value = (ObjectNode) json.valueToTree(config("key").wireValue());
        value.remove("generation_config");
        SessionModelConfig absent = SessionModelConfig.parse(value);
        assertThat(absent.wireValue()).doesNotContainKey("generation_config");
        assertThatThrownBy(() -> absent.wireValue().put("model", "changed"))
                .isInstanceOf(UnsupportedOperationException.class);

        value.set("generation_config", json.createObjectNode());
        SessionModelConfig empty = SessionModelConfig.parse(value);
        assertThat(empty.wireValue()).containsEntry("generation_config", Map.of());
        @SuppressWarnings("unchecked")
        Map<String, Object> generation = (Map<String, Object>) empty.wireValue()
                .get("generation_config");
        assertThatThrownBy(() -> generation.put("temperature", 1))
                .isInstanceOf(UnsupportedOperationException.class);

        value.putNull("generation_config");
        assertCode(() -> SessionModelConfig.parse(value), "invalid_model_config");
        value.set("generation_config", json.createObjectNode().putNull("temperature"));
        assertCode(() -> SessionModelConfig.parse(value), "invalid_model_config");
    }

    // 【補足】数値の型を正規化してからダイジェストを取ることを確認する。1e0 や 1.0 のような表記でも top_k / max_tokens / seed は
    // 整数（Integer）1 に、temperature は小数（Double）1.0 になる。正規化後に再パースしても同じダイジェストになる。
    @Test
    void normalizesSamplingNumberTypesBeforeDigesting() throws Exception {
        SessionModelConfig config = SessionModelConfig.parse(json.readTree(
                "{\"protocol\":\"openai\",\"model\":\"session-model\","
                        + "\"base_url\":\"https://models.example/v1\",\"api_key\":\"key\"," // 【補足】下の行で数値表記を揺らす
                        + "\"generation_config\":{\"top_k\":1e0,\"max_tokens\":1.0,"
                        + "\"seed\":1,\"temperature\":1}}"));
        @SuppressWarnings("unchecked")
        Map<String, Object> generation = (Map<String, Object>) config.wireValue()
                .get("generation_config");
        for (String field : List.of("top_k", "max_tokens", "seed")) {
            assertThat(generation.get(field)).isInstanceOf(Integer.class).isEqualTo(1);
        }
        assertThat(generation.get("temperature")).isInstanceOf(Double.class).isEqualTo(1.0);
        assertThat(config.digest()).isEqualTo(SessionModelConfig.parse(
                json.valueToTree(config.wireValue())).digest());
    }

    // 【補足】許可 URL が空なら model_endpoint_not_allowed、暗号化鍵が無ければ model_config_unavailable で拒否され、
    // どちらの場合も Session 行が 1 件も残らない（途中まで作られた Session を残さない）。
    @Test
    void requiresAdmissionPolicyAndDoesNotLeavePartialSessions() {
        properties.setModelConfigBaseUrls(List.of());
        assertCode(() -> create("denied", config("key")), "model_endpoint_not_allowed");
        properties.setModelConfigBaseUrls(List.of("https://models.example/v1")); // 【補足】URL は再び許可し、次は鍵だけを消す
        beans.destroySingleton("protector");
        assertCode(() -> create("missing-key", config("key")), "model_config_unavailable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=?", Integer.class, tenant)).isZero();
    }

    // 【補足】アクセス権の無い利用者（stranger）には、接続先ポリシー違反より先に workspace_not_found を返す
    // （権限の無い人にポリシー情報を見せない＝認可を先に判定する）。
    @Test
    void checksWorkspaceAccessBeforeEndpointPolicy() {
        properties.setModelConfigBaseUrls(List.of());
        assertCode(() -> new TransactionTemplate(manager).execute(status -> service.createWorkspaceSession(
                tenant, "stranger", "unauthorized", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, null, null, null, config("key"))),
                "workspace_not_found");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=?", Integer.class, tenant)).isZero();
    }

    // 【補足】Session 専用設定を持つ Session ではモデル切り替え機能を公開しない（modelChange=false・モデル一覧 unsupported）。
    // 設定の無い通常 Session では切り替え可能。
    @Test
    void configuredSessionsDoNotAdvertiseCatalogSwitching() {
        String configured = create("configured", config("key"));
        assertThat(service.getWebShellSession(tenant, "actor", configured).capabilities().modelChange()).isFalse();
        assertThat(service.queryWebShellSessionModels(tenant, "actor", configured).supported()).isFalse();
        String ordinary = create("ordinary", null);
        assertThat(service.getWebShellSession(tenant, "actor", ordinary).capabilities().modelChange()).isTrue();
        assertThat(service.queryWebShellSessionModels(tenant, "actor", ordinary).supported()).isTrue();
    }

    // 【補足】カタログのモデル ID 指定と完全なモデル設定を同時に指定すると、サービス層・ストア層のどちらでも
    // invalid_model_config で拒否される（どちらのモデルを使うか曖昧になるため）。設定だけなら作成できる。
    @Test
    void refusesCatalogSelectionTogetherWithACompleteConfigurationAtBothAdmissionLayers() {
        var config = config("key");
        assertCode(() -> new TransactionTemplate(manager).execute(status -> service.createWorkspaceSession(
                tenant, "actor", "service-pair", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, "catalog", null, null, config)),
                "invalid_model_config");
        var command = SessionCreationCommand.builder().tenantId(tenant).actorId("actor")
                .idempotencyKey("store-pair").requestDigest("pair-digest").agentId("qwen-code")
                .selection(new WorkspaceSelection("ws", ".")).modelId("catalog").modelConfig(config).build();
        assertCode(() -> new TransactionTemplate(manager).execute(status -> store.insertWorkspaceSessionCommand(command)),
                "invalid_model_config");
        assertThat(store.requireSession(tenant, create("config-only", config)).modelConfigDigest()).isEqualTo(config.digest());
    }

    // 【補足】子 Session（ワークフロー等）は親の設定を引き継ぐが、暗号文は子の ID 用に暗号化し直す（親と異なる暗号文）。
    // 親の暗号文を子の行へコピーしても復号できない（model_config_unavailable）。暗号文が Session ID に
    // 結び付いている（AES-GCM の付加データ等【推測】）ので、別 Session の秘密を流用できない。
    @Test
    void reencryptsInheritedConfigurationForTheChildIdentity() {
        var config = config("parent-key");
        String parent = create("parent", config);
        var input = List.<Map<String, Object>>of(Map.of("type", "workflow_launch"));
        String child = new TransactionTemplate(manager).execute(status -> store.insertChildSessionCommand(
                tenant, parent, "child", "child-digest", "Child", input,
                com.alibaba.qwen.code.daemon.SubmitHarnessTurn.computePayloadDigest(input),
                new SessionLineage(parent, parent, "workflow-run", 1))).sessionId();
        assertThat(configs.read(tenant, child, config.digest()).wireValue()).isEqualTo(config.wireValue());
        String parentCiphertext = jdbc.queryForObject("SELECT model_config_ciphertext FROM ma_session WHERE tenant_id=? AND session_id=?",
                String.class, tenant, parent);
        assertThat(jdbc.queryForObject("SELECT model_config_ciphertext FROM ma_session WHERE tenant_id=? AND session_id=?",
                String.class, tenant, child)).isNotEqualTo(parentCiphertext);
        jdbc.update("UPDATE ma_session SET model_config_ciphertext=? WHERE tenant_id=? AND session_id=?", parentCiphertext, tenant, child);
        assertCode(() -> configs.read(tenant, child, config.digest()), "model_config_unavailable");
    }

    // 【補足】暗号化鍵が別のものに差し替わった（鍵ローテーション後など）場合、復号失敗は内部エラーではなく
    // model_config_unavailable（設定が使えない）として扱う。
    @Test
    void missingEncryptionKeyIsAConfigurationRefusal() {
        var config = config("key");
        String session = create("key-rotation", config);
        beans.destroySingleton("protector");
        beans.registerSingleton("protector", new AesGcmSecretProtector("replacement-key", new byte[32]));
        assertCode(() -> configs.read(tenant, session, config.digest()), "model_config_unavailable");
    }

    // 【補足】内部 API の HTTP 層: writerId が無いリクエストは 400 で、その時点ではストアも設定リポジトリも一切呼ばれない
    // （入力検証 → 認可 → 読み出しの順）。writerId を付ければ 200。ストアと設定はモック。
    @Test
    void privateReadValidatesWriterBeforeAuthorization() throws Exception {
        var authority = mock(JdbcManagedSessionStore.class);
        var modelConfigs = mock(ManagedSessionModelConfigs.class);
        var config = config("key");
        when(modelConfigs.read(tenant, "session", config.digest())).thenReturn(config);
        var controller = new ManagedSessionStoreController(authority, null, null, null);
        ReflectionTestUtils.setField(controller, "modelConfigs", modelConfigs);
        var mvc = MockMvcBuilders.standaloneSetup(controller)
                .setCustomArgumentResolvers(new TenantContextArgumentResolver()).build();
        var body = json.createObjectNode().put("workspaceId", "ws").put("writerGeneration", 1)
                .put("expectedDigest", config.digest());
        mvc.perform(post("/internal/managed-session-store/v1/sessions/session/model-config:query")
                .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(tenant, null))
                .header(com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WRITER_TOKEN_HEADER, token)
                .contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(body)))
                .andExpect(status().isBadRequest());
        verifyNoInteractions(authority, modelConfigs);
        body.put("writerId", "writer");
        mvc.perform(post("/internal/managed-session-store/v1/sessions/session/model-config:query")
                .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(tenant, null))
                .header(com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WRITER_TOKEN_HEADER, token)
                .contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(body)))
                .andExpect(status().isOk());
    }

    // 【補足】実ストアで Writer を取得した上で、正しい問い合わせなら設定が返り Cache-Control: no-store が付く。
    // ワークスペース・Writer ID・Writer 世代・ライフサイクル指定・期待ダイジェスト・テナント・トークンのどれか 1 つでも
    // 違えば ManagedAgentException で拒否されることを確認する。
    @Test
    void privateReadRequiresCurrentTenantWorkspaceWriterGenerationAndDigest() {
        var config = config("private-key");
        String session = create("private", config);
        var sessionStore = VerificationFixtures.managedSessionStore(jdbc);
        new TransactionTemplate(manager).execute(status -> sessionStore.acquireWriter(tenant, session, token,
                new AcquireWriterRequest("ws", "writer", 60_000L)));
        var controller = new ManagedSessionStoreController(sessionStore, null, null, null);
        ReflectionTestUtils.setField(controller, "modelConfigs", configs);
        var request = new ManagedSessionStoreController.ModelConfigQuery("ws", "writer", 1, config.digest(), null);
        var result = new TransactionTemplate(manager).execute(status -> controller.modelConfig(new TenantContext(tenant, null), session,
                token, request, new HttpHeaders()));
        assertThat(result.getHeaders().getCacheControl()).isEqualTo("no-store");
        assertThat(result.getBody()).isEqualTo(Map.of("digest", config.digest(), "config", config.wireValue()));
        for (var invalid : List.of(
                new ManagedSessionStoreController.ModelConfigQuery("other", "writer", 1, config.digest(), null),
                new ManagedSessionStoreController.ModelConfigQuery("ws", "other", 1, config.digest(), null),
                new ManagedSessionStoreController.ModelConfigQuery("ws", "writer", 2, config.digest(), null),
                new ManagedSessionStoreController.ModelConfigQuery("ws", "writer", 1, config.digest(), "unknown"),
                new ManagedSessionStoreController.ModelConfigQuery("ws", "writer", 1, "sha256:" + "0".repeat(64), null))) {
            assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> controller.modelConfig(
                    new TenantContext(tenant, null), session, token, invalid, new HttpHeaders()))).isInstanceOf(ManagedAgentException.class);
        }
        assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> controller.modelConfig(
                new TenantContext("other", null), session, token, request, new HttpHeaders()))).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> controller.modelConfig(
                new TenantContext(tenant, null), session, "wrong-token", request, new HttpHeaders()))).isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】秘密を読むときの認可方法の選択を確認する:
    // 1. ライフサイクルヘッダー無し＋ legacy-close 指定 → authorizeOrdinary（通常の Writer 認可）。
    // 2. ライフサイクルヘッダー（操作 ID と世代）付き → authorizeLifecycle（Runtime のライフサイクル操作としての認可）。
    //    このとき legacy-close 指定があってもライフサイクル認可が優先される（計 2 回）。
    @Test
    void secretReadsPreserveLegacyCloseAndLifecycleAuthority() {
        var config = config("hook-key");
        String session = create("hooks", config);
        var authority = mock(JdbcManagedSessionStore.class);
        var controller = new ManagedSessionStoreController(authority, null, null, null);
        ReflectionTestUtils.setField(controller, "modelConfigs", configs);
        controller.modelConfig(new TenantContext(tenant, null), session, token,
                new ManagedSessionStoreController.ModelConfigQuery("ws", "writer", 1, config.digest(), "legacy-close"), new HttpHeaders());
        verify(authority).authorizeOrdinary(tenant, session, token,
                new com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest(
                        "ws", "writer", 1, "legacy-close"));
        var headers = new HttpHeaders();
        var lifecycle = new com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority(UUID.randomUUID().toString(), 1);
        headers.set(com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority.OPERATION_HEADER, lifecycle.operationId());
        headers.set(com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority.GENERATION_HEADER, "1");
        controller.modelConfig(new TenantContext(tenant, null), session, token,
                new ManagedSessionStoreController.ModelConfigQuery("ws", "writer", 1, config.digest(), null), headers);
        verify(authority).authorizeLifecycle(tenant, session, token,
                new com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest(
                        "ws", "writer", 1, null), lifecycle);
        controller.modelConfig(new TenantContext(tenant, null), session, token,
                new ManagedSessionStoreController.ModelConfigQuery("ws", "writer", 1, config.digest(), "legacy-close"), headers);
        verify(authority, org.mockito.Mockito.times(2)).authorizeLifecycle(tenant, session, token,
                new com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest(
                        "ws", "writer", 1, null), lifecycle);
    }

    // 【補足】不正な設定（未対応プロトコル、file:// や認証情報入り URL、改行入りキー、範囲外の temperature、小数の max_tokens、
    // 未知のキー）はすべて invalid_model_config。さらに toString() に API キーが含まれない（ログ出力での漏洩防止）。
    @Test
    void validatesConnectionAndGenerationFieldsWithoutLeakingSecrets() {
        for (var override : List.of(Map.of("protocol", "qwen-oauth"), Map.of("base_url", "file:///tmp/model"), // 【補足】ローカルファイル URL
                Map.of("base_url", "https://user:password@models.example/v1"), Map.of("api_key", "bad\nkey"), // 【補足】URL 内の認証情報
                Map.of("generation_config", Map.of("temperature", 3)), Map.of("generation_config", Map.of("max_tokens", 0.5)),
                Map.of("unknown", "private-secret"))) {
            var value = json.valueToTree(config("private-secret").wireValue()).deepCopy();
            ((com.fasterxml.jackson.databind.node.ObjectNode) value).setAll((com.fasterxml.jackson.databind.node.ObjectNode) json.valueToTree(override));
            assertCode(() -> SessionModelConfig.parse(value), "invalid_model_config");
        }
        assertThat(config("private-secret").toString()).doesNotContain("private-secret");
    }

    // 【補足】設定リポジトリを作る。暗号化鍵は ObjectProvider 経由で毎回取り出すので、beans の差し替えが反映される。
    private ManagedSessionModelConfigs repository() {
        return new ManagedSessionModelConfigs(jdbc, json, beans.getBeanProvider(SecretProtector.class), properties);
    }

    // 【補足】テスト用の Session モデル設定（OpenAI 互換・temperature 0.4）を、API キーだけ変えて作る。
    private SessionModelConfig config(String key) {
        return SessionModelConfig.parse(json.valueToTree(Map.of("protocol", "openai", "model", "session-model",
                "base_url", "https://models.example/v1", "api_key", key, "generation_config", Map.of("temperature", 0.4)))); // 【補足】base_url は許可済みの値
    }

    // 【補足】冪等性キー key と設定 config でワークスペース Session を作成し、Session ID を返す。
    private String create(String key, SessionModelConfig config) {
        return new TransactionTemplate(manager).execute(status -> service.createWorkspaceSession(tenant, "actor", key,
                "qwen-code", null, null, null, List.of(), new WorkspaceSelection("ws", "."), null, null, null,
                null, null, null, config)).sessionId();
    }

    // 【補足】処理が指定のエラーコードを持つ ManagedAgentException で失敗することを確認する補助メソッド。
    private static void assertCode(Runnable work, String code) {
        assertThatThrownBy(work::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
