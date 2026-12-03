package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceLifecycleStore;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.util.UUID;

// 【補足】このファイルの役割: WorkspaceProfileLifecycleTest（ツールプロファイル別のライフサイクル操作テスト、H2 版）を
// 実 MySQL 上で再実行する結合テスト（IT）。fixture() を MySQL 版に差し替えるだけで親クラスのテストがすべて MySQL で走る。
// 加えて、複数スレッドが同時に同じ行を奪い合う競合（race）を、本物の行ロックで検証するテストを 2 本追加している。
// 実行には -Dmysql.url が必要で、テストごとに使い捨てデータベース（l4_<UUID>）を作成・削除する。
class WorkspaceProfileLifecycleMySqlIT extends WorkspaceProfileLifecycleTest {
    private JdbcTemplate admin;
    private DriverManagerDataSource source;
    private String schema;

    // 【補足】テストごとに専用データベースを作り、接続 URL のデータベース名をそれに置き換える。
    @BeforeEach
    void openSchema() {
        String url = System.getProperty("mysql.url");
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = System.getProperty("mysql.user", "root");
        String password = System.getProperty("mysql.password", "");
        admin = new JdbcTemplate(new DriverManagerDataSource(url, user, password));
        schema = "l4_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        source = new DriverManagerDataSource(url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password);
    }

    // 【補足】使い捨てデータベースを削除する。
    @AfterEach
    void removeSchema() {
        if (admin != null && schema != null) {
            admin.execute("DROP DATABASE IF EXISTS " + schema);
        }
    }

    // 【補足】2 台のサーバーが期限切れの CLOSE 操作を同時に引き継ごう（claim）としたとき、1 台だけが成功することを検証する。
    // 1. CLOSE 操作を受付けて副作用を準備し、claim_until を 2000 年（過去）にして「前の担当者が死んだ」状態にする。
    // 2. CountDownLatch で 2 スレッドを同時にスタートさせ、それぞれ claimOperation を呼ぶ。
    // 3. 成功（Optional が値を持つ）は 1 件だけで、claimGeneration（担当世代番号）は元より大きい。
    // 4. 勝者の権限ではハーネス復旧が許可され、古い世代の権限では "closed" で拒否される（古い担当者の割り込み防止）。
    @org.junit.jupiter.api.Test
    void twoServersRaceForDrainingClaimAndOnlyOneCanRecover() throws Exception {
        var f = fixture();
        var first = admit(f, WorkspaceToolProfiles.SHELL, StoreModels.OperationKind.CLOSE);
        f.transactions.executeWithoutResult(ignored -> f.lifecycle.recoverEffects(first));
        f.jdbc.update("UPDATE ma_operation SET claim_until = 946684800000 WHERE operation_kind IN ('CLOSE', 'ARCHIVE', 'DELETE')");
        var start = new java.util.concurrent.CountDownLatch(1);
        try (var executor = java.util.concurrent.Executors.newFixedThreadPool(2)) {
            var futures = java.util.stream.IntStream.range(0, 2).mapToObj(index -> executor.submit(() -> {
                start.await();
                return f.transactions.execute(ignored -> f.store.claimOperation("tenant", f.session,
                        first.operationId(), "takeover-" + index, java.time.Duration.ofSeconds(30)));
            })).toList();
            start.countDown();
            var claims = new java.util.ArrayList<StoreModels.OperationRecord>();
            for (var future : futures) {
                future.get(10, java.util.concurrent.TimeUnit.SECONDS).ifPresent(claims::add);
            }
            org.assertj.core.api.Assertions.assertThat(claims).hasSize(1);
            var winner = claims.getFirst();
            org.assertj.core.api.Assertions.assertThat(winner.claimGeneration()).isGreaterThan(first.claimGeneration());
            org.assertj.core.api.Assertions.assertThat(f.bindings.requireHarnessRecovery(f.scope(), f.session,
                    WorkspaceLifecycleStore.authority(winner))).isTrue();
            org.assertj.core.api.Assertions.assertThatThrownBy(() -> f.bindings.requireHarnessRecovery(f.scope(), f.session,
                    WorkspaceLifecycleStore.authority(first))).hasMessageContaining("closed");
            f.transactions.executeWithoutResult(ignored -> f.lifecycle.verifyResources(winner));
        }
    }

    // 【補足】書き込み者（writer）のリース期限が切れた状態で、(a) 既存 writer の更新（renew）と (b) 新しい writer の取得（acquire）が
    // 同時に起きても、セッション先頭行（ma_session_head）の所有者は 1 人だけになることを検証する。
    // 負けた側は managed_session_writer_conflict で拒否され、DB の writer_generation は勝者の世代と一致する。
    // 両方が成功すると、2 つのプロセスが同じセッションのジャーナルに書き込んでデータが壊れる恐れがある。
    @org.junit.jupiter.api.Test
    void expiredWriterRenewalAndColdAcquireCannotBothOwnTheHead() throws Exception {
        var f = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(f.jdbc);
        var writer = f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, "w".repeat(32),
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "resident", 60_000L)));
        var operation = admit(f, WorkspaceToolProfiles.SHELL, StoreModels.OperationKind.DELETE);
        f.transactions.executeWithoutResult(ignored -> f.lifecycle.recoverEffects(operation));
        f.jdbc.update("UPDATE ma_session_head SET writer_lease_until = ?",
                java.sql.Timestamp.from(java.time.Instant.parse("2000-01-01T00:00:00Z")));
        var start = new java.util.concurrent.CountDownLatch(1);
        try (var executor = java.util.concurrent.Executors.newFixedThreadPool(2)) {
            var futures = java.util.stream.IntStream.range(0, 2).mapToObj(index -> executor.submit(() -> {
                start.await();
                try {
                    return f.transactions.execute(ignored -> index == 0
                            ? journal.renewWriter("tenant", f.session, "w".repeat(32),
                                    new ManagedSessionStoreModels.RenewWriterRequest("workspace", "resident", writer.writerGeneration(), 60_000L),
                                    WorkspaceLifecycleStore.authority(operation))
                            : journal.acquireWriter("tenant", f.session, "r".repeat(32),
                                    new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "recovery", 60_000L),
                                    WorkspaceLifecycleStore.authority(operation)));
                } catch (com.alibaba.qwen.code.managedagent.exception.ManagedAgentException conflict) {
                    org.assertj.core.api.Assertions.assertThat(conflict.getCode()).isEqualTo("managed_session_writer_conflict");
                    return null;
                }
            })).toList();
            start.countDown();
            var winners = new java.util.ArrayList<ManagedSessionStoreModels.WriterGrant>();
            for (var future : futures) {
                var grant = future.get(10, java.util.concurrent.TimeUnit.SECONDS);
                if (grant != null) {
                    winners.add(grant);
                }
            }
            org.assertj.core.api.Assertions.assertThat(winners).hasSize(1);
            org.assertj.core.api.Assertions.assertThat(f.jdbc.queryForObject("SELECT writer_generation FROM ma_session_head", Long.class))
                    .isEqualTo(winners.getFirst().writerGeneration());
            org.assertj.core.api.Assertions.assertThat(journal.hasLiveWriter("tenant", f.session)).isTrue();
        }
    }

    // 【補足】親クラスのテストが使う Fixture を MySQL データソースで作る。
    @Override
    WorkspaceLifecycleStoreTest.Fixture fixture() {
        return new WorkspaceLifecycleStoreTest.Fixture(source);
    }
}
