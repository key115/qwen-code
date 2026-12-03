package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.sql.SQLException;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: セッション作成時の「ワークスペース選択（admission）」のロックと読み取りを検証する単体テスト。
// JdbcManagedWorkspaceRegistry.resolveForCreation() は、新しいセッションをどのワークスペース（作業ディレクトリと
// ストレージの組）で動かすかを決める。selection が null ならテナントの既定ワークスペース（is_default）、
// 指定があればそのワークスペースを使い、アクターの権限（ma_workspace_access の role）と状態（ACTIVE）を検証する。
// 検証している観点:
// - ワークスペース行の読み取りは 1 回だけ（選択と検証で別々に読むと、その間に変更されて不整合になる）。
// - 選択が拒否されたとき、勝手に別の許可済みワークスペースへフォールバックしない。
// - ロック付きの読み取り（FOR UPDATE などの locking read）は、トランザクション開始後の他者の変更も見える。
// StoreLockTrace で実行された SQL を記録して読み取り回数を数える。
// サブクラス WorkspaceCreationAdmissionLockMySqlIT が実 MySQL で再実行し、行ロックの待ち合わせも検証する。
class WorkspaceCreationAdmissionLockTest {
    protected DataSource source;
    protected StoreLockTrace trace;
    protected JdbcTemplate jdbc;
    protected TransactionTemplate transactions;
    protected JdbcManagedWorkspaceRegistry registry;

    // 【補足】テストごとの H2 インメモリ DB（MySQL 互換モード）。MySQL 版の結合テストで上書きされる。
    protected DataSource dataSource() {
        var data = new JdbcDataSource();
        data.setURL("jdbc:h2:mem:workspace-admission-lock-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return data;
    }

    // 【補足】スキーマを作り、DataSource を StoreLockTrace でラップして SQL を記録できるようにする。
    // 既定ワークスペース "chosen" と既定でない "unselected" を、アクター "actor" が OPERATOR 権限で使える状態で登録し、
    // 準備中の SQL 記録は clear() で消してから各テストを始める。
    @BeforeEach
    void setup() {
        source = dataSource();
        ManagedSchema.initialize(source);
        trace = new StoreLockTrace(source);
        jdbc = new ManagedSchemaJdbcTemplate(trace);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(trace));
        registry = new JdbcManagedWorkspaceRegistry(jdbc);
        register("chosen", true);
        register("unselected", false);
        trace.clear();
    }

    // 【補足】selection 無し（既定ワークスペースを使う）の場合に、ワークスペース行を 1 回だけ読んで選択と検証を済ませることを検証する。
    // lockPlacement() は本番のセッション作成と同じく、先にテナント単位の配置ロックを取る。
    // System.out の PROBE 出力は、CI ログで実際の SQL を確認するための計測用。
    @Test
    void defaultSelectionReadsTheChosenWorkspaceOnce() {
        var resolved = transactions.execute(status -> {
            JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, "tenant");
            return registry.resolveForCreation("tenant", "actor", null);
        });
        assertThat(resolved.binding().getWorkspaceId()).isEqualTo("chosen");
        var reads = workspaceReads();
        System.out.println("WORKSPACE_ADMISSION_PROBE default_workspace_reads=" + reads.size() + " sql=" + reads);
        assertThat(reads).as("default selection and binding validation use one locked Workspace read").hasSize(1);
    }

    // 【補足】ワークスペースと相対作業ディレクトリ（"child"）を明示指定した場合も、読み取りが 1 回であることを検証する。
    @Test
    void explicitSelectionReadsTheChosenWorkspaceOnce() {
        var resolved = transactions.execute(status -> {
            JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, "tenant");
            return registry.resolveForCreation("tenant", "actor", new WorkspaceSelection("unselected", "child"));
        });
        assertThat(resolved.binding().getWorkspaceId()).isEqualTo("unselected");
        assertThat(resolved.binding().getCwdRelative()).isEqualTo("child");
        assertThat(workspaceReads()).hasSize(1);
    }

    @ParameterizedTest
    @CsvSource({
        "false, missing, 400, workspace_required",
        "true, missing, 404, workspace_not_found",
        "false, grant, 400, workspace_required",
        "true, grant, 404, workspace_not_found",
        "false, reader, 400, workspace_required",
        "true, reader, 403, workspace_forbidden",
        "false, inactive, 400, workspace_required",
        "true, inactive, 409, workspace_unavailable"
    })
    // 【補足】選択したワークスペースが使えない 4 条件（行が無い・権限付与が無い・READER 権限のみ・REMOVED 状態）で、
    // 既定選択なら 400 workspace_required、明示選択なら 404 / 403 / 409 のエラーになり、
    // 他に使えるワークスペース（unselected）があっても自動的にそちらを使わないことを検証する。
    // 利用者の意図しないワークスペースでセッションが作られるのを防ぐため（@CsvSource で 8 通り）。
    void selectionRefusalsDoNotFallBackToAnotherAuthorizedWorkspace(boolean explicit, String condition,
            int status, String code) {
        switch (condition) {
            case "missing" -> jdbc.update("DELETE FROM ma_workspace WHERE workspace_id = ?", "chosen");
            case "grant" -> jdbc.update("DELETE FROM ma_workspace_access WHERE workspace_id = ?", "chosen");
            case "reader" -> jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE workspace_id = ?", "chosen");
            case "inactive" -> jdbc.update("UPDATE ma_workspace SET state = 'REMOVED' WHERE workspace_id = ?", "chosen");
            default -> throw new IllegalArgumentException(condition);
        }
        WorkspaceSelection selection = explicit ? new WorkspaceSelection("chosen", ".") : null;
        assertThatThrownBy(() -> transactions.execute(ignored -> registry.resolveForCreation("tenant", "actor", selection)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(status);
                    assertThat(error.getCode()).isEqualTo(code);
                });
    }

    // 【補足】トランザクション内で先に普通の SELECT をした後（MySQL の REPEATABLE READ ではこの時点の
    // スナップショット＝read view が固定される）、別接続でワークスペースが変更された場合でも、
    // resolveForCreation() は最新の状態を見て判断することを検証する。
    // MySQL では普通の SELECT は古いスナップショットを返し続けるが、ロック付き読み取りは最新のコミット済み行を読む。
    // これを使わないと、古い既定設定や取り消し済みの権限でセッションを作ってしまう。
    @ParameterizedTest
    @ValueSource(strings = {"default", "grant", "inactive", "registration"})
    void lockingResolutionSeesChangesAfterAnEarlierReadView(String mutation) {
        transactions.executeWithoutResult(status -> {
            boolean mysql = Boolean.TRUE.equals(jdbc.execute((org.springframework.jdbc.core.ConnectionCallback<Boolean>) connection -> {
                boolean isMySql = "MySQL".equals(connection.getMetaData().getDatabaseProductName());
                if (isMySql) {
                    assertThat(connection.getTransactionIsolation()).isEqualTo(java.sql.Connection.TRANSACTION_REPEATABLE_READ);
                }
                return isMySql;
            }));
            assertThat(jdbc.queryForObject("SELECT workspace_id FROM ma_workspace WHERE is_default = TRUE", String.class))
                    .isEqualTo("chosen");
            String snapshotSql = "SELECT r.workspace_generation, r.storage_id, r.state, r.is_default, a.role"
                    + " FROM ma_workspace r JOIN ma_workspace_access a"
                    + " ON r.tenant_id = a.tenant_id AND r.workspace_id = a.workspace_id"
                    + " WHERE r.tenant_id = ? AND r.workspace_id = ?";
            var before = jdbc.queryForMap(snapshotSql, "tenant", "chosen");
            mutateOutsideAdmission(mutation);
            if (mysql) {
                assertThat(jdbc.queryForMap(snapshotSql, "tenant", "chosen"))
                        .as("ordinary reads retain the established MySQL read view").isEqualTo(before);
            }
            assertCurrentResolution(mutation);
        });
    }

    // 【補足】mutateOutsideAdmission() の変更内容に応じて、現在の解決結果が期待どおりか確認するヘルパー。
    // default: 既定が unselected に変わる / registration: 世代 2・新ストレージ / grant・inactive: 400 workspace_required。
    protected void assertCurrentResolution(String mutation) {
        if ("default".equals(mutation) || "registration".equals(mutation)) {
            var current = registry.resolveForCreation("tenant", "actor", null).binding();
            assertThat(current.getWorkspaceId()).isEqualTo("default".equals(mutation) ? "unselected" : "chosen");
            assertThat(current.getWorkspaceGeneration()).isEqualTo("registration".equals(mutation) ? 2 : 1);
            assertThat(current.getStorageId()).isEqualTo("registration".equals(mutation) ? "storage-new" : "storage-unselected");
        } else {
            assertThatThrownBy(() -> registry.resolveForCreation("tenant", "actor", null))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(400);
                        assertThat(error.getCode()).isEqualTo("workspace_required");
                    });
        }
    }

    // 【補足】テスト対象のトランザクションとは別の接続で、ワークスペースや権限を変更してコミットするヘルパー（他者による変更の模擬）。
    // MySQL 版では、この変更が選択処理のロックを待つかどうかも検証に使う。
    protected void mutateOutsideAdmission(String mutation) {
        try (var connection = source.getConnection()) {
            connection.setAutoCommit(false);
            switch (mutation) {
                case "default" -> {
                    update(connection, "UPDATE ma_workspace SET is_default = FALSE WHERE workspace_id = ?", "chosen");
                    update(connection, "UPDATE ma_workspace SET is_default = TRUE WHERE workspace_id = ?", "unselected");
                }
                case "grant" -> update(connection, "DELETE FROM ma_workspace_access WHERE workspace_id = ?", "chosen");
                case "inactive" -> update(connection, "UPDATE ma_workspace SET state = 'REMOVED' WHERE workspace_id = ?", "chosen");
                case "registration" -> update(connection, "UPDATE ma_workspace SET workspace_generation = 2,"
                        + " storage_id = 'storage-new' WHERE workspace_id = ?", "chosen");
                default -> throw new IllegalArgumentException(mutation);
            }
            connection.commit();
        } catch (SQLException error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】1 行だけ更新されることを確認する JDBC ヘルパー。
    private static void update(java.sql.Connection connection, String sql, String workspace) throws SQLException {
        try (var statement = connection.prepareStatement(sql)) {
            statement.setString(1, workspace);
            assertThat(statement.executeUpdate()).isEqualTo(1);
        }
    }

    // 【補足】記録された SQL から、成功した ma_workspace への SELECT だけを取り出すヘルパー。
    private List<String> workspaceReads() {
        return trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql)
                .filter(sql -> sql.startsWith("select ") && sql.contains("from ma_workspace "))
                .toList();
    }

    // 【補足】ワークスペース行と、アクター "actor" への OPERATOR 権限を登録するヘルパー。
    private void register(String workspace, boolean isDefault) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state, is_default)"
                        + " VALUES ('tenant', ?, 1, ?, ?, 'config', 'policy', 'ACTIVE', ?)",
                workspace, "storage-" + workspace, workspace, isDefault);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES ('tenant', ?, ?, 'OPERATOR')",
                workspace, "actor".getBytes(StandardCharsets.UTF_8));
    }
}
