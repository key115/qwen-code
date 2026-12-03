package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.time.Clock;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: ローカルディレクトリの取り込み（local directory import）で作ったワークスペースを、
// 互いに独立した複数の「カタログ」（= 別々の DB と状態ディレクトリを持つサーバーインスタンス。ここではテナント名で区別）が
// 同じプロジェクトディレクトリを共有して使えることを検証する。
// ポイントは「登録マーカー（.qwen-managed-storage.json）」の置き場所:
// - 共有ディレクトリ側には書かず、各カタログの状態ディレクトリ（runtime/imported-projects/<storage>/）に私的に保存する。
// - 共有ディレクトリに他者のマーカーがあっても変更しない。ユーザーのファイルにも触れない。
// また、共有ディレクトリでは排他的な保守操作（フェンス・移行・巻き戻し等）を拒否することも確認する。
// SharedLocalProjectsMySqlIT が dataSource() を差し替えて MySQL で再実行する。
class SharedLocalProjectsTest {
    @TempDir
    Path temp;

    // 【補足】呼ばれるたびに新しい H2 DB を返す（カタログごとに独立した DB にするため）。
    protected DataSource dataSource() {
        return new DriverManagerDataSource("jdbc:h2:mem:shared-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    // 【補足】名前ごとに独立したホームディレクトリ・DB・設定・ストレージガード・ワークスペース作成ストアを持つカタログを作る。
    // ストレージの実体識別（inode に相当する fileKey）は実際のファイル属性から読むので、ディレクトリの差し替えを検出できる。
    private Catalog catalog(String name) throws Exception {
        Path home = Files.createDirectory(temp.resolve(name)).toRealPath();
        var properties = new ManagedAgentProperties();
        var broker = properties.getRuntimeBroker();
        broker.setVerifiedWorkspaceRecoveryEnabled(true);
        broker.setLocalDirectoryImportEnabled(true);
        broker.setStateDirectory(Files.createDirectory(home.resolve("runtime")).toString());
        broker.setWorkspaceCreationRoot(Files.createDirectory(home.resolve("workspaces")).toString());
        DataSource source = dataSource();
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        var guard = new WorkspaceStorageGuard(jdbc, manager, properties,
                path -> new StorageIdentityReader.Identity(path.toString(), "test-host", "device",
                        Files.readAttributes(path, BasicFileAttributes.class).fileKey().toString(), "birth"));
        var store = new WorkspaceCreationStore(jdbc, manager, guard, new JdbcManagedWorkspaceRegistry(jdbc),
                properties, new ObjectMapper(), Clock.systemUTC());
        return new Catalog(name, jdbc, manager, properties, guard, store);
    }

    // 【補足】projects/project に .git ディレクトリとユーザーファイル kept.txt を持つプロジェクトを作る。
    private Path project() throws Exception {
        Path project = Files.createDirectories(temp.resolve("projects/project")).toRealPath();
        Files.createDirectory(project.resolve(".git"));
        Files.writeString(project.resolve("kept.txt"), "user content\n");
        return project;
    }

    // 【補足】record は Java 16+ の不変データクラス（フィールド・コンストラクタ・equals などを自動生成）。
    // add: プロジェクトを取り込んでワークスペースを作る（冪等キー "import"）。storage: そのストレージ ID。
    // binding: ガード検証用のコンテキスト紐付け。marker: このカタログ専用の登録マーカーファイルのパス。
    private record Catalog(String tenant, JdbcTemplate jdbc, DataSourceTransactionManager manager,
            ManagedAgentProperties properties, WorkspaceStorageGuard guard, WorkspaceCreationStore store) {
        JdbcManagedWorkspaceRegistry.WorkspaceSummary add(Path project) {
            return store.create(tenant, "actor", "Project", "import", null, null, project.toString());
        }

        String storage(JdbcManagedWorkspaceRegistry.WorkspaceSummary workspace) {
            return jdbc.queryForObject("SELECT storage_id FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?",
                    String.class, tenant, workspace.workspaceId());
        }

        ContextBinding binding(JdbcManagedWorkspaceRegistry.WorkspaceSummary workspace) {
            return new ContextBinding(tenant, workspace.workspaceId(), 1, storage(workspace),
                    workspace.defaultCwdRelative(), "config", 1);
        }

        Path marker(JdbcManagedWorkspaceRegistry.WorkspaceSummary workspace) {
            return Path.of(properties.getRuntimeBroker().getStateDirectory()).resolve("imported-projects")
                    .resolve(storage(workspace)).resolve(".qwen-managed-storage.json");
        }
    }

    // 【補足】2 つのカタログが同じプロジェクトを取り込み、両方ともセッション作成可能・検証成功・ファイルルートは
    // プロジェクトの親ディレクトリになること。同じ取り込みの再実行は同じ結果（冪等）。共有ディレクトリにある他者のマーカーと
    // ユーザーファイルは変更されず、マーカーはそれぞれのカタログに別々に存在することを確認する。
    @Test
    void independentCatalogsShareProjectWithoutChangingForeignMarker() throws Exception {
        Path project = project();
        Path foreign = project.getParent().resolve(".qwen-managed-storage.json");
        Files.writeString(foreign, "foreign registration\n");
        Catalog first = catalog("first");
        Catalog second = catalog("second");
        var a = first.add(project);
        var b = second.add(project);
        assertThat(a.canCreateSession()).isTrue();
        assertThat(b.canCreateSession()).isTrue();
        first.guard().verify(first.binding(a));
        second.guard().verify(second.binding(b));
        assertThat(first.guard().fileRoot(first.binding(a)).get("root")).isEqualTo(project.getParent().toString());
        assertThat(second.guard().fileRoot(second.binding(b)).get("root")).isEqualTo(project.getParent().toString());
        assertThat(first.add(project)).isEqualTo(a);
        assertThat(second.add(project)).isEqualTo(b);
        assertThat(Files.readString(foreign)).isEqualTo("foreign registration\n");
        assertThat(Files.readString(project.resolve("kept.txt"))).isEqualTo("user content\n");
        assertThat(first.marker(a)).isNotEqualTo(second.marker(b));
        assertThat(Files.exists(first.marker(a))).isTrue();
        assertThat(Files.exists(second.marker(b))).isTrue();
    }

    // 【補足】一方のカタログの私的マーカーを削除するとそのカタログの検証だけが失敗し（再取り込みしても勝手に作り直さない）、
    // もう一方は影響を受けない。マーカーの内容を壊した場合も検証失敗になる。共有ディレクトリにマーカーが作られないことも確認する。
    @Test
    void privateMetadataLossBlocksOnlyItsOwnCatalog() throws Exception {
        Path project = project();
        Catalog first = catalog("first");
        Catalog second = catalog("second");
        var a = first.add(project);
        var b = second.add(project);
        Files.delete(first.marker(a));
        assertThatThrownBy(() -> first.guard().verify(first.binding(a))).isInstanceOf(RuntimeBrokerException.class);
        assertThat(first.add(project)).isEqualTo(a);
        assertThat(Files.exists(first.marker(a))).isFalse();
        second.guard().verify(second.binding(b));
        Files.writeString(second.marker(b), "{}");
        assertThatThrownBy(() -> second.guard().verify(second.binding(b))).isInstanceOf(RuntimeBrokerException.class);
        assertThat(Files.exists(project.getParent().resolve(".qwen-managed-storage.json"))).isFalse();
    }

    // 【補足】私的マーカーが無事でも、元のディレクトリを別の同名ディレクトリに差し替えた（実体の識別子が変わった）場合は
    // 検証が失敗することを確認する（パス名だけで同一とみなさない）。
    @Test
    void sourceReplacementIsStillRefusedWithIntactPrivateMetadata() throws Exception {
        Path project = project();
        Catalog catalog = catalog("first");
        var imported = catalog.add(project);
        Files.move(project.getParent(), temp.resolve("saved-projects"));
        Files.createDirectories(project);
        assertThat(Files.exists(catalog.marker(imported))).isTrue();
        assertThatThrownBy(() -> catalog.guard().verify(catalog.binding(imported))).isInstanceOf(RuntimeBrokerException.class);
    }

    // 【補足】共有ディレクトリに対する排他的な保守操作（フェンス、元に戻す、復旧登録、移行元取得、移行マーカー公開、移行の昇格、
    // 実行の巻き戻し開始）はすべて workspace_shared_directory エラーで拒否され、しかも拒否の前に状態を変えていない
    // （mount_state は READY のまま、ma_operation は 0 件、ユーザーファイルも無傷）ことを確認する。
    // 他のカタログが使っている共有ディレクトリを一方的に凍結・移動させないため。
    @Test
    void sharedRootRejectsExclusiveMaintenanceBeforeChangingState() throws Exception {
        Path project = project();
        Catalog catalog = catalog("first");
        var imported = catalog.add(project);
        String storage = catalog.storage(imported);
        String operation = UUID.randomUUID().toString();
        var registration = new WorkspaceStorageGuard.RecoveryRegistration(catalog.tenant(), storage,
                operation, 1, operation, project.getParent().toString(), "host", "device", "inode", "birth");
        List<Runnable> exclusive = List.of(
                () -> catalog.guard().fence(catalog.tenant(), storage, 1, operation),
                () -> catalog.guard().restoreOriginal(catalog.tenant(), storage, 1, operation),
                () -> catalog.guard().recoveryRegistration(catalog.tenant(), storage, 1, operation),
                () -> catalog.guard().verifyCapturedRegistration(registration),
                () -> catalog.guard().migrationSource(catalog.tenant(), storage, 1, operation),
                () -> catalog.guard().publishMigrationMarker(project.getParent(), new byte[0], registration, operation),
                () -> catalog.guard().promoteMigration(registration, catalog.guard().identity(project.getParent()), operation, operation),
                () -> com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(catalog.jdbc(), catalog.manager(), catalog.guard()))
                        .beginRewind(catalog.binding(imported), mock(RuntimeSessionRecord.class)));
        for (Runnable action : exclusive) {
            assertThatThrownBy(action::run).isInstanceOfSatisfying(RuntimeBrokerException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_shared_directory"));
        }
        assertThat(catalog.jdbc().queryForObject("SELECT mount_state FROM ma_storage_owner", String.class)).isEqualTo("READY");
        assertThat(catalog.jdbc().queryForObject("SELECT COUNT(*) FROM ma_operation", Integer.class)).isZero();
        assertThat(Files.readString(project.resolve("kept.txt"))).isEqualTo("user content\n");
    }

    // 【補足】旧方式（共有ディレクトリ側にマーカーを書いていた頃）の取り込み受領証が残っている場合の互換性:
    // 1. 旧形式の受領証（PENDING + result_json）を直接作り、取り込みを再開すると旧方式のストレージ（"created-" 始まり）として完了する。
    // 2. そのとき共有ディレクトリにマーカーが作られ、後から別カタログが共有取り込みしても内容は変わらない。
    // 3. 旧カタログは引き続きそのマーカーで検証され、内容を壊すと検証失敗になる。
    @Test
    void legacyImportedReceiptKeepsItsOriginalMarkerContract() throws Exception {
        Path project = project();
        Catalog legacy = catalog("legacy");
        byte[] actor = ManagedWorkspaceRegistry.actorKey(legacy.tenant(), "actor");
        String scope = ManagedReceipts.actorScope(actor);
        String key = ManagedSchemaKeys.receiptKey(ReceiptNamespace.WORKSPACE_CREATE,
                legacy.tenant(), ReceiptScope.ACTOR, scope, "import");
        String digest = ManagedSchemaKeys.key("local-directory-import/1", "Project", project.toString());
        var details = new WorkspaceCreationRoots.Details("workspace-" + key, "created-" + key,
                "Project", UUID.randomUUID().toString(), null, null, "project", legacy.guard().identity(project.getParent()));
        String encoded = new ObjectMapper().writeValueAsString(details);
        new TransactionTemplate(legacy.manager()).executeWithoutResult(status -> {
            ManagedReceipts.insert(legacy.jdbc(), ReceiptNamespace.WORKSPACE_CREATE, legacy.tenant(),
                        ReceiptScope.ACTOR, scope, "import", digest, "CREATE_WORKSPACE", actor,
                        null, null, "PENDING", null, null, Clock.systemUTC().millis());
            legacy.jdbc().update("UPDATE ma_request_receipt SET result_json = ? WHERE receipt_key = ?", encoded, key);
        });
        var resumed = legacy.add(project);
        Path marker = project.getParent().resolve(".qwen-managed-storage.json");
        String original = Files.readString(marker);
        assertThat(legacy.storage(resumed)).startsWith("created-");
        var shared = catalog("shared");
        assertThat(shared.add(project).canCreateSession()).isTrue();
        assertThat(Files.readString(marker)).isEqualTo(original);
        legacy.guard().verify(legacy.binding(resumed));
        Files.writeString(marker, "{}");
        assertThatThrownBy(() -> legacy.guard().verify(legacy.binding(resumed))).isInstanceOf(RuntimeBrokerException.class);
    }
}
