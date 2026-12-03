package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.SshWorkspaceStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: SshWorkspaceStoreTest を MySQL で再実行し、さらに行ロックの待ち合わせが関わる 2 ケースを追加する。
// source() では ManagedSchema.initialize ではなく Flyway（DB マイグレーションツール）で本番と同じ手順でスキーマを作り、
// スキーマバージョンが 1 であることも確認する。
class SshWorkspaceMySqlIT extends SshWorkspaceStoreTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    DataSource source() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        var source = database.source();
        Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load().migrate();
        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(1);
        return source;
    }

    // 【補足】別トランザクションがテナント単位のドメインロックと「無関係な別の所有者行」の行ロック（FOR UPDATE）を握っている間でも、
    // complete / completeParked / releaseParked が 5 秒以内に終わる（それらのロックを待たない）ことを確認する。
    // 決着処理が無関係なロックに巻き込まれて止まらないようにするため。仮想スレッド（Java 21 の軽量スレッド）で並行実行する。
    @ParameterizedTest
    @ValueSource(strings = {"complete", "completeParked", "releaseParked"})
    void settlementDoesNotWaitForTenantOrUnrelatedOwner(String settlement) throws Exception {
        var operation = store.begin("tenant", "actor", "key", "mac", "/work/project", "Project");
        var intent = store.claim("tenant", "actor", operation.operationId(), "owner");
        store.reserve(intent, "owner", registration(intent));
        if (!"complete".equals(settlement)) {
            store.fail(intent, "owner", "ssh_runtime_identity_mismatch", false);
        }
        var other = store.begin("tenant", "actor", "other", "mac", "/work/other", "Other");
        var otherIntent = store.claim("tenant", "actor", other.operationId(), "other");
        store.reserve(otherIntent, "other", registration(otherIntent, "/work/other", "9"));
        var transaction = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        var locked = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            var blocker = executor.submit(() -> transaction.executeWithoutResult(status -> {
                WorkspaceStorageKindGuard.lockDomain(jdbc, "tenant");
                jdbc.queryForList("SELECT physical_id FROM ma_storage_owner WHERE physical_id = ? FOR UPDATE",
                        JdbcSshWorkspaceStore.physicalKey(SshWorkspaceStore
                                .object(registration(otherIntent, "/work/other", "9"), "identity")));
                locked.countDown();
                try {
                    assertThat(release.await(15, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException error) {
                    throw new IllegalStateException(error);
                }
            }));
            try {
                assertThat(locked.await(5, TimeUnit.SECONDS)).isTrue();
                executor.submit(() -> {
                    switch (settlement) {
                        case "complete" -> store.complete(intent, "owner");
                        case "completeParked" -> assertThat(store.completeParked("tenant", intent.operationId())).isTrue();
                        default -> assertThat(store.releaseParked("tenant", intent.operationId(), "stopped")).isTrue();
                    }
                }).get(5, TimeUnit.SECONDS);
            } finally {
                release.countDown();
            }
            blocker.get(5, TimeUnit.SECONDS);
        }
        assertThat(store.get("tenant", "actor", intent.operationId()).status())
                .isEqualTo("releaseParked".equals(settlement) ? "failed" : "completed");
    }

    // 【補足】保留中の登録に completeParked と releaseParked を同時に投げても、成功するのは片方だけで、
    // 結果に応じてワークスペース・アクセス権・所有者行が 0 件または 1 件にそろう（中途半端な状態が残らない）。
    @Test
    void concurrentSettlementHasOneReservationOutcome() throws Exception {
        var intent = parkedReservation();
        var start = new CountDownLatch(1);
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            var completed = executor.submit(() -> {
                start.await();
                return store.completeParked("tenant", intent.operationId());
            });
            var released = executor.submit(() -> {
                start.await();
                return store.releaseParked("tenant", intent.operationId(), "stopped");
            });
            start.countDown();
            assertThat(List.of(completed.get(5, TimeUnit.SECONDS), released.get(5, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder(true, false);
        }
        int count = "completed".equals(store.get("tenant", "actor", intent.operationId()).status()) ? 1 : 0;
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(count);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isEqualTo(count);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(count);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner WHERE mount_state = 'READY'", Integer.class)).isEqualTo(count);
    }

    @AfterEach
    void closeDatabase() {
        if (database != null) {
            database.close();
        }
    }
}
