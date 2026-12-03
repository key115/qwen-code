package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.ResidentWorkspaceProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: 常駐ワークスペース（Resident Workspace、ワークスペース単位で 1 つの Kubernetes Pod を
// 常駐させる方式）の「受け入れ（admission）」を JdbcRuntimeBindingRepository が正しく閉じるかを検証する単体テスト。
// - findOrCreate(): リクエストに対応するランタイムバインディング（ma_runtime_binding）とスロット（ma_runtime_slot）を
//   作成または再利用する。ワークスペースが ACTIVE で世代・ストレージが一致する場合だけ許可され、
//   それ以外は runtime_admission_closed で拒否される。
// - sealForRetirement(): 退役のためにバインディングを封印（seal）する。封印後は再利用・操作の取得（claim）ができない。
// DB は H2 インメモリ（MySQL 互換モード）。AesGcmSecretProtector はリーストークン等を暗号化して保存するための部品で、
// テストではゼロ鍵を使う。
class ResidentWorkspaceAdmissionTest {
    // 【補足】常駐ワークスペース用のプロビジョン要求。分離単位は "workspace"（セッション単位ではない）なので分離キーは null、
    // プロビジョナーは kubernetes-workspace、ストレージ ID は "storage"。
    private static final RuntimeProvisionRequest REQUEST = new RuntimeProvisionRequest(
            new RuntimeScope("tenant", "workspace", "1", "/workspace",
                    ResidentWorkspaceProfile.CAPABILITY_DIGEST, "workspace"),
            null, "kubernetes-workspace", "storage");

    // 【補足】配置（placement）は現在 ACTIVE なワークスペースでのみ可能であることを検証する:
    // 1. ワークスペース行がない → 拒否。ACTIVE・世代 1・storage → 作成でき、2 回目は同じバインディングを再利用。
    // 2. DRAINING / REMOVED、世代 2（要求は世代 1）、別ストレージ → いずれも拒否。
    // 3. 拒否されてもスロットの active_binding_id と last_generation は元のまま（拒否時に新スロットを作ったり壊したりしない）。
    @Test
    void placementRequiresTheCurrentActiveWorkspaceBeforeCreatingOrReusingASlot() throws Exception {
        var fixture = new Fixture();
        assertClosed(fixture.bindings);
        fixture.workspace("ACTIVE", 1, "storage");
        var original = fixture.bindings.findOrCreate(REQUEST);
        assertEquals(original.getBindingId(), fixture.bindings.findOrCreate(REQUEST).getBindingId());

        fixture.workspace("DRAINING", 1, "storage");
        assertClosed(fixture.bindings);
        fixture.workspace("REMOVED", 1, "storage");
        assertClosed(fixture.bindings);
        fixture.workspace("ACTIVE", 2, "storage");
        assertClosed(fixture.bindings);
        fixture.workspace("ACTIVE", 1, "other-storage");
        assertClosed(fixture.bindings);

        try (var connection = fixture.source.getConnection(); var statement = connection.prepareStatement(
                "SELECT active_binding_id, last_generation FROM ma_runtime_slot WHERE request_key = ?")) {
            statement.setString(1, REQUEST.requestKey());
            try (var row = statement.executeQuery()) {
                assertTrue(row.next());
                assertEquals(original.getBindingId(), row.getString("active_binding_id"));
                assertEquals(1, row.getLong("last_generation"));
            }
        }
    }

    // 【補足】退役のため封印した常駐バインディングは、同じリポジトリでも再起動後（新しいリポジトリインスタンス）でも
    // 再利用（findOrCreate）・操作の取得（claimOperation）ができず、版も封印時のまま変わらないことを検証する。
    // 古い版に対する compareAndSet（楽観的排他更新）も null（失敗）になる。状態が DB にだけ保存されている確認。
    @Test
    void aSealedResidentCannotBeReusedOrClaimedAfterRestart() throws Exception {
        var fixture = new Fixture();
        var original = fixture.ready();
        RuntimeBindingRecord sealed;
        try (var connection = fixture.source.getConnection()) {
            connection.setAutoCommit(false);
            sealed = fixture.bindings.sealForRetirement(connection, original);
            connection.commit();
        }
        assertClosed(fixture.bindings);
        assertNull(fixture.bindings.claimOperation(original.getBindingId(), "broker", Duration.ofMinutes(1)));
        var restarted = new JdbcRuntimeBindingRepository(fixture.source,
                new AesGcmSecretProtector("test", new byte[32]));
        assertClosed(restarted);
        assertNull(restarted.claimOperation(original.getBindingId(), "restarted", Duration.ofMinutes(1)));
        assertEquals(sealed.getVersion(), restarted.findById(original.getBindingId()).getVersion());
        assertNull(fixture.bindings.compareAndSet(original,
                original.withLastHealthAt(Instant.now(), Instant.now())));
    }

    // 【補足】並行処理の検証。手順:
    // 1. テストスレッドがテナントの配置ドメインのロック（lockPlacementDomain）を取得したまま保持する。
    // 2. 別スレッドで claimOperation を開始 → ロック待ちでブロックされ、100ms ではタイムアウトする。
    // 3. テストスレッドが同じトランザクションで封印してコミット → ロックが解放される。
    // 4. 待っていた claim は封印済みの状態を観測して null（取得失敗）を返す。
    // ロック待ちの後に古い状態で claim が成功すると、退役中の Pod に新しい操作が入り込んでしまうため、それを防ぐ柵（fence）の確認。
    // @Timeout(10) はデッドロック時にテストが永久に止まらないための保険。
    @Test
    @Timeout(10)
    void aClaimWaitingForPlacementObservesTheCommittedRetirementFence() throws Exception {
        var fixture = new Fixture();
        var original = fixture.ready();
        try (var executor = Executors.newSingleThreadExecutor(); var connection = fixture.source.getConnection()) {
            connection.setAutoCommit(false);
            JdbcRuntimeBindingRepository.lockPlacementDomain(connection, "tenant");
            var started = new CountDownLatch(1);
            var claiming = executor.submit(() -> {
                started.countDown();
                return fixture.bindings.claimOperation(original.getBindingId(), "setup", Duration.ofMinutes(1));
            });
            assertTrue(started.await(1, TimeUnit.SECONDS));
            assertThrows(TimeoutException.class, () -> claiming.get(100, TimeUnit.MILLISECONDS));
            var sealed = fixture.bindings.sealForRetirement(connection, original);
            connection.commit();
            assertNull(claiming.get(2, TimeUnit.SECONDS));
            assertEquals(sealed.getVersion(), fixture.bindings.findById(original.getBindingId()).getVersion());
        }
    }

    private static void assertClosed(JdbcRuntimeBindingRepository bindings) {
        var refusal = assertThrows(RuntimeBrokerException.class, () -> bindings.findOrCreate(REQUEST));
        assertEquals("runtime_admission_closed", refusal.getCode());
    }

    // 【補足】テストごとの H2 DB とリポジトリをまとめたフィクスチャ。
    // workspace(): ma_workspace 行を MERGE（あれば更新、なければ挿入）で状態・世代・ストレージを切り替える。
    // ready(): ACTIVE なワークスペースにバインディングを作り、操作を claim し、プロビジョン用シード（トークン・リース ID 等）から
    //          リースを組み立てて attestation（Pod 起動の確認）済み＝READY 状態にしたレコードを返す。
    private static final class Fixture {
        private final JdbcDataSource source = new JdbcDataSource();
        private final JdbcRuntimeBindingRepository bindings;

        private Fixture() {
            source.setURL("jdbc:h2:mem:resident-admission-" + UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        }

        private void workspace(String state, long generation, String storage) throws Exception {
            try (var connection = source.getConnection(); var statement = connection.prepareStatement(
                    "MERGE INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                            + " display_name, config_ref, policy_ref, state) KEY (tenant_id, workspace_id)"
                            + " VALUES (?, ?, ?, ?, 'Workspace', ?, ?, ?)")) {
                JdbcRepositorySupport.setIdentity(statement, 1, "tenant");
                JdbcRepositorySupport.setIdentity(statement, 2, "workspace");
                statement.setLong(3, generation);
                JdbcRepositorySupport.setIdentity(statement, 4, storage);
                JdbcRepositorySupport.setIdentity(statement, 5, WorkspaceExecutionProfile.CONFIG_REF);
                JdbcRepositorySupport.setIdentity(statement, 6, WorkspaceExecutionProfile.POLICY_REF);
                statement.setString(7, state);
                statement.executeUpdate();
            }
        }

        private RuntimeBindingRecord ready() throws Exception {
            workspace("ACTIVE", 1, "storage");
            var initial = bindings.findOrCreate(REQUEST);
            var claimed = bindings.claimOperation(initial.getBindingId(), "setup", Duration.ofMinutes(1));
            var seed = claimed.getProvisionSeed();
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            return bindings.compareAndSet(claimed, claimed.withAttestation(lease,
                    new RuntimeResourceHandle("kubernetes-workspace", 3, Map.of("pod", "original")),
                    Instant.now(), Instant.now()));
        }
    }
}
