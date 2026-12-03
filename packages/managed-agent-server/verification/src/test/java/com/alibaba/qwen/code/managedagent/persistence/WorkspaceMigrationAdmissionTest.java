package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: WorkspaceMigrationAdmission の単体テスト（H2 インメモリ DB）。
// WorkspaceMigrationAdmission は「このストレージで新しい作業を始めてよいか」を判定する門番で、2 種類の確認を持つ:
// - requireOpenForAdmission: 論理ストレージ（ma_storage の別名＝alias）が移行中フェンスで止められていないか。
// - requirePhysicalOpenForAdmission / requirePhysicalOpen: 実体（ma_storage_owner の所有者行）が使用可能か。
// 用語: ma_storage は (tenant_id, storage_id) ごとの論理的な登録（別名）、ma_storage_owner は physical_id ごとの
// 物理的な所有者。複数の別名が 1 つの物理ストレージを共有できる。ストレージ種別は LOCAL / SSH_LOCAL / CSI。
// ストレージ移行中に新しいセッションや書き込みが紛れ込まないことを保証するのが目的。
class WorkspaceMigrationAdmissionTest {
    private static final String TENANT = "tenant";
    private static final String STORAGE = "storage";
    private static final String PHYSICAL = WorkspaceTestStorage.key(TENANT, STORAGE);
    private JdbcTemplate jdbc;
    private TransactionTemplate transaction;

    @BeforeEach
    void setUp() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:storage-admission-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        transaction = new TransactionTemplate(new DataSourceTransactionManager(source));
    }

    // 【補足】LOCAL の場合、所有者行の tenant/storage が別名と違っていても（＝別名が所有者を共有）受付は通る。
    // ただし別名の physical_id が別の物理 ID を指すように書き換えられると、物理確認は拒否される。
    @Test
    void localAliasesCanShareAnOwnerButCannotNameADifferentPhysicalIdentity() {
        storage("LOCAL");
        jdbc.update("UPDATE ma_storage_owner SET tenant_id = ?, storage_id = ? WHERE physical_id = ?",
                "another-tenant", "another-storage", PHYSICAL);
        transaction.executeWithoutResult(status -> {
            WorkspaceMigrationAdmission.requireOpenForAdmission(jdbc, TENANT, STORAGE);
            WorkspaceMigrationAdmission.requirePhysicalOpenForAdmission(jdbc, TENANT, STORAGE);
        });
        jdbc.update("UPDATE ma_storage SET physical_id = ? WHERE tenant_id = ? AND storage_id = ?",
                WorkspaceTestStorage.key(TENANT, "other-storage"), TENANT, STORAGE);
        assertPhysicalBlocked();
    }

    // 【補足】フェンスの 2 段階を検証する。
    // - 論理フェンス（ma_storage.fence_operation_id）: 新しい作業の受付（requireOpenForAdmission）だけを止め、物理確認は通す。
    // - 物理フェンス（ma_storage_owner.mount_state = FENCED）: 物理確認も止めるので、コミットも含めて止まる。
    @Test
    void logicalMigrationFenceStopsNewWorkWhilePhysicalFenceAlsoStopsCommits() {
        storage("LOCAL");
        jdbc.update("UPDATE ma_storage SET fence_operation_id = ? WHERE tenant_id = ? AND storage_id = ?",
                "migration", TENANT, STORAGE);
        transaction.executeWithoutResult(status ->
                WorkspaceMigrationAdmission.requirePhysicalOpenForAdmission(jdbc, TENANT, STORAGE));
        assertThatThrownBy(() -> transaction.executeWithoutResult(status ->
                WorkspaceMigrationAdmission.requireOpenForAdmission(jdbc, TENANT, STORAGE)))
                .isInstanceOf(RuntimeBrokerException.class);
        jdbc.update("UPDATE ma_storage_owner SET mount_state = 'FENCED' WHERE physical_id = ?", PHYSICAL);
        assertPhysicalBlocked();
    }

    // 【補足】LOCAL ストレージで別名・所有者の整合性チェックが保たれることを、壊し方（defect）ごとに検証する。
    // tenant / storage: 別名のキー自体を変更 → 別の別名に「移動」した扱いになる（assertAliasMoved で確認）。
    // registration: 別名が RETIRED（廃止）、kind: 所有者の種別が CSI に変化 → どちらも物理確認が拒否される。
    // Java 14 以降の switch 式（case "x" -> ...）は break 不要で、フォールスルーしない。
    @ParameterizedTest
    @ValueSource(strings = {"tenant", "storage", "registration", "kind"})
    void localAdmissionPreservesAliasAndOwnerChecks(String defect) {
        storage("LOCAL");
        switch (defect) {
            // The alias identity is now the (tenant_id, storage_id) lookup key, so a
            // foreign identity is a different alias: admission scoped to the original
            // identity must not consult it, while the moved alias stays governed under
            // its new identity.
            // 別名の識別子は現在 (tenant_id, storage_id) の検索キーなので、別の識別情報は別の別名を表す。
            // 元の識別情報をスコープとする受付はそれを参照せず、移動した別名は新しい識別情報の下で管理
            // する。
            case "tenant" -> {
                jdbc.update("UPDATE ma_storage SET tenant_id = ? WHERE physical_id = ?", "foreign", PHYSICAL);
                assertAliasMoved("foreign", STORAGE);
                return;
            }
            case "storage" -> {
                jdbc.update("UPDATE ma_storage SET storage_id = ? WHERE physical_id = ?", "foreign", PHYSICAL);
                assertAliasMoved(TENANT, "foreign");
                return;
            }
            case "registration" -> jdbc.update("UPDATE ma_storage SET registration_state = 'RETIRED' WHERE tenant_id = ? AND storage_id = ?", TENANT, STORAGE);
            case "kind" -> jdbc.update("UPDATE ma_storage_owner SET storage_kind = 'CSI' WHERE physical_id = ?", PHYSICAL);
            default -> throw new IllegalArgumentException(defect);
        }
        assertPhysicalBlocked();
    }

    // 【補足】元のキーの別名行が消え、新しいキーの行が 1 件あることを確認し、
    // 元のキー（行が無い＝管理対象外）でも新しいキーでも物理確認が例外にならないことを確かめる。
    private void assertAliasMoved(String tenant, String storage) {
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE tenant_id = ? AND storage_id = ?",
                Integer.class, TENANT, STORAGE)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE tenant_id = ? AND storage_id = ?",
                Integer.class, tenant, storage)).isOne();
        transaction.executeWithoutResult(status ->
                WorkspaceMigrationAdmission.requirePhysicalOpenForAdmission(jdbc, TENANT, STORAGE));
        transaction.executeWithoutResult(status ->
                WorkspaceMigrationAdmission.requirePhysicalOpenForAdmission(jdbc, tenant, storage));
    }

    // 【補足】SSH_LOCAL は LOCAL より厳しく、所有者行の tenant/storage が元の別名と一致すること、
    // 別名が REGISTERED であること、フェンスが無いことをすべて要求する。いずれかが崩れると物理確認が拒否される。
    @ParameterizedTest
    @ValueSource(strings = {"tenant", "storage", "registration", "fence"})
    void sshAdmissionKeepsItsStricterOriginalOwnerChecks(String defect) {
        storage("SSH_LOCAL");
        transaction.executeWithoutResult(status ->
                WorkspaceMigrationAdmission.requireOpenForAdmission(jdbc, TENANT, STORAGE));
        switch (defect) {
            case "tenant" -> jdbc.update("UPDATE ma_storage_owner SET tenant_id = ? WHERE physical_id = ?", "foreign", PHYSICAL);
            case "storage" -> jdbc.update("UPDATE ma_storage_owner SET storage_id = ? WHERE physical_id = ?", "foreign", PHYSICAL);
            case "registration" -> jdbc.update("UPDATE ma_storage SET registration_state = 'RETIRING' WHERE tenant_id = ? AND storage_id = ?", TENANT, STORAGE);
            case "fence" -> jdbc.update("UPDATE ma_storage SET fence_operation_id = ? WHERE tenant_id = ? AND storage_id = ?", "migration", TENANT, STORAGE);
            default -> throw new IllegalArgumentException(defect);
        }
        assertPhysicalBlocked();
    }

    // 【補足】ストレージ未指定（null）や未登録の別名、CSI（クラスタ側ボリューム）の別名は、
    // ローカルの所有者行を持たなくても受付・物理確認が通ることを確認する（ローカル用の確認を不要に適用しない）。
    @Test
    void missingAndCsiAliasesDoNotRequireALocalPhysicalOwner() {
        transaction.executeWithoutResult(status -> {
            WorkspaceMigrationAdmission.requireOpenForAdmission(jdbc, TENANT, null);
            WorkspaceMigrationAdmission.requireOpenForAdmission(jdbc, TENANT, STORAGE);
        });
        storage("CSI");
        jdbc.update("DELETE FROM ma_storage_owner WHERE physical_id = ?", PHYSICAL);
        transaction.executeWithoutResult(status ->
                WorkspaceMigrationAdmission.requirePhysicalOpenForAdmission(jdbc, TENANT, STORAGE));
    }

    // 【補足】受付用（workspace_unavailable）と、受付以外の物理確認の両方が RuntimeBrokerException で拒否されることを確認する。
    private void assertPhysicalBlocked() {
        assertThatThrownBy(() -> transaction.executeWithoutResult(status ->
                WorkspaceMigrationAdmission.requirePhysicalOpenForAdmission(jdbc, TENANT, STORAGE)))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(error -> assertThat(((RuntimeBrokerException) error).getCode()).isEqualTo("workspace_unavailable"));
        assertThatThrownBy(() -> transaction.executeWithoutResult(status ->
                WorkspaceMigrationAdmission.requirePhysicalOpen(jdbc, TENANT, STORAGE)))
                .isInstanceOf(RuntimeBrokerException.class);
    }

    // 【補足】指定種別の別名行（REGISTERED）と、それを所有する所有者行（READY）を 1 組作るテストデータ準備。
    private void storage(String kind) {
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id,"
                        + " physical_id, storage_kind, registration_state, registration_revision, registration_json)"
                        + " VALUES (?, ?, ?, ?, 'REGISTERED', 1, '{}')",
                TENANT, STORAGE, PHYSICAL, kind);
        jdbc.update("INSERT INTO ma_storage_owner (physical_id, tenant_id, storage_id,"
                        + " storage_kind, mount_state) VALUES (?, ?, ?, ?, 'READY')",
                PHYSICAL, TENANT, STORAGE, kind);
    }
}
