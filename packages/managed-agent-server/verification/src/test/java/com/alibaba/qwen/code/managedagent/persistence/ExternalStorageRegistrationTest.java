package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.ExternalStorageRegistrationController;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.ExternalStorageIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.StorageAlias;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import javax.sql.DataSource;

import java.net.InetAddress;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

// 【補足】このファイルの役割: 外部ストレージ（external storage。クラウドのボリューム等、managed-agent の
// ホスト外にある永続ディスク）を「ワークスペースの別名（alias）」として登録する機能のテスト。
// 対象: ExternalStorageRegistrationStore（DB への登録）と ExternalStorageRegistrationController
// （運用者向け内部 API POST /internal/managed-workspaces/v1/storage:register-external）。
// 用語:
// - identity: (providerId, physicalKey, registrationRevision) = どのプロバイダーのどの物理ボリュームか。
//   ma_storage_owner（物理所有者行）に対応する。
// - alias: (tenantWorkspaceId, aliasPath, mountRoot) = テナントから見えるワークスペース名とマウント先。ma_storage に対応。
// - 冪等キー（idempotency key）: 同じキーでの再送は同じ結果を返し、内容が違えば idempotency_conflict。
// 検証観点: 再起動後も登録が再現されること、既存の所有関係を書き換えないこと、運用者（ループバック +
// トークン）以外は登録できないこと、入力検証、読み取り経路の分離と破損データへの耐性。
// ExternalWorkspaceMaterializationTest など他の外部ワークスペース系テストもこの API の前提に依存する。
public class ExternalStorageRegistrationTest {
    private static final String ROUTE = "/internal/managed-workspaces/v1/storage:register-external";
    private final ObjectMapper json = new ObjectMapper();
    private ManagedSchemaJdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private ExternalStorageRegistrationStore store;
    private ManagedAgentProperties properties;
    private ServerProperties server;
    private MockMvc mvc;

    // 【補足】DB の取得フック。既定は H2 インメモリだが、サブクラスで実 MySQL に差し替えられるよう public にしている。
    public DataSource source() {
        return new DriverManagerDataSource("jdbc:h2:mem:external-storage-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    // 【補足】準備: スキーマ作成、ストアと設定（運用者トークン operator-secret、サーバーの待受アドレス 127.0.0.1）を用意し、
    // MockMvc（サーブレットコンテナを起動せずにコントローラーを HTTP 風に呼べる Spring のテスト道具）を組み立てる。
    // 本番と同じフィルター（リクエスト ID、テナント文脈）と例外ハンドラーも付ける。
    @BeforeEach
    public void setUp() throws Exception {
        var source = source();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        store = new ExternalStorageRegistrationStore(jdbc, manager);
        properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setToken("operator-secret");
        server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        mvc = MockMvcBuilders.standaloneSetup(new ExternalStorageRegistrationController(store,
                new ExternalWorkspaceMaterializationStore(jdbc, manager), properties, server))
                .setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new RequestIdFilter(), new TenantContextFilter(json)).build();
    }

    // 【補足】手順:
    // 1. API で登録 → 200、種別 EXTERNAL。物理所有者行はマウント未確認（UNVERIFIED）で保持者なし、ランタイム紐付けもまだ無い。
    // 2. スキーマ初期化を再実行し新しいストアを作る（＝再起動を模擬）→ 同じキーの再登録は同じ registrationId と登録時刻を返す。
    // 3. 別のリクエスト ID（相関 ID）で再送しても結果は同じで、応答ヘッダーには新しいリクエスト ID が載る。
    // 4. 所有者行は変わらず、受付票は 1 件だけ。受付票の結果 JSON にリクエスト ID やトークンが含まれない（秘密の漏えい防止）。
    @Test
    public void registrationSurvivesRestartAndCorrelationChangesWithoutMutatingOwnership()
            throws Exception {
        var registration = registration("provider", "volume", "workspace", "/aliases/one");
        String body = body(registration, "key", "request-one");
        var first = mvc.perform(operator().content(body)).andExpect(status().isOk())
                .andExpect(header().string("X-Request-Id", "request-one"))
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.storageKind").value("EXTERNAL"))
                .andReturn().getResponse().getContentAsString();
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        assertThat(owner.get("mount_state")).isEqualTo("UNVERIFIED");
        assertThat(owner.get("holder_id")).isNull();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_binding", Integer.class)).isZero();
        ManagedSchema.initialize(jdbc.getDataSource());
        var replay = new ExternalStorageRegistrationStore(jdbc, manager)
                .registerExternalStorage("tenant", "key", registration);
        assertThat(replay.registrationId()).isEqualTo(json.readTree(first).path("registrationId").asText());
        assertThat(replay.registeredAt()).isEqualTo(json.readTree(first).path("registeredAt").asLong()).isPositive();
        mvc.perform(operator().content(body(registration, "key", "request-two")))
                .andExpect(status().isOk()).andExpect(header().string("X-Request-Id", "request-two"))
                .andExpect(jsonPath("$.registrationId").value(replay.registrationId()));
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT result_json FROM ma_request_receipt", String.class))
                .doesNotContain("request-one", "request-two", "operator-secret");
    }

    // 【補足】一度登録した後、物理キー・プロバイダー・リビジョン・別名を 1 つずつ変えた登録を試す。
    // 同じ冪等キーなら idempotency_conflict、別キーなら alias_conflict（既存の所有関係と衝突）となり、
    // DB は一切変わらないこと。別テナントでも同じ物理ボリュームや別名パスは奪えない。
    // 最後に、衝突しない組み合わせなら別テナントでも登録できることを確認する。
    @Test
    public void conflictsNeverRebindAliasesPhysicalOwnersOrIdempotencyKeys() {
        var original = registration("provider", "volume", "workspace", "/aliases/one");
        store.registerExternalStorage("tenant", "key", original);
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        var alias = jdbc.queryForMap("SELECT * FROM ma_storage");
        for (var changed : List.of(
                registration("provider", "other-volume", "workspace", "/aliases/one"),
                registration("other-provider", "volume", "workspace", "/aliases/one"),
                new ExternalStorageRegistration(new ExternalStorageIdentity("provider", "volume", 2), original.alias()),
                registration("provider", "volume", "other-workspace", "/aliases/two"))) {
            assertConflict(() -> store.registerExternalStorage("tenant", "key", changed), "idempotency_conflict");
            assertConflict(() -> store.registerExternalStorage("tenant", "other-key", changed), "alias_conflict");
        }
        assertConflict(() -> store.registerExternalStorage("other-tenant", "key",
                registration("provider", "volume", "other-workspace", "/aliases/two")), "alias_conflict");
        assertConflict(() -> store.registerExternalStorage("other-tenant", "key",
                registration("other-provider", "other-volume", "other-workspace", "/aliases/one")), "alias_conflict");
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage")).isEqualTo(alias);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isEqualTo(1);
        store.registerExternalStorage("other-tenant", "key",
                registration("other-provider", "volume", "other-workspace", "/aliases/two"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(2);
    }

    // 【補足】2 テナントが同時に同じ別名パス "/shared" を登録しようとしたら、勝者は必ず 1 人だけ（もう一方は alias_conflict）。
    // ExecutorService を try-with-resources で使うと、ブロック終了時に全タスクの完了を待って閉じる（Java 19+）。
    @Test
    public void concurrentCrossTenantAliasRegistrationHasExactlyOneWinner() throws Exception {
        var start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var attempts = List.of("one", "two").stream().map(tenant -> pool.submit(() -> {
                start.await(5, TimeUnit.SECONDS);
                try {
                    store.registerExternalStorage(tenant, "key", registration("provider", tenant, "workspace", "/shared"));
                    return "registered";
                } catch (RuntimeBrokerException error) {
                    return error.getCode();
                }
            })).toList();
            start.countDown();
            assertThat(List.of(attempts.get(0).get(10, TimeUnit.SECONDS), attempts.get(1).get(10, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder("registered", "alias_conflict");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isEqualTo(1);
    }

    // 【補足】既存のローカル（LOCAL / UNREGISTERED）別名を外部登録で乗っ取ることはできない（alias_conflict）。
    // 逆に、外部登録した別名は「ローカル実行用の別名」を要求するガード（WorkspaceStorageKindGuard 等）を通過できない。
    // ローカルと外部でストレージの扱いが混ざると、別ホストのディスクをローカルとして書き換える事故が起き得るため。
    @Test
    public void externalRegistrationCannotEnterLocalExecutionAndCannotAdoptLegacyAliases() {
        for (String kind : List.of("LOCAL", "UNREGISTERED")) {
            jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, storage_kind) VALUES (?, ?, ?)",
                    "tenant", kind, kind);
            assertThat(LocalStorageOwners.alias(jdbc, "tenant", kind, false).get("storage_kind")).isEqualTo(kind);
            WorkspaceStorageKindGuard.requireLocalAlias(jdbc, "tenant", kind);
            WorkspaceStorageKindGuard.requireExecutionAlias(jdbc, "tenant", kind);
            assertConflict(() -> store.registerExternalStorage("tenant", kind,
                    registration("provider", kind, kind, "/aliases/" + kind)), "alias_conflict");
        }
        store.registerExternalStorage("tenant", "key", registration("provider", "volume", "workspace", "/aliases/one"));
        assertThatThrownBy(() -> WorkspaceStorageKindGuard.requireLocalAlias(jdbc, "tenant", "workspace"))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> WorkspaceStorageKindGuard.requireExecutionAlias(jdbc, "tenant", "workspace"))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> LocalStorageOwners.key(jdbc, "tenant", "workspace"))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
    }

    // 【補足】アクセス制御: 次のいずれも 403 になり、DB に何も書かれないこと。
    // - Authorization ヘッダー（運用者トークン）が無い。
    // - 接続元がループバック以外（X-Forwarded-For で 127.0.0.1 を偽装しても無効）。
    // - 内部用サーバーのポートが別に設定されている（このポートでの受付は不可）。
    // - サーバーが 0.0.0.0（全インターフェース）で待ち受けている。
    // - 運用者トークンが未設定（空文字）。
    @Test
    public void onlyLoopbackOperatorCanRegisterAndForwardedHeadersGrantNoAccess()
            throws Exception {
        String body = body(registration("provider", "volume", "workspace", "/aliases/one"), "key", "request");
        mvc.perform(post(ROUTE).header("X-Qwen-Tenant-Id", "tenant").contentType("application/json").content(body))
                .andExpect(status().isForbidden()).andExpect(header().string("Cache-Control", "no-store"));
        mvc.perform(operator().content(body).with(request -> {
            request.setRemoteAddr("192.0.2.1");
            return request;
        }).header("X-Forwarded-For", "127.0.0.1")).andExpect(status().isForbidden());
        properties.getInternalServer().setPort(9091);
        properties.getInternalServer().setAddress("127.0.0.1");
        mvc.perform(operator().content(body)).andExpect(status().isForbidden());
        properties.getInternalServer().setPort(0);
        server.setAddress(InetAddress.getByName("0.0.0.0"));
        mvc.perform(operator().content(body)).andExpect(status().isForbidden());
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        properties.getRuntimeBroker().setToken("");
        mvc.perform(operator().content(body)).andExpect(status().isForbidden());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isZero();
    }

    // 【補足】入力検証: 危険なマウントパス（ルート、".." を含む、"//"、末尾 "/"、相対パス、Windows パス）や、
    // 小数のリビジョン、"/" を含む物理キー、JSON キーの重複は 400 で拒否する。エラーメッセージは固定文言で、
    // 入力値をそのまま返さない（攻撃者への情報漏えいを防ぐ）。
    @Test
    public void unsafePathsAndNonStorageIdentitiesAreRejectedWithoutLeakingInput()
            throws Exception {
        String valid = body(registration("provider", "volume", "workspace", "/aliases/one"), "key", "request");
        for (String invalid : List.of("/", "/a/../b", "/a//b", "/a/", "relative", "C:\\private")) { // 不正なマウントパスの例
            var document = json.readTree(valid);
            ((com.fasterxml.jackson.databind.node.ObjectNode) document.path("alias")).put("mountRoot", invalid);
            mvc.perform(operator().content(document.toString())).andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_external_storage_registration"))
                    .andExpect(jsonPath("$.error.message").value("Invalid external storage registration."));
        }
        mvc.perform(operator().content(valid.replace("\"registrationRevision\":1", "\"registrationRevision\":1.5")))
                .andExpect(status().isBadRequest());
        mvc.perform(operator().content(valid.replace("\"volume\"", "\"sandbox/id\"")))
                .andExpect(status().isBadRequest());
        mvc.perform(operator().content(valid.replace("\"identity\":", "\"identity\":{},\"identity\":")))
                .andExpect(status().isBadRequest());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class)).isZero();
    }

    // 【補足】プロビジョナー（ワークスペースの実行環境を用意する側）が使う読み取り API find() の検証。
    // 登録内容をすべて取り出せること、toString() が中身を出さない（ログへの漏えい防止）こと、別テナント・
    // 別名では見つからないこと、読み取りで DB を書き換えないこと、テナント null は 400 になること。
    @Test
    public void theProvisionerReadPathResolvesOnlyTheTenantBoundAlias() {
        var registration = registration("provider", "volume", "workspace", "/aliases/one");
        store.registerExternalStorage("tenant", "key", registration);
        int storage = jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class);
        int owners = jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class);
        int receipts = jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class);

        var found = store.find("tenant", "workspace");
        assertThat(found).isPresent();
        assertThat(found.get().providerId()).isEqualTo("provider");
        assertThat(found.get().physicalKey()).isEqualTo("volume");
        assertThat(found.get().registrationRevision()).isEqualTo(1);
        assertThat(found.get().tenantWorkspaceId()).isEqualTo("workspace");
        assertThat(found.get().aliasPath()).isEqualTo("/aliases/one");
        assertThat(found.get().mountRoot()).isEqualTo("/worker/workspace");
        assertThat(found.get().toString()).isEqualTo("RegisteredExternalStorage[redacted]");

        // The read path resolves no other tenant and no other alias, and writes nothing.
        // 読み取り経路では別のテナントや別名を解決せず、書き込みも行わない。
        assertThat(store.find("tenant-other", "workspace")).isEmpty();
        assertThat(store.find("tenant", "workspace-other")).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class)).isEqualTo(storage);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(owners);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isEqualTo(receipts);
        assertThatThrownBy(() -> store.find(null, "workspace"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(400);
                    assertThat(error.getCode()).isEqualTo("invalid_external_storage_registration");
                });
    }

    // 【補足】複数別名の登録状態をまとめて取得する states()。空入力では SQL を発行しない、重複や存在しない ID は無視、
    // テナントごとに分離される。発行 SQL は常にテナント条件と IN 句付きであることを StoreLockTrace で確認する。
    @Test
    public void batchStatesUseCanonicalAliasesForEachPageAndIgnoreDuplicateInputs() {
        store.registerExternalStorage("tenant", "one", registration("provider", "one", "one", "/aliases/one"));
        store.registerExternalStorage("tenant", "two", registration("provider", "two", "two", "/aliases/two"));
        store.registerExternalStorage("other-tenant", "one", registration("other-provider", "one", "one", "/other/one"));
        var trace = new StoreLockTrace(jdbc.getDataSource());
        var reader = new ExternalStorageRegistrationStore(new ManagedSchemaJdbcTemplate(trace), manager);
        assertThat(reader.states("tenant", List.of())).isEmpty();
        assertThat(trace.events()).isEmpty();
        assertThat(reader.states("tenant", List.of("one", "one", "missing")))
                .containsOnlyKeys("one").containsEntry("one",
                        new ExternalStorageRegistrationStore.RegistrationState(true, "provider", "one"));
        assertThat(reader.states("tenant", List.of("two"))).containsOnlyKeys("two");
        assertThat(reader.states("other-tenant", List.of("one", "two")))
                .containsOnlyKeys("one").containsEntry("one",
                        new ExternalStorageRegistrationStore.RegistrationState(true, "other-provider", "one"));
        assertThat(trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql)).hasSize(3).allSatisfy(sql -> assertThat(sql)
                        .contains("s.tenant_id = ?", "s.storage_id in ("));
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"alias", "tenant", "storage", "json", "revision", "owner", "mount", "retired"})
    // 【補足】"bad" 側の行を 8 通りの方法で DB 上で直接壊し（物理対応の不整合・テナント/ID の変更・JSON 破損・
    // リビジョン不一致・他の所有者を指す・マウント先の変更・退役済み）、壊れた行だけが結果から除外され、
    // 正常な "good" は引き続き返ることを確認する。1 件の破損で一覧全体が失敗しないようにするため。
    public void batchStatesIsolateCorruptOrMismatchedRegistrations(String corruption) {
        store.registerExternalStorage("tenant", "good", registration("provider", "good", "good", "/aliases/good"));
        store.registerExternalStorage("tenant", "bad", registration("provider", "bad", "bad", "/aliases/bad"));
        switch (corruption) {
            // The alias identity is the raw (tenant_id, storage_id) tuple now; the
            // remaining alias-level drift is a physical mapping with no owner row.
            // 別名の識別子には現在、(tenant_id, storage_id) の組をそのまま使う。別名の水準で残る不整合は、
            // 所有者行がない物理的な対応付けである。
            case "alias" -> jdbc.update("UPDATE ma_storage SET physical_id = ? WHERE tenant_id = ? AND storage_id = ?",
                    WorkspaceTestStorage.key("other-tenant", "bad"), "tenant", "bad");
            case "tenant" -> jdbc.update("UPDATE ma_storage SET tenant_id = 'other-tenant' WHERE tenant_id = ? AND storage_id = ?", "tenant", "bad");
            case "storage" -> jdbc.update("UPDATE ma_storage SET storage_id = 'other-storage' WHERE tenant_id = ? AND storage_id = ?", "tenant", "bad");
            case "json" -> jdbc.update("UPDATE ma_storage SET registration_json = 'not-json' WHERE tenant_id = ? AND storage_id = ?", "tenant", "bad");
            case "revision" -> jdbc.update("UPDATE ma_storage SET registration_revision = 2 WHERE tenant_id = ? AND storage_id = ?", "tenant", "bad");
            case "owner" -> jdbc.update("UPDATE ma_storage SET physical_id = ? WHERE tenant_id = ? AND storage_id = ?",
                    registration("provider", "good", "good", "/aliases/good").identity().ownerKey(), "tenant", "bad");
            case "mount" -> jdbc.update("UPDATE ma_storage_owner SET mount_root = '/changed' WHERE physical_id = ?",
                    registration("provider", "bad", "bad", "/aliases/bad").identity().ownerKey());
            case "retired" -> jdbc.update("UPDATE ma_storage SET registration_state = 'RETIRED' WHERE tenant_id = ? AND storage_id = ?", "tenant", "bad");
            default -> throw new AssertionError(corruption);
        }
        assertThat(store.states("tenant", List.of("bad", "good", "bad"))).containsOnlyKeys("good");
        assertThat(store.states("tenant", List.of("good"))).containsOnlyKeys("good");
        assertThat(store.states("tenant", List.of("bad"))).isEmpty();
    }

    // 【補足】DB の列と保存済み JSON が食い違っていたら、409 external_storage_registration_mismatch で拒否する。
    @Test
    public void theProvisionerReadPathRefusesADurableRowThatDisagreesWithItself() {
        store.registerExternalStorage("tenant", "key",
                registration("provider", "volume", "workspace", "/aliases/one"));
        // A revision or mount root that drifted away from the persisted JSON is
        // never reconciled by picking one side.
        // リビジョンやマウントルートが保存済み JSON と食い違う場合、一方を採用するだけの照合は行わない。
        jdbc.update("UPDATE ma_storage SET registration_revision = 2");
        assertReadPathMismatch();
        jdbc.update("UPDATE ma_storage SET registration_revision = 1");
        jdbc.update("UPDATE ma_storage_owner SET mount_root = '/worker/other'");
        assertReadPathMismatch();
    }

    // 【補足】退役処理中（RETIRING）・退役済み（RETIRED）の登録は「存在しない」扱い。REGISTERED に戻せば再び見える。
    @Test
    public void aRetiredOrRetiringRegistrationResolvesEmpty() {
        store.registerExternalStorage("tenant", "key",
                registration("provider", "volume", "workspace", "/aliases/one"));
        assertThat(store.find("tenant", "workspace")).isPresent();
        for (String state : List.of("RETIRING", "RETIRED")) {
            jdbc.update("UPDATE ma_storage SET registration_state = ?", state);
            assertThat(store.find("tenant", "workspace"))
                    .as("a %s row is not a registration", state).isEmpty();
        }
        jdbc.update("UPDATE ma_storage SET registration_state = 'REGISTERED'");
        assertThat(store.find("tenant", "workspace")).isPresent();
    }

    // 【補足】リビジョンの上限は 2^53-1（9007199254740991）。JSON の数値は多くの実装（JavaScript など）で倍精度浮動小数点
    // として扱われ、これを超えると整数を正確に表せないため。DTO と runtime-broker 側のレジストリ記録の両方で同じ上限を確認する。
    @Test
    public void aRegistrationRevisionMustStayInsideTheExactJsonRange() {
        long max = ExternalStorageRegistration.ExternalStorageIdentity
                .MAX_REGISTRATION_REVISION;
        assertThat(max).isEqualTo(9_007_199_254_740_991L);
        assertThat(new ExternalStorageRegistration.ExternalStorageIdentity(
                "provider", "volume", max).registrationRevision()).isEqualTo(max);
        assertThatThrownBy(() -> new ExternalStorageRegistration.ExternalStorageIdentity(
                "provider", "volume", max + 1))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessage("Invalid external storage registration.");
        // The registry record mirrors the same bound without importing the DTO.
        // レジストリの記録も、DTO をインポートせず同じ境界を反映する。
        assertThat(com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry
                .RegisteredExternalStorage.MAX_REGISTRATION_REVISION).isEqualTo(max);
        assertThatThrownBy(() -> new com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry.RegisteredExternalStorage("provider", "volume",
                        max + 1, "workspace", "/aliases/one", "/worker/workspace"))
                .isInstanceOf(IllegalArgumentException.class);
    }

    // 【補足】保存済み JSON が読めない場合は恒久的エラーではなく、再試行可能な 503 runtime_external_unavailable にする。
    @Test
    public void anUnreadableRegistrationIsRetryableInsteadOfPermanent() {
        store.registerExternalStorage("tenant", "key",
                registration("provider", "volume", "workspace", "/aliases/one"));
        jdbc.update("UPDATE ma_storage SET registration_json = 'not-json'");
        assertThatThrownBy(() -> store.find("tenant", "workspace"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("runtime_external_unavailable");
                    assertThat(error.isRetryable()).isTrue();
                });
    }

    private void assertReadPathMismatch() {
        assertThatThrownBy(() -> store.find("tenant", "workspace"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("external_storage_registration_mismatch");
                });
    }

    // 【補足】正規の運用者リクエスト（ループバック接続 + 正しい Bearer トークン + テナントヘッダー）を組み立てるヘルパー。
    private MockHttpServletRequestBuilder operator() {
        return post(ROUTE).contentType("application/json").header("X-Qwen-Tenant-Id", "tenant")
                .header("Authorization", "Bearer operator-secret").with(request -> {
                    request.setLocalAddr("127.0.0.1");
                    request.setRemoteAddr("127.0.0.1");
                    return request;
                });
    }

    private String body(ExternalStorageRegistration registration, String key, String requestId) throws Exception {
        return json.writeValueAsString(new ExternalStorageRegistrationController.Request(
                registration.identity(), registration.alias(), key, requestId));
    }

    private static ExternalStorageRegistration registration(String provider, String physical, String workspace, String path) {
        return new ExternalStorageRegistration(new ExternalStorageIdentity(provider, physical, 1),
                new StorageAlias(workspace, path, "/worker/workspace"));
    }

    private static void assertConflict(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
            assertThat(error.getStatusCode()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo(code);
            assertThat(error.getMessage()).isEqualTo("External storage registration conflicts with existing ownership.");
        });
    }
}
