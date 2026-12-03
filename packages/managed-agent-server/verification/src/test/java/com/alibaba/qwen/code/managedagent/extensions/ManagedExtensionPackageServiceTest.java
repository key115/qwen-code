package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.adapters.extensions.ManagedExtensionArchiveStore;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.ImportMetadata;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Manifest;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SettingsCommand;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SourceImport;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.StandaloneSkill;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Target;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionSource;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedSkillCatalogSource;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcExtensionPackageRepository;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyMap;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: 拡張パッケージ（Extension package）のカタログ・公開・取り込み・設定を扱う
// ManagedExtensionPackageService と、その永続化層 JdbcExtensionPackageRepository の結合寄りの単体テスト。
// 用語:
//   - ピン（Pin）: extensionId + packageRevision + packageDigest（+ 設定リビジョン）で特定の版を固定する値
//   - publish: 利用者がアーカイブを直接アップロードして公開 / importSource: 外部ソース（ManagedExtensionSource）から取り込み
//   - 冪等キー（idempotency key）: 同じキーでの再送は同じ結果を返し、内容が違えば idempotency_conflict
//   - 受領記録（receipt）: 取り込み操作の結果を DB に永続化したもの。再起動後も lookup できる
// DB は既定でインメモリ H2（MySQL 互換モード）を使い、ManagedExtensionSourcesMySqlIT が dataSource() を
// オーバーライドして同じテストを本物の MySQL で再実行する。アーカイブはテストごとの一時ディレクトリ（@TempDir）に保存する。
// 権限は workspaces モックで「operator＝操作可 / reader＝閲覧のみ / その他＝アクセスなし」と設定している。
class ManagedExtensionPackageServiceTest {
    @TempDir Path directory;
    private JdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private ManagedAgentProperties properties;
    private JdbcManagedWorkspaceRegistry workspaces;
    private ManagedExtensionArchiveStore archives;
    private DefaultListableBeanFactory beans;
    private ManagedExtensionPackageService service;
    private final ObjectMapper json = new ObjectMapper();
    private final Manifest manifest = new Manifest(1, 1, "complete", "1.0.0",
            new Target("linux", "any"), List.of("skills", "settings"));
    private final byte[] bytes = "immutable archive bytes".getBytes(java.nio.charset.StandardCharsets.UTF_8);

    // 【補足】各テストの前に: スキーマ初期化 → ワークスペース 1 件を挿入 → 拡張機能とセルフサービスを有効化し、
    // デプロイ許可アクターを operator のみに設定 → 設定値暗号化用の AesGcmSecretProtector を Bean として登録 → サービス生成。
    // 「secrets」Bean を後で破棄すると「暗号鍵が使えない」状態を再現できる（distinguishesUnavailableEncryption... で使用）。
    @BeforeEach
    void setup() {
        var source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state) VALUES ('tenant', 'workspace', 1, 'storage', 'Workspace', 'config', 'policy', 'ACTIVE')");
        properties = new ManagedAgentProperties();
        properties.getExtensions().setEnabled(true);
        properties.getExtensions().setSelfServiceEnabled(true);
        properties.getExtensions().setArtifactDirectory(directory.toString());
        properties.getExtensions().setAllowedActors(List.of("operator"));
        workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        when(workspaces.accessOf(anyString(), anyString(), anyString())).thenReturn(WorkspaceAccess.NONE);
        when(workspaces.accessOf("tenant", "operator", "workspace")).thenReturn(WorkspaceAccess.OPERATOR);
        when(workspaces.accessOf("tenant", "reader", "workspace")).thenReturn(WorkspaceAccess.READER);
        archives = new ManagedExtensionArchiveStore(properties);
        beans = new DefaultListableBeanFactory();
        beans.registerSingleton("secrets", new AesGcmSecretProtector("key", new byte[32]));
        service = service();
    }

    // 【補足】テスト用 DB を返す。サブクラス（ManagedExtensionSourcesMySqlIT）が MySQL 版に差し替えるため protected。
    protected javax.sql.DataSource dataSource() {
        return new DriverManagerDataSource("jdbc:h2:mem:extensions-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    // 【補足】カタログ検索は「同じテナント・ワークスペース内」で「公開済み（PUBLISHED）かつカタログ掲載（listed）」の
    // 最新リビジョンを選ぶことを検証する。準備中（PREPARING）の rev3 や非掲載の rev4 はより新しくても選ばれず、rev2 が選ばれる。
    // 他テナント・他ワークスペースの行は互いに混ざらない（スコープ分離）。
    @Test
    void findsLatestPublishedListedPackageWithinScope() throws Exception {
        String id = "ext_" + UUID.randomUUID();
        insertPackage("tenant", "workspace", id, 1, "PUBLISHED", true);
        var latest = insertPackage("tenant", "workspace", id, 2, "PUBLISHED", true);
        insertPackage("tenant", "workspace", id, 3, "PREPARING", true);
        insertPackage("tenant", "workspace", id, 4, "PUBLISHED", false);
        var otherTenant = insertPackage("other-tenant", "workspace", id, 5, "PUBLISHED", true);
        var otherWorkspace = insertPackage("tenant", "other-workspace", id, 6, "PUBLISHED", true);
        var repository = repository();
        var selected = repository.findLatestCatalogPackage("tenant", "workspace", id).orElseThrow();
        assertThat(selected.pin()).isEqualTo(latest);
        assertThat(selected.manifest().version()).isEqualTo("2");
        assertThat(selected.byteLength()).isEqualTo(bytes.length);
        assertThat(selected.source()).isNull();
        assertThat(repository.list("tenant", "workspace")).containsExactly(selected);
        assertThat(repository.findLatestCatalogPackage("other-tenant", "workspace", id).orElseThrow().pin()).isEqualTo(otherTenant);
        assertThat(repository.findLatestCatalogPackage("tenant", "other-workspace", id).orElseThrow().pin()).isEqualTo(otherWorkspace);
    }

    // 【補足】該当パッケージがない・準備中のみ・非掲載のみの場合は見つからない（404 extension_package_not_found）こと、
    // 閲覧権限があっても別テナント・別ワークスペースからは見えないことを検証する。
    @Test
    void missingCatalogPackageKeepsNotFoundAndScopeIsolation() throws Exception {
        String id = "ext_" + UUID.randomUUID();
        var repository = repository();
        assertThat(repository.findLatestCatalogPackage("tenant", "workspace", id)).isEmpty();
        insertPackage("tenant", "workspace", id, 1, "PREPARING", true);
        insertPackage("tenant", "workspace", id, 2, "PUBLISHED", false);
        assertThat(repository.findLatestCatalogPackage("tenant", "workspace", id)).isEmpty();
        assertThatThrownBy(() -> service.settings("tenant", "reader", "workspace", id))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(404);
                    assertThat(error.getCode()).isEqualTo("extension_package_not_found");
                });
        insertPackage("tenant", "workspace", id, 3, "PUBLISHED", true);
        assertThat(repository.findLatestCatalogPackage("other-tenant", "workspace", id)).isEmpty();
        assertThat(repository.findLatestCatalogPackage("tenant", "other-workspace", id)).isEmpty();
        when(workspaces.accessOf("other-tenant", "reader", "workspace")).thenReturn(WorkspaceAccess.READER);
        when(workspaces.accessOf("tenant", "reader", "other-workspace")).thenReturn(WorkspaceAccess.READER);
        assertThatThrownBy(() -> service.settings("other-tenant", "reader", "workspace", id))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_package_not_found"));
        assertThatThrownBy(() -> service.settings("tenant", "reader", "other-workspace", id))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_package_not_found"));
    }

    // 【補足】カタログの上限（256 件）が単一パッケージの検索にも適用されることを検証する。手順:
    //   1. 公開・掲載のパッケージをちょうど 256 件にする（準備中・非掲載・他スコープは数えない）→ 一覧・単一検索とも成功
    //   2. 257 件目を追加すると一覧は 409 extension_catalog_too_large
    //   3. 単一検索（既存 ID・存在しない ID とも）や settings も同じく too_large になる
    // 単一検索だけ上限を無視すると、一覧では見えないパッケージが個別指定では使えてしまい挙動が食い違うため。
    // 超過分の manifest_json を壊しておくのは、上限判定のために他パッケージ本体を読んで（パースして）いないことの確認。
    @Test
    void singlePackageLookupRetainsCatalogLimit() throws Exception {
        String id = "ext_" + UUID.randomUUID();
        insertPackage("tenant", "workspace", id, 1, "PUBLISHED", true);
        var latest = insertPackage("tenant", "workspace", id, 2, "PUBLISHED", true);
        for (int index = 1; index < 256; index++) {
            insertPackage("tenant", "workspace", "ext_" + UUID.randomUUID(), 1, "PUBLISHED", true);
        }
        insertPackage("tenant", "workspace", "ext_" + UUID.randomUUID(), 1, "PREPARING", true);
        insertPackage("tenant", "workspace", "ext_" + UUID.randomUUID(), 1, "PUBLISHED", false);
        insertPackage("other-tenant", "workspace", id, 1, "PUBLISHED", true);
        insertPackage("tenant", "other-workspace", id, 1, "PUBLISHED", true);
        var repository = repository();
        assertThat(repository.list("tenant", "workspace")).hasSize(256);
        assertThat(repository.findLatestCatalogPackage("tenant", "workspace", id).orElseThrow().pin()).isEqualTo(latest);
        assertThat(service.settings("tenant", "reader", "workspace", id).settingsRevision()).isZero();
        String missing = "ext_" + UUID.randomUUID();
        assertThat(repository.findLatestCatalogPackage("tenant", "workspace", missing)).isEmpty();
        var overflow = insertPackage("tenant", "workspace", "ext_" + UUID.randomUUID(), 1, "PUBLISHED", true);
        assertThatThrownBy(() -> repository.list("tenant", "workspace"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_catalog_too_large"));
        jdbc.update("UPDATE ma_extension_package SET manifest_json = 'invalid' WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ?",
                "tenant", "workspace", overflow.extensionId());
        for (String selected : List.of(id, missing)) {
            assertThatThrownBy(() -> repository.findLatestCatalogPackage("tenant", "workspace", selected))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("extension_catalog_too_large");
                    });
            assertThatThrownBy(() -> service.settings("tenant", "reader", "workspace", selected))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_catalog_too_large"));
        }
    }

    // 【補足】無関係なパッケージの manifest_json / source_json が壊れていても、publish・settings・saveSettings・importPackage・
    // importSource といった「単一パッケージ」の操作は成功することを検証する（他の行の本体を読まない＝1 件の破損が全体を巻き込まない）。
    // 最後の list（全件一覧）だけは壊れた行を読むので IllegalStateException になる。
    @Test
    void singlePackageOperationsDoNotReadOtherCatalogBodies() throws Exception {
        var unrelated = insertPackage("tenant", "workspace", "ext_" + UUID.randomUUID(), 1, "PUBLISHED", true);
        jdbc.update("UPDATE ma_extension_package SET manifest_json = 'invalid', source_json = 'invalid' WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ?",
                "tenant", "workspace", unrelated.extensionId());
        String digest = DigestUtils.sha256Hex(bytes);
        var first = service.publish("tenant", "operator", "workspace", null, digest, "create", manifest, new ByteArrayInputStream(bytes));
        assertThat(service.settings("tenant", "reader", "workspace", first.extensionId()).settingsRevision()).isZero();
        assertThat(service.saveSettings("tenant", "operator", "workspace", first.extensionId(), "settings", new SettingsCommand(0, Map.of())).revision())
                .isEqualTo(1);
        assertThat(service.publish("tenant", "operator", "workspace", first.extensionId(), digest, "update", manifest, new ByteArrayInputStream(bytes)).revision())
                .isEqualTo(2);
        sourceProvider();
        String metadata = json.writeValueAsString(new ImportMetadata("extension", manifest.target(), digest, 1, null));
        assertThat(service.importPackage("tenant", "operator", "workspace", first.extensionId(), "import-update", metadata,
                new ByteArrayInputStream(bytes), bytes.length).revision()).isEqualTo(3);
        var imported = service.importSource("tenant", "operator", "workspace", "source-1",
                new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "1"), manifest.target()));
        var updated = service.importSource("tenant", "operator", "workspace", "source-2",
                new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "2"), manifest.target()));
        assertThat(updated.pin().extensionId()).isEqualTo(imported.pin().extensionId());
        assertThat(updated.pin().packageRevision()).isEqualTo(2);
        assertThat(repository().findLatestCatalogPackage("tenant", "workspace", updated.pin().extensionId()).orElseThrow().source()).isEqualTo(updated.source());
        assertThatThrownBy(() -> service.list("tenant", "reader", "workspace")).isInstanceOf(IllegalStateException.class);
    }

    // 【補足】同じ ID の取り込み元プロバイダー（ManagedExtensionSource）が 2 つ登録されたら起動時に拒否する。
    // どちらを使うか曖昧なまま動くと、別の配布元から取り込んでしまう恐れがあるため。
    @Test
    void duplicateProviderIdsRefuseStartup() {
        var first = mock(ManagedExtensionSource.class);
        var second = mock(ManagedExtensionSource.class);
        when(first.id()).thenReturn("business");
        when(second.id()).thenReturn("business");
        assertThatThrownBy(() -> service.configureSources(List.of(first, second))).isInstanceOf(IllegalStateException.class);
    }

    // 【補足】公開途中（pending）の取り込みが名前空間（拡張 ID・名前）を確保したままであること、
    // および保存結果が不明な状態から同じ冪等キーの再送で回復できることを検証する。手順:
    //   1. 一度取り込んだ後、DB を直接書き換えて「パッケージ PREPARING・操作 pending」の途中状態にする
    //   2. lookupSourceImport は pending を返し、pin はまだ無いがソース情報は保持している
    //   3. 同じソースの別リビジョンを別名の manifest で取り込もうとすると extension_namespace_conflict
    //   4. 元の冪等キー "source" で再送すると元の結果が返り、パッケージ行は 1 件のまま（重複作成しない）
    @Test
    void pendingPublicationKeepsItsNamespaceAndRecoversUnknownStorageOutcome() throws Exception {
        sourceProvider();
        var command = new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "1"), manifest.target());
        var imported = service.importSource("tenant", "operator", "workspace", "source", command);
        jdbc.update("UPDATE ma_extension_package SET state='PREPARING', byte_length=0");
        jdbc.update("UPDATE ma_extension_operation SET state='pending'");
        var pending = service.lookupSourceImport("tenant", "operator", "workspace", "source");
        assertThat(pending.state()).isEqualTo("pending");
        assertThat(pending.pin()).isNull();
        assertThat(pending.source()).isEqualTo(imported.source());
        var preparation = mock(HarnessConnector.class);
        when(preparation.supportsPackagePreparation()).thenReturn(true);
        var changed = new Manifest(1, 1, "another-name", "1.0", manifest.target(), manifest.components());
        when(preparation.preparePackage(anyMap(), any())).thenAnswer(call -> new HarnessConnector.PreparedPackage(
                Map.of("manifest", json.convertValue(changed, Map.class), "packageDigest", DigestUtils.sha256Hex(bytes)), new ByteArrayInputStream(bytes)));
        service.configurePreparation(preparation);
        assertThatThrownBy(() -> service.importSource("tenant", "operator", "workspace", "v2",
                new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "2"), manifest.target())))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_namespace_conflict"));
        sourceProvider();
        assertThat(service.importSource("tenant", "operator", "workspace", "source", command)).isEqualTo(imported);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isEqualTo(1);
    }

    // 【補足】取り込み元でリソースが取り消された（NOT_FOUND）後の振る舞いを検証する。
    //   - 新規の利用（list / get / archive / settings / saveSettings / authorizeSelection）はすべて拒否される
    //   - ただし取り消し前に承認済みの選択（frozen）を渡した requireSelection は通る（受理済みセッションを壊さない）
    //     承認済み情報なしの requireSelection は extension_selection_changed で拒否
    //   - サービスを作り直しても（コントロールプレーン再起動相当）、同じ冪等キーの再送・受領記録の参照・ピンの解決は
    //     保存済みの内容で成功する（取り込み済みコンテンツはソースに依存せず保持される）
    //   - ソース由来のパッケージをバイナリ publish で上書きしようとすると extension_source_conflict
    //   - reader は他人の取り込み受領記録を参照できない
    @Test
    void keepsAdmittedContentAndReceiptsAfterSourceRevocationAndProviderRestart() throws Exception {
        var provider = sourceProvider();
        var command = new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "1"), manifest.target());
        var imported = service.importSource("tenant", "operator", "workspace", "source", command);
        assertThat(imported.source().sourceDigest()).isEqualTo(DigestUtils.sha256Hex("source-1"));
        assertThat(imported.pin().packageDigest()).isEqualTo(DigestUtils.sha256Hex(bytes));
        var frozen = service.authorizeSelection("tenant", "operator", "workspace", List.of(imported.pin()));
        org.mockito.Mockito.doThrow(new ManagedExtensionSource.Failure(ManagedExtensionSource.Failure.Reason.NOT_FOUND, null)).when(provider).resolve(any(), any());
        assertThat(service.list("tenant", "reader", "workspace").extensions()).isEmpty();
        assertThatThrownBy(() -> service.get("tenant", "reader", "workspace", imported.pin().extensionId(), 1, imported.pin().packageDigest()))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(404));
        assertThatThrownBy(() -> service.archive("tenant", "reader", "workspace", imported.pin().extensionId(), 1, imported.pin().packageDigest()))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> service.settings("tenant", "reader", "workspace", imported.pin().extensionId())).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> service.saveSettings("tenant", "operator", "workspace", imported.pin().extensionId(), "settings", new SettingsCommand(0, Map.of())))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> service.authorizeSelection("tenant", "operator", "workspace", List.of(imported.pin())))
                .isInstanceOf(ManagedAgentException.class);
        service.requireSelection("tenant", "operator", "workspace", List.of(imported.pin()), frozen);
        assertThatThrownBy(() -> service.requireSelection("tenant", "operator", "workspace", List.of(imported.pin())))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_selection_changed"));
        service = service();
        assertThat(service.importSource("tenant", "operator", "workspace", "source", command)).isEqualTo(imported);
        assertThat(service.lookupSourceImport("tenant", "operator", "workspace", "source")).isEqualTo(imported);
        try (var restored = service.resolvePin("tenant", "workspace", imported.pin())) {
            assertThat(Files.readAllBytes(restored.archive())).isEqualTo(bytes);
            assertThat(restored.descriptor().source()).isEqualTo(imported.source());
        }
        assertThatThrownBy(() -> service.publish("tenant", "operator", "workspace", imported.pin().extensionId(), imported.pin().packageDigest(),
                "binary-overwrite", manifest, new ByteArrayInputStream(bytes)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_source_conflict"));
        assertThatThrownBy(() -> service.lookupSourceImport("tenant", "reader", "workspace", "source")).isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】単体 Skill（StandaloneSkill）の説明文は UTF-8 で 4096 バイトまで。
    // 「界」は UTF-8 で 3 バイトなので 1365 文字 + 'x' = 4096 バイトは OK、1366 文字 = 4098 バイトは超過で例外。
    // Java の String.length() は UTF-16 単位なので、文字数ではなくバイト数で制限していることの確認。
    @Test
    void compiledSkillMetadataUsesHostedUtf8Limits() {
        assertThat(new StandaloneSkill("review:review", "界".repeat(1365) + "x", true, 4300).description()).hasSize(1366);
        assertThatThrownBy(() -> new StandaloneSkill("review:review", "界".repeat(1366), true, 4300))
                .isInstanceOf(IllegalArgumentException.class);
    }

    // 【補足】Skill のメタデータ（StandaloneSkill）がピン（リビジョン + digest）単位で正確に保存・参照されることと、
    // 既定 Skill ピン（defaultSkillPins）の選び方を検証する。手順:
    //   1. 同じ Skill の rev1 / rev2 を取り込む → 同じ拡張 ID でリビジョンが増え、各ピンの説明文はそれぞれ source-1 / source-2
    //   2. カタログが ref rev"1" を既定として示すと、defaultSkillPins はそのソースリビジョンに対応する first を返す
    //   3. カタログが未取り込みの rev"0" を示し、かつ別キーで pending の公開予約がある状態でも、既定ピン解決は
    //      pending とは別の新しいリビジョンを作って返し、別アクターの解決も同じピンになる（結果が安定）
    //   4. 既定ピン用に作られたパッケージはカタログ一覧に出ない。明示的に取り込むと一覧に出る
    //   5. 別テナントや digest 違いのピンでは Skill メタデータを返さない
    @Test
    void compiledSkillMetadataFollowsTheExactPublishedPinAfterRestart() throws Exception {
        var provider = sourceProvider();
        var preparer = mock(HarnessConnector.class);
        when(preparer.supportsPackagePreparation()).thenReturn(true);
        when(preparer.preparePackage(anyMap(), any())).thenAnswer(call -> {
            InputStream stream = call.getArgument(1);
            byte[] content = stream.readAllBytes();
            String description = new String(content, StandardCharsets.UTF_8);
            return new HarnessConnector.PreparedPackage(Map.of("manifest", manifest, "packageDigest", DigestUtils.sha256Hex(content),
                    "standaloneSkill", new StandaloneSkill("complete:review", description, true, 4300)), new ByteArrayInputStream(content));
        });
        service.configurePreparation(preparer);
        var first = service.importSource("tenant", "operator", "workspace", "first", new SourceImport(
                new ManagedExtensionSource.Reference("business", "skill", "review", "1"), manifest.target())).pin();
        var second = service.importSource("tenant", "operator", "workspace", "second", new SourceImport(
                new ManagedExtensionSource.Reference("business", "skill", "review", "2"), manifest.target())).pin();
        var reloaded = repository();
        assertThat(second.extensionId()).isEqualTo(first.extensionId());
        assertThat(second.packageRevision()).isGreaterThan(first.packageRevision());
        assertThat(reloaded.standaloneSkill("tenant", "workspace", first)).isEqualTo(new StandaloneSkill("complete:review", "source-1", true, 4300));
        assertThat(reloaded.standaloneSkill("tenant", "workspace", second)).isEqualTo(new StandaloneSkill("complete:review", "source-2", true, 4300));
        var catalog = mock(ManagedSkillCatalogSource.class,
                org.mockito.AdditionalAnswers.delegatesTo(provider));
        var entry = new ManagedSkillCatalogSource.Entry(
                new ManagedExtensionSource.Reference("business", "skill", "review", "1"), manifest.target(), "review", "Review", true);
        org.mockito.Mockito.doReturn(List.of(entry)).when(catalog).catalog(any());
        service.configureSources(List.of(catalog));
        when(workspaces.accessOf("tenant", "peer", "workspace")).thenReturn(WorkspaceAccess.OPERATOR);
        properties.getExtensions().setAllowedActors(List.of("operator", "peer"));
        assertThat(service.defaultSkillPins("tenant", "peer", "workspace", "old-default")).containsExactly(first);
        var unseen = new ManagedExtensionSource.Reference("business", "skill", "review", "0");
        org.mockito.Mockito.doReturn(List.of(new ManagedSkillCatalogSource.Entry(
                unseen, manifest.target(), "review", "Review", true))).when(catalog).catalog(any());
        var command = new SourceImport(unseen, manifest.target());
        String requestDigest = DigestUtils.sha256Hex(json.writeValueAsBytes(command));
        String sourceDigest = DigestUtils.sha256Hex("source-0");
        var pending = reloaded.preparePublish("tenant", "operator", "workspace", second.extensionId(), second.extensionId(),
                sourceDigest, "explicit-pending", requestDigest, json.writeValueAsString(manifest),
                new com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SourceOrigin(unseen, sourceDigest, requestDigest),
                new StandaloneSkill("complete:review", "source-0", true, 4300), false, write -> {});
        assertThat(pending.state()).isEqualTo("pending");
        var older = service.defaultSkillPins("tenant", "peer", "workspace", "unseen-default").getFirst();
        assertThat(older.packageRevision()).isNotEqualTo(pending.revision());
        assertThat(service.defaultSkillPins("tenant", "operator", "workspace", "same-default")).containsExactly(older);
        assertThat(reloaded.list("tenant", "workspace")).extracting(p -> p.pin()).containsExactly(second);
        assertThat(reloaded.get("tenant", "workspace", older).source().reference()).isEqualTo(unseen);
        var explicit = service.importSource("tenant", "operator", "workspace", "explicit-older",
                new SourceImport(unseen, manifest.target())).pin();
        assertThat(reloaded.list("tenant", "workspace")).extracting(p -> p.pin()).containsExactly(explicit);
        assertThat(reloaded.standaloneSkill("another-tenant", "workspace", first)).isNull();
        assertThat(reloaded.standaloneSkill("tenant", "workspace", new Pin(
                first.extensionId(), first.packageRevision(), second.packageDigest(), null))).isNull();
    }

    // 【補足】取り込み元が一時的に使えない場合でも「取り込みの意図」を先に記録しておくこと、および不整合の検出を検証する。
    //   1. provider.open が失敗 → 503 extension_source_unavailable。ただし受領記録は pending で残り、参照（reference）を保持
    //   2. 同じキーで target を変えると idempotency_conflict
    //   3. ソースが回復したら同じキーで完了でき、別リビジョンは同じ拡張 ID の rev2 になる
    //   4. 同じソースリビジョンなのに中身が変わった（drift）→ extension_source_conflict（ソースの改ざん・差し替え検出）
    //   5. 保存済みの source_json が壊れていればピン解決も失敗する
    @Test
    void retainsIntentBeforeSourceFailureAndRejectsChangedKeysAndRevisionBytes() throws Exception {
        var provider = sourceProvider();
        var reference = new ManagedExtensionSource.Reference("business", "extension", "suite_1", "1");
        var command = new SourceImport(reference, manifest.target());
        org.mockito.Mockito.doThrow(new IOException("OSS unavailable")).when(provider).open(any(), any());
        assertThatThrownBy(() -> service.importSource("tenant", "operator", "workspace", "source", command))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("extension_source_unavailable");
                });
        var pending = service.lookupSourceImport("tenant", "operator", "workspace", "source");
        assertThat(pending.state()).isEqualTo("pending");
        assertThat(pending.pin()).isNull();
        assertThat(pending.reference()).isEqualTo(reference);
        assertThatThrownBy(() -> service.importSource("tenant", "operator", "workspace", "source",
                new SourceImport(reference, new Target("darwin", "any"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        org.mockito.Mockito.doAnswer(call -> new ByteArrayInputStream("source-1".getBytes(StandardCharsets.UTF_8))).when(provider).open(any(), any());
        var first = service.importSource("tenant", "operator", "workspace", "source", command);
        var second = service.importSource("tenant", "operator", "workspace", "v2",
                new SourceImport(new ManagedExtensionSource.Reference("business", "extension", "suite_1", "2"), manifest.target()));
        assertThat(second.pin().extensionId()).isEqualTo(first.pin().extensionId());
        assertThat(second.pin().packageRevision()).isEqualTo(2);
        org.mockito.Mockito.doAnswer(call -> new ByteArrayInputStream("different".getBytes(StandardCharsets.UTF_8))).when(provider).open(any(), any());
        assertThatThrownBy(() -> service.importSource("tenant", "operator", "workspace", "drift", command))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_source_conflict"));
        jdbc.update("UPDATE ma_extension_package SET source_json = 'null'");
        assertThatThrownBy(() -> service.resolvePin("tenant", "workspace", first.pin())).isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】同じキーの取り込みを 2 スレッドから同時に実行しても、受領記録・パッケージはそれぞれ 1 件だけ作られ、
    // 両方が同じ結果を受け取ることを検証する（DB レベルでの予約により重複公開を防ぐ）。
    // また sourceProvider() 内のアサーションで、外部ソース呼び出しが SQL トランザクション外で行われることも確認している
    // （遅い外部呼び出し中に DB ロックやコネクションを握り続けないため）。
    @Test
    void concurrentImportsReserveOnePublicationAndNeverCallBusinessInSqlTransaction() throws Exception {
        sourceProvider();
        var command = new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "1"), manifest.target());
        try (var executor = java.util.concurrent.Executors.newFixedThreadPool(2)) {
            var left = executor.submit(() -> service.importSource("tenant", "operator", "workspace", "source", command));
            var right = executor.submit(() -> service.importSource("tenant", "operator", "workspace", "source", command));
            assertThat(left.get(15, java.util.concurrent.TimeUnit.SECONDS)).isEqualTo(right.get(15, java.util.concurrent.TimeUnit.SECONDS));
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_source_import", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isEqualTo(1);
    }

    // 【補足】プロバイダーが解決結果として「要求と異なるリソース」（hijacked-resource）を返した場合は、
    // 公開前に 409 extension_source_invalid で拒否し、パッケージ行を作らないことを検証する。
    @Test
    void rejectsProviderReferenceDriftBeforePublishingTheImport() throws Exception {
        var provider = sourceProvider();
        var command = new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "1"), manifest.target());
        org.mockito.Mockito.doAnswer(call -> new ManagedExtensionSource.Resolved(
                new ManagedExtensionSource.Reference("business", "skill", "hijacked-resource", "1"), "private/object", null))
                .when(provider).resolve(any(), any());
        assertThatThrownBy(() -> service.importSource("tenant", "operator", "workspace", "source", command))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("extension_source_invalid");
                });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isZero();
    }

    // 【補足】テスト用の取り込み元プロバイダー "business" を登録して返すヘルパー。
    //   - resolve / open は「SQL トランザクション外で呼ばれていること」をその場でアサートする
    //   - open はリビジョンに応じて "source-<rev>" という内容を返す（内容の digest でソースの同一性を判定するため）
    //   - パッケージ準備（preparePackage）用のハーネスモックも登録し、常に固定の manifest とアーカイブ bytes を返す
    private ManagedExtensionSource sourceProvider() throws Exception {
        var provider = mock(ManagedExtensionSource.class);
        when(provider.id()).thenReturn("business");
        when(provider.resolve(any(), any())).thenAnswer(call -> {
            assertThat(org.springframework.transaction.support.TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            ManagedExtensionSource.Context context = call.getArgument(0);
            assertThat(context.tenantId()).isEqualTo("tenant");
            assertThat(context.workspaceId()).isEqualTo("workspace");
            return new ManagedExtensionSource.Resolved(call.getArgument(1), "private/object", null);
        });
        when(provider.open(any(), any())).thenAnswer(call -> {
            assertThat(org.springframework.transaction.support.TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            ManagedExtensionSource.Resolved selected = call.getArgument(1);
            return new ByteArrayInputStream(("source-" + selected.reference().revision()).getBytes(StandardCharsets.UTF_8));
        });
        service.configureSources(List.of(provider));
        var harness = mock(HarnessConnector.class);
        when(harness.supportsPackagePreparation()).thenReturn(true);
        when(harness.preparePackage(anyMap(), any())).thenAnswer(call -> new HarnessConnector.PreparedPackage(
                Map.of("manifest", json.convertValue(manifest, Map.class), "packageDigest", DigestUtils.sha256Hex(bytes)), new ByteArrayInputStream(bytes)));
        service.configurePreparation(harness);
        return provider;
    }

    // 【補足】セッションなしで Skill アーカイブを importPackage でき、その受領記録を lookup で参照できることを検証する。
    // 同じキーの再送は同じ結果でパッケージは 1 件のまま、ma_session には行が作られない（セッション不要）。
    // operator は公開可（canPublish=true）、reader は不可で、reader からの受領記録 lookup は 404。
    @Test
    void importsWithoutSessionAndLooksUpTheSameDurableReceipt() throws Exception {
        var harness = mock(HarnessConnector.class);
        when(harness.supportsPackagePreparation()).thenReturn(true);
        String digest = DigestUtils.sha256Hex(bytes);
        var skill = new StandaloneSkill("complete:review", "Uploaded Skill", false, 4300);
        when(harness.preparePackage(anyMap(), any())).thenAnswer(call -> new HarnessConnector.PreparedPackage(
                Map.of("manifest", json.convertValue(manifest, Map.class), "packageDigest", digest, "standaloneSkill", skill),
                new ByteArrayInputStream(bytes)));
        service.configurePreparation(harness);
        String metadata = "{\"sourceKind\":\"skill\",\"target\":{\"platform\":\"linux\",\"arch\":\"any\"},"
                + "\"sourceDigest\":\"" + digest + "\",\"compilerVersion\":1}";
        var imported = service.importPackage("tenant", "operator", "workspace", null, "install", metadata,
                new ByteArrayInputStream(bytes), bytes.length);
        var pin = new Pin(imported.extensionId(), imported.revision(), imported.packageDigest(), null);
        assertThat(repository().standaloneSkill("tenant", "workspace", pin)).isEqualTo(skill);
        assertThat(service.lookup("tenant", "operator", "workspace", "publish", "install")).isEqualTo(imported);
        assertThat(service.importPackage("tenant", "operator", "workspace", null, "install", metadata,
                new ByteArrayInputStream(bytes), bytes.length)).isEqualTo(imported);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session", Integer.class)).isZero();
        assertThat(service.list("tenant", "operator", "workspace").selfService().canPublish()).isTrue();
        assertThat(service.list("tenant", "reader", "workspace").selfService().canPublish()).isFalse();
        assertThatThrownBy(() -> service.lookup("tenant", "reader", "workspace", "publish", "install"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(404));
    }

    // 【補足】取り込みメタデータの検証: sourceKind が null、または利用者が指定してはいけない actorKey を偽装して含めた
    // メタデータは拒否する。権限のない reader の importPackage は 403 で、入力ストリームを 1 バイトも読まない
    // （拒否する要求の本体を無駄に受信・保存しない）ことを available() で確認する。
    @Test
    void rejectsUntrustedImportMetadataAndDoesNotConsumeDeniedInput() {
        assertThatThrownBy(() -> service.decodeImportMetadata("{\"sourceKind\":null}"))
                .isInstanceOf(ManagedAgentException.class);
        String metadata = "{\"sourceKind\":\"skill\",\"target\":{\"platform\":\"linux\",\"arch\":\"any\"},"
                + "\"sourceDigest\":\"" + "a".repeat(64) + "\",\"compilerVersion\":1,\"actorKey\":\"forged\"}";
        assertThatThrownBy(() -> service.decodeImportMetadata(metadata)).isInstanceOf(ManagedAgentException.class);
        var input = new ByteArrayInputStream(bytes);
        assertThatThrownBy(() -> service.importPackage("tenant", "reader", "workspace", null, "install", metadata,
                input, bytes.length)).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(403));
        assertThat(input.available()).isEqualTo(bytes.length);
    }

    // 【補足】設定保存（saveSettings）は、存在する ID・存在しない ID のどちらでも、まず書き込み権限を確認して 403 を返すこと。
    // 権限確認より先に設定の検索や取り込み元への問い合わせを行わない（verifyNoInteractions）ことで、
    // 権限のない利用者に「その拡張が存在するか」を推測させない（情報漏えい防止）。
    @Test
    void requiresWritePermissionBeforeLookingUpSettingsOrConsultingSource() throws Exception {
        var provider = sourceProvider();
        var imported = service.importSource("tenant", "operator", "workspace", "source",
                new SourceImport(new ManagedExtensionSource.Reference("business", "skill", "skill_1", "1"), manifest.target()));
        clearInvocations(provider);
        var command = new SettingsCommand(0, Map.of());
        for (String extensionId : List.of(imported.pin().extensionId(), "ext_11111111-1111-4111-8111-111111111111")) {
            assertThatThrownBy(() -> service.saveSettings("tenant", "reader", "workspace", extensionId, "settings", command))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(403);
                        assertThat(error.getCode()).isEqualTo("extension_management_forbidden");
                    });
        }
        verifyNoInteractions(provider);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_settings", Integer.class)).isZero();
    }

    // 【補足】アーカイブと設定値がコントロールプレーン再起動後も保持されること、設定値が暗号化されていることを検証する。
    //   - 同じキー・同じ内容の saveSettings は同じ結果、値を変えると idempotency_conflict
    //   - DB の encrypted_values に平文（private-value）が含まれない
    //   - 再起動後の resolvePin でアーカイブと復号済み設定値が得られるが、toString() には秘密値を出さない（ログ漏えい防止）
    //   - settings（閲覧 API）はキー名のみ返し値は返さない
    @Test
    void keepsFullArchiveAndEncryptedSettingsAcrossControlPlaneRestart() throws Exception {
        String digest = DigestUtils.sha256Hex(bytes);
        var publication = service.publish("tenant", "operator", "workspace", null, digest,
                "create", manifest, new ByteArrayInputStream(bytes));
        assertThat(publication.state()).isEqualTo("settled");
        var configured = service.saveSettings("tenant", "operator", "workspace", publication.extensionId(), "settings",
                new SettingsCommand(0, Map.of("API_KEY", "private-value", "REGION", "test")));
        assertThat(configured.revision()).isEqualTo(1);
        assertThat(service.saveSettings("tenant", "operator", "workspace", publication.extensionId(), "settings",
                new SettingsCommand(0, Map.of("API_KEY", "private-value", "REGION", "test")))).isEqualTo(configured);
        assertThatThrownBy(() -> service.saveSettings("tenant", "operator", "workspace", publication.extensionId(), "settings",
                new SettingsCommand(0, Map.of("API_KEY", "changed-value", "REGION", "test"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        assertThat(jdbc.queryForObject("SELECT encrypted_values FROM ma_extension_settings", String.class))
                .doesNotContain("private-value");
        service = service();
        var pin = new Pin(publication.extensionId(), 1, digest, 1L);
        try (var restored = service.resolvePin("tenant", "workspace", pin)) {
            assertThat(Files.readAllBytes(restored.archive())).isEqualTo(bytes);
            assertThat(restored.settings()).containsEntry("API_KEY", "private-value");
            assertThat(restored.toString()).doesNotContain("private-value");
        }
        assertThat(json.writeValueAsString(service.settings("tenant", "reader", "workspace", publication.extensionId())))
                .contains("API_KEY").doesNotContain("private-value");
        assertThat(service.list("tenant", "reader", "workspace").extensions()).hasSize(1);
    }

    // 【補足】再起動後に暗号鍵（secrets Bean）が使えない場合を、「設定が存在しない」場合と区別することを検証する。
    //   - 鍵がない状態で設定付きピン（設定リビジョン 1）を解決・保存すると 409 extension_settings_unavailable
    //     （黙って空の設定で動かすと、API キー無しで拡張が誤動作するため）
    //   - 存在しない設定リビジョン 2 のピンは 404 extension_package_not_found
    //   - 設定リビジョン指定なし（null）のピンは、設定なしとして解決できる
    @Test
    void distinguishesUnavailableEncryptionFromMissingSettingsAfterRestart() throws Exception {
        String digest = DigestUtils.sha256Hex(bytes);
        var publication = service.publish("tenant", "operator", "workspace", null, digest,
                "create", manifest, new ByteArrayInputStream(bytes));
        var command = new SettingsCommand(0, Map.of("API_KEY", "private-value"));
        service.saveSettings("tenant", "operator", "workspace", publication.extensionId(), "settings", command);
        beans.destroySingleton("secrets");
        service = service();
        var pin = new Pin(publication.extensionId(), 1, digest, 1L);
        assertThatThrownBy(() -> service.resolvePin("tenant", "workspace", pin))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("extension_settings_unavailable");
                });
        assertThatThrownBy(() -> service.saveSettings("tenant", "operator", "workspace",
                publication.extensionId(), "settings", command))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("extension_settings_unavailable");
                });
        assertThatThrownBy(() -> service.resolvePin("tenant", "workspace",
                new Pin(publication.extensionId(), 1, digest, 2L)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(404);
                    assertThat(error.getCode()).isEqualTo("extension_package_not_found");
                });
        try (var restored = service.resolvePin("tenant", "workspace", new Pin(publication.extensionId(), 1, digest, null))) {
            assertThat(restored.settings()).isEmpty();
        }
    }

    // 【補足】アップロード中断からの再開を検証する。
    //   1. 読み込みで IOException を投げるストリームで publish → 503。操作は pending で残り、一覧には出ない
    //   2. 同じキーで正しいデータを再送すると、予約済みの同じ拡張 ID・リビジョン 1 で完了する
    //   3. 完了後の再送は本体が空でも同じ結果を返す（もう本体を読まない）
    //   4. 同じキーで digest を変えると idempotency_conflict
    @Test
    void reservesOneStableIdentityAndRevisionAndResumesInterruptedUpload() throws Exception {
        String digest = DigestUtils.sha256Hex(bytes);
        InputStream interrupted = new InputStream() {
            @Override public int read() throws IOException { throw new IOException("interrupted"); }
        };
        assertThatThrownBy(() -> service.publish("tenant", "operator", "workspace", null, digest,
                "create", manifest, interrupted)).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("extension_package_unavailable");
                });
        assertThat(jdbc.queryForObject("SELECT state FROM ma_extension_operation", String.class)).isEqualTo("pending");
        assertThat(service.list("tenant", "reader", "workspace").extensions()).isEmpty();
        var resumed = service.publish("tenant", "operator", "workspace", null, digest,
                "create", manifest, new ByteArrayInputStream(bytes));
        assertThat(resumed.revision()).isEqualTo(1);
        assertThat(service.publish("tenant", "operator", "workspace", null, digest,
                "create", manifest, InputStream.nullInputStream())).isEqualTo(resumed);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package", Integer.class)).isEqualTo(1);
        assertThatThrownBy(() -> service.publish("tenant", "operator", "workspace", null, "a".repeat(64),
                "create", manifest, new ByteArrayInputStream(bytes))).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
    }

    // 【補足】publish には「ワークスペースの operator 権限」に加えて「デプロイ許可アクター（allowedActors）に含まれること」が必要。
    // reader は拒否され、ストリームは読まれない。allowedActors を空にすると operator でも拒否され、操作記録も作られない。
    // アクセス権のない他テナントの一覧も拒否される。
    @Test
    void requiresDeploymentPermissionInAdditionToOperatorAndDoesNotConsumeDeniedUpload() {
        var stream = new ByteArrayInputStream(bytes);
        assertThatThrownBy(() -> service.publish("tenant", "reader", "workspace", null, DigestUtils.sha256Hex(bytes),
                "create", manifest, stream)).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("extension_management_forbidden"));
        assertThat(stream.available()).isEqualTo(bytes.length);
        properties.getExtensions().setAllowedActors(List.of());
        assertThatThrownBy(() -> service.publish("tenant", "operator", "workspace", null, DigestUtils.sha256Hex(bytes),
                "create", manifest, stream)).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_operation", Integer.class)).isZero();
        assertThatThrownBy(() -> service.list("other-tenant", "operator", "workspace")).isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】3 種類の不整合検出を検証する:
    //   1. 古い期待リビジョン（0）で別キーの設定保存 → extension_settings_revision_conflict（楽観的排他制御）
    //   2. 他テナントからのピン解決は失敗（スコープ分離）
    //   3. 保存ディレクトリ上のアーカイブを書き換える（改ざん）と、digest 検証で extension_package_unavailable
    @Test
    void rejectsSettingsRevisionConflictsCrossScopePinsAndArchiveDrift() throws Exception {
        String digest = DigestUtils.sha256Hex(bytes);
        var published = service.publish("tenant", "operator", "workspace", null, digest,
                "create", manifest, new ByteArrayInputStream(bytes));
        service.saveSettings("tenant", "operator", "workspace", published.extensionId(), "settings",
                new SettingsCommand(0, Map.of("API_KEY", "secret")));
        assertThatThrownBy(() -> service.saveSettings("tenant", "operator", "workspace", published.extensionId(), "stale",
                new SettingsCommand(0, Map.of("API_KEY", "next"))))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("extension_settings_revision_conflict"));
        var pin = new Pin(published.extensionId(), 1, digest, 1L);
        assertThatThrownBy(() -> service.resolvePin("other-tenant", "workspace", pin)).isInstanceOf(ManagedAgentException.class);
        var restored = service.resolvePin("tenant", "workspace", pin);
        restored.close();
        Files.writeString(directory.resolve(com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key("tenant", "workspace"))
                .resolve(digest + ".tar.gz"), "changed archive");
        assertThatThrownBy(() -> service.resolvePin("tenant", "workspace", pin)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("extension_package_unavailable"));
    }

    // 【補足】マニフェスト（Base64URL エンコードされた JSON）のデコードと検証。
    // schemaVersion と compilerVersion の不一致、未対応プラットフォーム（windows/x64）は拒否する。
    // 検証はホスト環境（実行中の OS など）を参照せず宣言内容だけで行う。SettingsCommand の toString() に秘密値が出ないことも確認。
    @Test
    void validatesManifestWithoutResolvingHostEnvironment() throws Exception {
        String encoded = Base64.getUrlEncoder().withoutPadding().encodeToString(json.writeValueAsBytes(manifest));
        assertThat(service.decodeManifest(encoded)).isEqualTo(manifest);
        var mixedVersion = new Manifest(1, 2, "mixed", "1.0.0", new Target("linux", "any"), List.of("mcp"));
        assertThatThrownBy(() -> service.decodeManifest(Base64.getUrlEncoder().withoutPadding().encodeToString(json.writeValueAsBytes(mixedVersion))))
                .isInstanceOf(ManagedAgentException.class);
        String invalid = Base64.getUrlEncoder().withoutPadding().encodeToString(json.writeValueAsBytes(Map.of(
                "schemaVersion", 1, "compilerVersion", 1, "name", "complete", "version", "1.0",
                "target", Map.of("platform", "windows", "arch", "x64"), "components", List.of("skills"))));
        assertThatThrownBy(() -> service.decodeManifest(invalid)).isInstanceOf(ManagedAgentException.class);
        assertThat(new SettingsCommand(0, Map.of("API_KEY", "private-value")).toString()).doesNotContain("private-value");
    }

    // 【補足】DB に直接パッケージ行を挿入するヘルパー（アーカイブ実体は作らない）。カタログ検索系テストの前提データ作成用。
    private Pin insertPackage(String tenant, String workspace, String id, long revision, String state, boolean listed) throws Exception {
        String digest = DigestUtils.sha256Hex(ManagedSchemaKeys.key(tenant, workspace, id, Long.toString(revision)));
        var version = new Manifest(1, 1, manifest.name(), Long.toString(revision), manifest.target(), manifest.components());
        jdbc.update("INSERT INTO ma_extension_package (tenant_id, workspace_id, extension_id, package_revision,"
                        + " package_digest, manifest_json, byte_length, state, is_catalog_listed, gmt_create) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)", tenant, workspace,
                id, revision, digest, json.writeValueAsString(version), bytes.length, state, listed);
        return new Pin(id, revision, digest, null);
    }

    // 【補足】サービス / リポジトリを新しく作る。テスト中に再度呼ぶことで「コントロールプレーンの再起動」（メモリ上の状態を捨てて DB から読み直す）を再現する。
    private ManagedExtensionPackageService service() {
        return new ManagedExtensionPackageService(repository(), workspaces, properties, archives, json);
    }

    private JdbcExtensionPackageRepository repository() {
        return new JdbcExtensionPackageRepository(jdbc, manager, json, beans.getBeanProvider(SecretProtector.class));
    }
}
