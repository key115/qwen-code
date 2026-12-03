package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount;
import com.alibaba.qwen.code.managedagent.maintenance.WorkspaceStorageRegistrationMain;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: WorkspaceStorageGuard（ホスト型ワークスペースのディスクが「登録時と同じ物理ストレージか」を
// 確認し、fence/restore で利用を止めたり戻したりする仕組み）を、実 MySQL 8.4 と Linux の物理ファイル識別で検証する IT。
// 保守操作（register / restore-original）は運用者 CLI である WorkspaceStorageRegistrationMain を別 JVM で起動して実行し、
// 「プロセス再起動後も登録が有効か」「2 つの MySQL クライアントからの同時 fence が直列化されるか」を確かめる。
// 物理識別（inode・作成時刻など）が必要なため @EnabledOnOs(OS.LINUX) で Linux 以外では実行されない。
@EnabledOnOs(OS.LINUX)
class HostedWorkspaceStorageGuardMySqlIT {
    @TempDir
    Path temporary;

    @Test
    @Timeout(60)
    void linuxRegistrationSurvivesProcessRestartAndMysqlClientsSerializeMaintenance() throws Exception {
        String url = System.getProperty("mysql.url");
        String user = System.getProperty("mysql.user");
        String password = System.getProperty("mysql.password", "");
        assertThat(url).startsWith("jdbc:mysql:");
        assertThat(user).isNotBlank();
        var dataSource = new DriverManagerDataSource(url, user, password);
        var jdbc = new ManagedSchemaJdbcTemplate(dataSource);
        assertThat(jdbc.queryForObject("SELECT @@version", String.class)).startsWith("8.4.").doesNotContainIgnoringCase("MariaDB");
        ManagedSchema.initialize(dataSource);
        Path root = Files.createDirectory(temporary.resolve("root")).toRealPath();
        Files.createDirectory(root.resolve("child"));
        // Keep initialized-root mtime distinct from birth time without relying on sleeps.
        // 待機時間に頼らず、初期化済みルートの mtime を作成時刻と異なる値にする。
        Files.setLastModifiedTime(root, FileTime.fromMillis(1));
        String tenant = UUID.randomUUID().toString();
        String storage = "storage-" + UUID.randomUUID();
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(new WorkspaceMount(tenant, storage, root.toString())));
        var binding = new ContextBinding(tenant, "workspace", 1, storage, "child", "config", 1);
        var guard = new WorkspaceStorageGuard(jdbc, new DataSourceTransactionManager(dataSource), properties, new com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader());
        String registration = UUID.randomUUID().toString();
        // 【補足】検証の流れ:
        //   1. 未登録のストレージは verify で workspace_unavailable
        //   2. CLI で register → verify が通る。同じ登録 ID で再 register しても行は変わらない（冪等）
        //   3. 2 つの独立した接続から同じ operation で同時に fence → どちらも成功（直列化され二重適用にならない）、以後 verify は失敗
        //   4. CLI で restore-original → verify が再び通る。同じ operation での再 fence は拒否される
        //   5. ルートディレクトリを作り直して（マーカーファイルだけコピー）別物にすり替える → 新しい Guard でも
        //      verify・restore は失敗し、inspect で identity=mismatch が報告される（偽装したディスクを受け入れない）
        try {
            assertUnavailable(() -> guard.verify(binding));
            maintenance(url, user, password, "register", tenant, storage, root.toString(), registration,
                    "--offline-confirmed");
            var original = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner WHERE tenant_id = ? AND storage_id = ?", tenant, storage);
            guard.verify(binding);
            assertThat(original.get("mount_birth_time")).isEqualTo(Files.readAttributes(root,
                    java.nio.file.attribute.BasicFileAttributes.class).creationTime().toInstant().toString());
            assertThat(original.get("mount_host_id")).isNotEqualTo(Files.readString(Path.of("/etc/machine-id")).strip());
            maintenance(url, user, password, "register", tenant, storage, root.toString(), registration,
                    "--offline-confirmed");
            assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner WHERE tenant_id = ? AND storage_id = ?", tenant, storage)).isEqualTo(original);
            String operation = UUID.randomUUID().toString();
            try (var executor = Executors.newFixedThreadPool(2)) {
                var first = executor.submit(() -> guard.fence(tenant, storage, 1, operation));
                var otherSource = new DriverManagerDataSource(url, user, password);
                var other = new WorkspaceStorageGuard(new ManagedSchemaJdbcTemplate(otherSource),
                        new DataSourceTransactionManager(otherSource), properties, new com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader());
                var second = executor.submit(() -> other.fence(tenant, storage, 1, operation));
                first.get(10, TimeUnit.SECONDS);
                second.get(10, TimeUnit.SECONDS);
                assertUnavailable(() -> other.verify(binding));
            }
            maintenance(url, user, password, "restore-original", tenant, storage, root.toString(), "1",
                    operation, "--offline-confirmed");
            guard.verify(binding);
            assertUnavailable(() -> guard.fence(tenant, storage, 1, operation));
            Files.move(root, temporary.resolve("previous"));
            Files.createDirectory(root);
            Files.createDirectory(root.resolve("child"));
            Files.copy(temporary.resolve("previous/.qwen-managed-storage.json"),
                    root.resolve(".qwen-managed-storage.json"));
            Files.setLastModifiedTime(root, FileTime.fromMillis(2));
            var restarted = new WorkspaceStorageGuard(jdbc, new DataSourceTransactionManager(dataSource), properties, new com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader());
            assertUnavailable(() -> restarted.verify(binding));
            assertUnavailable(() -> restarted.restoreOriginal(tenant, storage, 1, operation));
            assertThat(restarted.inspect(tenant, storage)).contains("revision=2", "identity=mismatch");
        } finally {
            jdbc.update("DELETE FROM ma_storage_owner WHERE tenant_id = ? AND storage_id = ?",
                    tenant, storage);
        }
    }

    // 【補足】運用者 CLI（WorkspaceStorageRegistrationMain）を別 JVM プロセスとして実行するヘルパー。
    // DB 接続情報は環境変数 W1_JDBC_* で渡し、15 秒以内に終了コード 0 で終わることを確認する（失敗時はログを表示）。
    private void maintenance(String url, String user, String password, String... arguments) throws Exception {
        var command = new java.util.ArrayList<>(List.of(
                Path.of(System.getProperty("java.home"), "bin/java").toString(), "-cp",
                System.getProperty("surefire.test.class.path", System.getProperty("java.class.path")),
                WorkspaceStorageRegistrationMain.class.getName()));
        command.addAll(List.of(arguments));
        Path log = temporary.resolve("maintenance-" + UUID.randomUUID() + ".log");
        var builder = new ProcessBuilder(command).redirectErrorStream(true).redirectOutput(log.toFile());
        builder.environment().put("W1_JDBC_URL", url);
        builder.environment().put("W1_JDBC_USER", user);
        builder.environment().put("W1_JDBC_PASSWORD", password);
        Process process = builder.start();
        try {
            assertThat(process.waitFor(15, TimeUnit.SECONDS)).isTrue();
            assertThat(process.exitValue()).as("%s", Files.readString(log)).isZero();
        } finally {
            if (process.isAlive()) {
                process.destroyForcibly();
            }
        }
    }

    private static void assertUnavailable(Runnable action) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
    }
}
