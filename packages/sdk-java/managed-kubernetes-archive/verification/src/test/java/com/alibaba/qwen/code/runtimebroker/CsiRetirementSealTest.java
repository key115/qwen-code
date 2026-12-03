package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: CSI（Workspace CSI、provisioner_kind = "kubernetes-workspace"）の
// Runtime バインディングを「封印（seal）」して退役させるときの、JdbcRuntimeBindingRepository の
// 不変条件を検証する単体テスト。データベースは H2 のインメモリ DB（MySQL 互換モード）を使う。
// 【補足】ここでの「バインディング（RuntimeBindingRecord）」は、ワークスペースと実際の Runtime（Pod 等）を
// 結び付ける DB 行。状態（READY / DRAINING / RELEASED など）とリソースハンドル（Pod 名など）を持つ。
// 退役では「READY → DRAINING（ドレイン要求済み）」で封印し、以後は元に戻せないことが重要
// （戻せると、退役中の CSI ボリュームを別セッションが再利用してデータが混ざる恐れがある）。
// 【補足】このディレクトリはビルド/CI 対象外の保管用ソース（README.md 参照）。
// 【注意: 実装との差異】現行の packages/managed-agent-server 側の JdbcRuntimeBindingRepository.sealForRetirement は
// 「CSI retirement is no longer supported」で常に例外を投げるため、このテストは現行コードでは成立しない
// （CSI 機能を切り出す前の挙動を記録したもの）。
class CsiRetirementSealTest {
    // 【補足】CSI バインディングのリソースハンドル（どの Pod/ボリュームか）は、退役前でも差し替え・削除できない
    // ことを検証する。同じハンドルのままの更新（＝実質変更なし）だけは許される。
    @Test
    void originalCsiHandleIsImmutableBeforeRetirement() {
        var bindings = new JdbcRuntimeBindingRepository(source(), new AesGcmSecretProtector("test", new byte[32]));
        var original = binding(bindings, "kubernetes-workspace");
        assertThrows(IllegalArgumentException.class, () -> bindings.compareAndSet(original,
                original.withResourceHandle(new RuntimeResourceHandle("kubernetes-workspace", 3,
                        Map.of("pod", "replacement")), Instant.now())));
        assertThrows(IllegalArgumentException.class, () -> bindings.compareAndSet(original,
                original.withResourceHandle(null, Instant.now())));
        assertNotNull(bindings.compareAndSet(original, original.withResourceHandle(original.getResourceHandle(), Instant.now())));
    }

    // 【補足】一度封印（DRAINING）した CSI バインディングを、JDBC 実装で再オープン・解放できないことを
    // 共通の verify() で検証する。
    @Test
    void jdbcCannotReopenOrReleaseASealedCsiBinding() {
        var source = source();
        verify(new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])));
    }

    // 【補足】退役用ロック/封印 API の前提条件を検証する:
    //   1. 自動コミット（auto-commit）のままの接続では IllegalArgumentException（呼び出し側のトランザクション必須）
    //   2. トランザクション内なら、ロック → 封印で DRAINING になるが、rollback すれば READY のまま残る
    //   3. スロット（ma_runtime_slot）の現役バインディングが別物（'foreign'）に書き換わっていたら IllegalStateException
    @Test
    void retirementLockRequiresTheOriginalSlotAndAnActiveTransaction() throws Exception {
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var original = binding(bindings, "kubernetes-workspace");
        try (var connection = source.getConnection()) {
            assertThrows(IllegalArgumentException.class, () -> bindings.lockActiveForRetirement(connection, original));
            assertThrows(IllegalArgumentException.class, () -> bindings.sealForRetirement(connection, original));
            connection.setAutoCommit(false);
            assertEquals(original.getBindingId(), bindings.lockActiveForRetirement(connection, original).getBindingId());
            var sealed = bindings.sealForRetirement(connection, original);
            assertEquals(RuntimeBindingRecord.State.DRAINING, sealed.getState());
            connection.rollback();
        }
        assertEquals(RuntimeBindingRecord.State.READY, bindings.findById(original.getBindingId()).getState());
        try (var connection = source.getConnection()) {
            connection.setAutoCommit(false);
            try (var sql = connection.prepareStatement("UPDATE ma_runtime_slot SET active_binding_id = 'foreign'")) {
                sql.executeUpdate();
            }
            assertThrows(IllegalStateException.class, () -> bindings.sealForRetirement(connection, original));
            connection.rollback();
        }
    }

    // 【補足】封印済みバインディングに対する禁止/許可操作をまとめて検証するヘルパー:
    //   - DRAINING + ドレイン要求で封印した後、操作リースを取り直した fresh に対して
    //     READY / PROVISIONING / RECOVERY_BLOCKED / FAILED / RELEASED / LOST への状態変更はすべて拒否
    //   - ドレイン要求の取り消し、リソースハンドルの差し替えも拒否
    //   - ヘルスチェック時刻（lastHealthAt）の更新のような無害な変更は許可
    //   - 同じリクエストで findOrCreate しても新しいバインディングは作られず、封印済みの同じ ID が返る
    //   - 対照として、CSI 以外の種別（"test-supervisor"）なら DRAINING → RELEASED に進められる
    private static void verify(RuntimeBindingRepository bindings) {
        var original = binding(bindings, "kubernetes-workspace");
        var sealed = bindings.compareAndSet(original, original.withState(RuntimeBindingRecord.State.DRAINING,
                original.getLease(), Instant.now()).withDrainRequested(true, Instant.now()));
        assertNotNull(sealed);
        var fresh = bindings.claimOperation(sealed.getBindingId(), original.getOperationOwner(), Duration.ofMinutes(1));
        for (var state : new RuntimeBindingRecord.State[] {RuntimeBindingRecord.State.READY,
                RuntimeBindingRecord.State.PROVISIONING, RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                RuntimeBindingRecord.State.FAILED, RuntimeBindingRecord.State.RELEASED, RuntimeBindingRecord.State.LOST}) {
            assertThrows(IllegalArgumentException.class, () -> bindings.compareAndSet(fresh,
                    fresh.withState(state, fresh.getLease(), Instant.now())));
        }
        assertThrows(IllegalArgumentException.class, () -> bindings.compareAndSet(fresh, fresh.withDrainRequested(false, Instant.now())));
        assertThrows(IllegalArgumentException.class, () -> bindings.compareAndSet(fresh,
                fresh.withResourceHandle(new RuntimeResourceHandle("kubernetes-workspace", 3, Map.of("pod", "foreign")), Instant.now())));
        assertNotNull(bindings.compareAndSet(fresh, fresh.withLastHealthAt(Instant.now(), Instant.now())));
        assertEquals(fresh.getBindingId(), bindings.findOrCreate(fresh.getRequest()).getBindingId());
        var local = binding(bindings, "test-supervisor");
        var drained = bindings.compareAndSet(local, local.withState(RuntimeBindingRecord.State.DRAINING,
                local.getLease(), Instant.now()).withDrainRequested(true, Instant.now()));
        assertEquals(RuntimeBindingRecord.State.RELEASED, bindings.compareAndSet(drained,
                drained.withState(RuntimeBindingRecord.State.RELEASED, drained.getLease(), Instant.now())).getState());
    }

    // 【補足】指定した provisioner 種別で READY 状態のバインディングを 1 件作るヘルパー。
    // findOrCreate（行作成）→ claimOperation（操作リース取得）→ withAttestation（Runtime の接続先・トークンと
    // リソースハンドル pod=original を記録）の順で、本番のプロビジョニング手順を DB 上だけで再現する。
    private static RuntimeBindingRecord binding(RuntimeBindingRepository bindings, String kind) {
        String id = UUID.randomUUID().toString();
        var request = new RuntimeProvisionRequest(new RuntimeScope(id, "workspace", "1", "/workspace", "sha256:" + "a".repeat(64), "workspace"),
                null, kind, "storage");
        var created = bindings.findOrCreate(request);
        var claimed = bindings.claimOperation(created.getBindingId(), "coordinator", Duration.ofMinutes(5));
        var seed = claimed.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"), seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        return bindings.compareAndSet(claimed, claimed.withAttestation(lease,
                new RuntimeResourceHandle(kind, 3, Map.of("pod", "original")), Instant.now(), Instant.now()));
    }

    // 【補足】テストごとに独立した H2 インメモリ DB を作り、ManagedSchema でテーブルを初期化する。
    // MODE=MySQL は本番の MySQL 方言に合わせるため、DB_CLOSE_DELAY=-1 は接続を閉じても DB を消さないため。
    private static JdbcDataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:seal-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        return source;
    }
}
