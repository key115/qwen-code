package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.BindingContext;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.concurrent.CompletableFuture;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: RuntimeBindingRegistry（runtime-broker モジュール）の単体テスト。
// RuntimeBindingRegistry は RuntimeBrokerService が内部で使う「このブローカープロセス内のメモリ上の台帳」で、
// - バインディング（Workspace/Session とランタイムの対応）ごとに、いま実際に使えるリース（接続先・トークン等）
// - 実行中のバインディング操作・Session の予約（CompletableFuture）
// を保持する。正本（source of truth）は DB 側のリポジトリ（RuntimeBindingRepository）で、ここはキャッシュ的な位置づけ。
// テストでは、(1) DB の記録とメモリ上のリースが完全一致したときだけルーティングを許すこと、
// (2) ツール実行の結果待ちが「元の世代」に結び付くこと、(3) 無効化の順序と後始末、
// (4) 遅れて届いた後始末が新しい予約を消さないこと、を確認する。
// リポジトリとプロビジョナーは Mockito のモックで、「DB を触ったか・触らなかったか」を verify で確認する。
class RuntimeBindingRegistryTest {
    // 【補足】Clock.fixed で現在時刻を固定し、時刻に依存する値（期限など）をテストで再現可能にしている。
    private static final Instant NOW = Instant.parse("2026-10-31T00:00:00Z");
    private static final Duration LEASE_DURATION = Duration.ofSeconds(30);
    private static final RuntimeProvisionRequest REQUEST = new RuntimeProvisionRequest(
            new RuntimeScope("tenant", "workspace", "generation", "/cwd", "digest", "session"), "harness");
    private static final RuntimeLease LEASE = new RuntimeLease("runtime", URI.create("http://127.0.0.1:1"),
            "token", "lease", 1);

    private final RuntimeBindingRepository bindings = mock(RuntimeBindingRepository.class);
    private final RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
    private final RuntimeBindingRegistry registry = new RuntimeBindingRegistry(bindings, provisioner,
            mock(com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository.class),
            mock(com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver.class), "broker", LEASE_DURATION, Clock.fixed(NOW, ZoneOffset.UTC));

    // 【補足】ルーティング（リクエストをランタイムへ転送すること）は、DB のバインディング記録が
    // 「このプロセスで登録済みの世代（generation）とリース」に完全一致する場合だけ許可されることを確認する。
    // 手順:
    // 1. 未登録なら matchingLiveBinding は null。registerBinding 後は requireLiveBinding が同じリースを返す。
    // 2. runtimeInstanceId・エンドポイント・トークン・leaseId・epoch のどれか 1 つでも違えば
    //    "runtime_reconciliation_required"（再試行可能）で拒否する。古いリースのまま別のランタイムへ送らないため。
    // 3. 世代が違う（8）またはリースが null の記録も live ではない。
    // 4. 世代 8 を登録すると、元の世代 7 の記録はもう live ではない（置き換わった）。
    // 最後に、これらの判定がすべてメモリ上だけで行われ DB やプロビジョナーに触れないことを確認する。
    @Test
    void routingRequiresTheExactLocallyAttestedGenerationAndLease() {
        RuntimeBindingRecord original = binding(7, RuntimeBindingRecord.State.READY, LEASE);
        assertNull(registry.matchingLiveBinding(original));
        registry.registerBinding(original, LEASE);
        assertSame(LEASE, registry.requireLiveBinding(original).lease());
        for (RuntimeLease changed : List.of(
                new RuntimeLease("other", LEASE.getEndpoint(), "token", "lease", 1),
                new RuntimeLease("runtime", URI.create("http://127.0.0.1:2"), "token", "lease", 1),
                new RuntimeLease("runtime", LEASE.getEndpoint(), "other", "lease", 1),
                new RuntimeLease("runtime", LEASE.getEndpoint(), "token", "other", 1),
                new RuntimeLease("runtime", LEASE.getEndpoint(), "token", "lease", 2))) {
            RuntimeBrokerException failure = assertThrows(RuntimeBrokerException.class,
                    () -> registry.requireLiveBinding(binding(7, RuntimeBindingRecord.State.READY, changed)));
            assertEquals("runtime_reconciliation_required", failure.getCode());
            assertTrue(failure.isRetryable());
        }
        assertFalse(registry.isLiveBinding(binding(8, RuntimeBindingRecord.State.READY, LEASE)));
        assertFalse(registry.isLiveBinding(binding(7, RuntimeBindingRecord.State.READY, null)));
        registry.registerBinding(binding(8, RuntimeBindingRecord.State.READY, LEASE), LEASE);
        assertFalse(registry.isLiveBinding(original));
        verifyNoInteractions(bindings, provisioner);
    }

    // 【補足】ツール実行（ToolExecutionRecord）の結果を問い合わせてよいかの判定を確認する。
    // 実行は「ディスパッチした時点のバインディング世代（7）」に永続的に結び付いており、
    // - DB 上の同じ世代が READY または DRAINING（停止に向けて捌いている途中）なら問い合わせ可能
    // - それ以外の状態、世代が 8 に変わった、バインディングが消えた場合は
    //   "runtime_execution_evidence_unavailable"（409・再試行不可）で打ち切る
    // 別世代のランタイムは元の実行の結果を知らないので、再試行しても無駄なポーリングが続くだけになるため。
    @Test
    void executionEligibilityUsesTheOriginalPersistedGeneration() {
        ToolExecutionRecord execution = mock(ToolExecutionRecord.class);
        when(execution.getBindingId()).thenReturn("binding");
        when(execution.getRuntimeGeneration()).thenReturn(7L);
        for (RuntimeBindingRecord.State state : RuntimeBindingRecord.State.values()) {
            when(bindings.findById("binding")).thenReturn(binding(7, state, LEASE));
            if (state == RuntimeBindingRecord.State.READY || state == RuntimeBindingRecord.State.DRAINING) {
                assertDoesNotThrow(() -> registry.requireAnswerableBinding(execution));
            } else {
                assertEvidenceUnavailable(execution);
            }
        }
        when(bindings.findById("binding")).thenReturn(binding(8, RuntimeBindingRecord.State.READY, LEASE));
        assertEvidenceUnavailable(execution);
        when(bindings.findById("binding")).thenReturn(null);
        assertEvidenceUnavailable(execution);
        verifyNoInteractions(provisioner);
    }

    // 【補足】invalidateBinding() の順序と失敗時の後始末を確認する。
    // 1. DB の操作権（claim）を取る前に、まずメモリ上のルートを外す（claimOperation のモック内で hasBinding=false を確認）。
    //    先に外さないと、無効化の途中でも新しいリクエストが壊れたランタイムへ送られてしまう。
    // 2. compareAndSet で状態を LOST に書き換えようとする（世代とリースは元のまま）。ここで DB 障害を模擬して例外を投げる。
    // 3. 例外は呼び出し元にそのまま伝わるが、finally で自分が取った claim（同じ operationGeneration）は解放される。
    // inOrder(...) は呼び出し順序を検証する Mockito の機能。
    @Test
    void invalidationRevokesTheRouteBeforeClaimingAndReleasesItsExactClaimAfterAWriteFailure() {
        RuntimeBindingRecord original = binding(7, RuntimeBindingRecord.State.READY, LEASE);
        registry.registerBinding(original, LEASE);
        when(bindings.claimOperation("binding", "broker", LEASE_DURATION)).thenAnswer(call -> {
            assertFalse(registry.hasBinding("binding"));
            return original;
        });
        IllegalStateException outage = new IllegalStateException("repository unavailable");
        when(bindings.compareAndSet(eq(original), any())).thenAnswer(call -> {
            RuntimeBindingRecord lost = call.getArgument(1);
            assertEquals(RuntimeBindingRecord.State.LOST, lost.getState());
            assertEquals(original.getGeneration(), lost.getGeneration());
            assertSame(LEASE, lost.getLease());
            throw outage;
        });
        assertSame(outage, assertThrows(IllegalStateException.class, () -> registry.invalidateBinding(original)));
        assertFalse(registry.hasBinding("binding"));
        var order = inOrder(bindings);
        order.verify(bindings).claimOperation("binding", "broker", LEASE_DURATION);
        order.verify(bindings).compareAndSet(eq(original), any());
        order.verify(bindings).releaseOperation("binding", "broker", original.getOperationGeneration());
        order.verifyNoMoreInteractions();
        verifyNoInteractions(provisioner);
    }

    // 【補足】claimOperation が null（モックの既定値＝他のブローカーが操作権を持っていて取れなかった）の場合でも、
    // メモリ上のルートは外され、かつ自分のものでない claim を解放したり状態を書き換えたりしないことを確認する。
    @Test
    void aLostClaimStillRevokesTheLocalRouteWithoutReleasingOtherResources() {
        RuntimeBindingRecord original = binding(7, RuntimeBindingRecord.State.READY, LEASE);
        registry.registerBinding(original, LEASE);
        registry.invalidateBinding(original);
        assertFalse(registry.hasBinding("binding"));
        var order = inOrder(bindings);
        order.verify(bindings).claimOperation("binding", "broker", LEASE_DURATION);
        order.verifyNoMoreInteractions();
        verifyNoInteractions(provisioner);
    }

    // 【補足】遅れて届いた古い操作の後始末が、後から入った新しい予約を消さないことを確認する。
    // reserveBinding / registerSession は putIfAbsent（既にあれば既存値を返し登録しない）、
    // finishBindingOperation / removeSession は「キーと値の両方が一致するときだけ削除」する。
    // 手順: first を予約 → next は弾かれる → first を終了 → next を予約 → 古い first の終了が再度来ても next は残る。
    // 最後に cancelPendingOperations() が「現在登録中の予約（next）」だけをキャンセルすることも確認する
    // （ブローカー停止時に待ち中の処理を解放するため）。
    @Test
    void lateOperationCleanupCannotRemoveReplacementReservations() {
        var firstBinding = new CompletableFuture<BindingContext>();
        var nextBinding = new CompletableFuture<BindingContext>();
        assertNull(registry.reserveBinding("binding", firstBinding));
        assertSame(firstBinding, registry.reserveBinding("binding", nextBinding));
        registry.finishBindingOperation("binding", firstBinding);
        assertNull(registry.reserveBinding("binding", nextBinding));
        registry.finishBindingOperation("binding", firstBinding);
        assertSame(nextBinding, registry.bindingOperation("binding"));

        var firstSession = new CompletableFuture<SessionContext>();
        var nextSession = new CompletableFuture<SessionContext>();
        assertNull(registry.registerSession("session", firstSession));
        assertSame(firstSession, registry.registerSession("session", nextSession));
        registry.removeSession("session", firstSession);
        assertNull(registry.registerSession("session", nextSession));
        registry.removeSession("session", firstSession);
        assertSame(nextSession, registry.session("session"));

        registry.cancelPendingOperations();
        assertTrue(nextBinding.isCancelled());
        assertTrue(nextSession.isCancelled());
        assertFalse(firstBinding.isCancelled());
        assertFalse(firstSession.isCancelled());
        verifyNoInteractions(bindings, provisioner);
    }

    // 【補足】requireAnswerableBinding が「実行の根拠が失われた（409・再試行不可）」で失敗することを確認するヘルパー。
    private void assertEvidenceUnavailable(ToolExecutionRecord execution) {
        RuntimeBrokerException failure = assertThrows(RuntimeBrokerException.class,
                () -> registry.requireAnswerableBinding(execution));
        assertEquals("runtime_execution_evidence_unavailable", failure.getCode());
        assertEquals(409, failure.getStatusCode());
        assertFalse(failure.isRetryable());
    }

    // 【補足】ID "binding" のバインディング記録を、指定した世代・状態・リースで作るヘルパー。
    // 引数は順に drainRequested=false・操作権の所有者 "broker"・操作権の期限・operationGeneration=9・version=1・
    // 最終ヘルスチェック時刻・最終アクティブ時刻。9 は invalidation テストの releaseOperation の引数と対応する。
    private static RuntimeBindingRecord binding(long generation, RuntimeBindingRecord.State state, RuntimeLease lease) {
        return new RuntimeBindingRecord("binding", REQUEST, generation, state, lease,
                false, "broker", NOW.plus(LEASE_DURATION), 9, 1, NOW, NOW);
    }
}
