package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.time.Instant;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: RuntimeBindingRepository.createSessionTombstone()（Session の「墓標」=
// RELEASED 状態の受領記録を作る処理）と admitSession()（新しい Runtime Session の受け付け）の相互作用を検証する。
// tombstone は「この Runtime Session は既に解放済み」という印で、後から同じ ID で再受け付けされるのを防ぐ。
// 実 DB の代わりに H2 インメモリ DB（MySQL 互換モード）を使い、JdbcRuntimeBindingRepository /
// JdbcRuntimeSessionRepository の実装（persistence モジュール）を実際の SQL で動かしている。
// 検証している主なルール:
// 1. 退役（retirement）はバインディングがドレイン中でも作れ、2 回呼んでも同じ結果（冪等）。その後の新規受け付けは閉じたまま。
// 2. 既に受け付け済み（ACQUIRING）の Session を tombstone で上書きできない。RELEASED 以外の状態は tombstone にできない。
// 3. バインディングが LOST（再照合 reconciliation 前）なら tombstone 作成を 503 で拒否する。
class RuntimeSessionTombstoneTest {
    private static final RuntimeScope SCOPE = new RuntimeScope(
            "tenant", "workspace", "generation", "/workspace", "capability", "session");

    // 【補足】バインディングを DRAINING にし、Harness Session 単位のドレインも要求した状態で:
    // - tombstone 作成は成功し、2 回目も RELEASED を返す（冪等。リトライされても壊れない）
    // - 同じバインディングへの新規 admitSession は runtime_admission_closed で拒否され、行も作られない
    // ドレイン中でも「解放の記録」だけは書けないと、解放済み Session が宙に浮いてしまうため。
    @Test
    void retirementUsesReleaseRulesAndKeepsAdmissionClosed() {
        var fixture = fixture();
        var binding = fixture.binding;
        binding = fixture.bindings.compareAndSet(binding,
                binding.withState(RuntimeBindingRecord.State.DRAINING, null, Instant.now())
                        .withDrainRequested(true, Instant.now()));
        fixture.bindings.requestHarnessDrain("tenant", "harness");
        var tombstone = record(binding, "runtime", RuntimeSessionRecord.State.RELEASED);
        assertEquals(RuntimeSessionRecord.State.RELEASED,
                fixture.bindings.createSessionTombstone(fixture.sessions, tombstone).getState());
        assertEquals(RuntimeSessionRecord.State.RELEASED,
                fixture.bindings.createSessionTombstone(fixture.sessions, tombstone).getState());
        var closed = binding;
        var failure = assertThrows(RuntimeBrokerException.class,
                () -> fixture.bindings.admitSession(fixture.sessions,
                        record(closed, "new-runtime", RuntimeSessionRecord.State.ACQUIRING)));
        assertEquals("runtime_admission_closed", failure.getCode());
        assertNull(fixture.sessions.findById(SCOPE, "new-runtime"));
    }

    // 【補足】既に ACQUIRING で受け付けた Session に tombstone を作っても、既存の状態がそのまま返り上書きされない
    // （生きている所有者を誤って解放済み扱いにしない）。また RELEASED 以外（READY）を tombstone として渡すと
    // IllegalArgumentException になり、tombstone 経由で「受け付け」がこっそり行われる抜け道がないことを確認する。
    @Test
    void tombstoneCannotOverwriteAnAcquiredOwnerOrOpenAdmission() {
        var fixture = fixture();
        var acquired = fixture.bindings.admitSession(fixture.sessions,
                record(fixture.binding, "runtime", RuntimeSessionRecord.State.ACQUIRING));
        assertEquals(acquired.getState(), fixture.bindings.createSessionTombstone(fixture.sessions,
                record(fixture.binding, "runtime", RuntimeSessionRecord.State.RELEASED)).getState());
        assertThrows(IllegalArgumentException.class,
                () -> fixture.bindings.createSessionTombstone(fixture.sessions,
                        record(fixture.binding, "new-runtime", RuntimeSessionRecord.State.READY)));
        assertNull(fixture.sessions.findById(SCOPE, "new-runtime"));
    }

    // 【補足】バインディングが LOST（Runtime と連絡が取れず、状態が未確定）の場合、どの世代の Session を
    // 解放してよいか判断できないため、runtime_reconciliation_required（503 = 後で再試行可）で拒否する。
    @Test
    void retirementRejectsAnUnreconciledOriginalGeneration() {
        var fixture = fixture();
        var binding = fixture.binding;
        fixture.bindings.compareAndSet(binding,
                binding.withState(RuntimeBindingRecord.State.LOST, null, Instant.now()));
        var failure = assertThrows(RuntimeBrokerException.class,
                () -> fixture.bindings.createSessionTombstone(fixture.sessions,
                        record(binding, "runtime", RuntimeSessionRecord.State.RELEASED)));
        assertEquals("runtime_reconciliation_required", failure.getCode());
        assertEquals(503, failure.getStatusCode());
        assertNull(fixture.sessions.findById(SCOPE, "runtime"));
    }

    // 【補足】指定バインディングの世代（generation）に紐づく RuntimeSessionRecord を組み立てるテスト用ヘルパー。
    private static RuntimeSessionRecord record(RuntimeBindingRecord binding, String id,
            RuntimeSessionRecord.State state) {
        return new RuntimeSessionRecord(new RuntimeSession("harness", id, "bootstrap", SCOPE),
                binding.getBindingId(), binding.getGeneration(), state, 0, Instant.now());
    }

    // 【補足】テストごとに独立した H2 インメモリ DB を作り（URL にランダム UUID）、スキーマを初期化して
    // READY 状態のバインディングを 1 件用意する。claimOperation で操作リース（他 Broker との排他）を取ってから
    // compareAndSet（楽観ロック: 期待した旧状態のときだけ更新）で READY に遷移させている。
    // AesGcmSecretProtector はバインディング内の秘密情報を暗号化する部品で、テストではゼロ鍵を使う。
    private static Fixture fixture() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:tombstone-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        RuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        RuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        var binding = bindings.findOrCreate(new RuntimeProvisionRequest(SCOPE, "harness"));
        binding = bindings.claimOperation(binding.getBindingId(), "test-owner", Duration.ofMinutes(1));
        binding = bindings.compareAndSet(binding,
                binding.withState(RuntimeBindingRecord.State.READY, null, Instant.now()));
        return new Fixture(bindings, sessions, binding);
    }

    // 【補足】Java の record（不変のデータキャリア。getter/equals/hashCode を自動生成）でテスト用の部品をまとめる。
    private record Fixture(RuntimeBindingRepository bindings, RuntimeSessionRepository sessions,
            RuntimeBindingRecord binding) {}
}
