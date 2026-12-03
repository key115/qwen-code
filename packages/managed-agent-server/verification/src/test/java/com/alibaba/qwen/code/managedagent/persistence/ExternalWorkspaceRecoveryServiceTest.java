package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoveryGateway;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.net.URI;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ExternalWorkspaceRecoveryService（外部ワークスペースのランタイム紐付け
// （runtime binding。ワークスペースとそれを実行するランタイム（コンテナ等）の対応）を、運用者が
// 確認・復旧するためのサービス）と、その下で動く RuntimeBrokerService.recoverExternalWorkspaceBinding()
// の「フェンス（fence）」処理を検証する。
// 復旧の流れ（概略）:
// 1. 操作権（operation claim）を取得 → 2. 行を RECOVERY_BLOCKED にして新規ツール実行の受付を止める（フェンス）
// 3. 実行中のツールが無いか確認 → 4. プロビジョナーにランタイムの実態を観測（reconcile）させる
// 5. 観測結果が「判定あり」（識別できた/競合）ならフェンスを維持、「判定なし」（空/STARTING/UNKNOWN）なら READY に戻す。
// DB やブローカーはすべて Mockito のモックで、RuntimeBindingRecord の各バージョンをモックの連鎖で表現している。
class ExternalWorkspaceRecoveryServiceTest {
    private final ManagedWorkspaceRegistry registry = mock(ManagedWorkspaceRegistry.class);
    private final RuntimeBindingRepository bindings = mock(RuntimeBindingRepository.class);
    private final ToolExecutionRepository executions = mock(ToolExecutionRepository.class);
    private final ExternalWorkspaceRecoveryGateway broker =
            mock(ExternalWorkspaceRecoveryGateway.class);
    private final DataSource dataSource = mock(DataSource.class);
    private final RuntimeBindingRecord binding = mock(RuntimeBindingRecord.class);
    private ExternalWorkspaceRecoveryService service;

    // 【補足】準備: DB 製品名を MySQL と答えるモックの DataSource（H2 だと復旧の情報源として不適格で拒否されるため）。
    // owner は OWNER 権限、紐付け "binding" は世代 1・バージョン 7・READY で、リース（接続先 URL）と
    // プロビジョニングの種（seed）が一致している健全な状態にする。ブローカーが返す起動情報には秘密のトークンを含める。
    @BeforeEach
    void setUp() throws Exception {
        Connection connection = mock(Connection.class);
        DatabaseMetaData metadata = mock(DatabaseMetaData.class);
        when(dataSource.getConnection()).thenReturn(connection);
        when(connection.getMetaData()).thenReturn(metadata);
        when(metadata.getDatabaseProductName()).thenReturn("MySQL");
        service = new ExternalWorkspaceRecoveryService(registry, bindings, executions, broker, dataSource);
        when(registry.accessOf("tenant", "owner", "workspace")).thenReturn(WorkspaceAccess.OWNER);
        when(registry.bindingCurrent("tenant", "workspace", 1, "workspace")).thenReturn(true);
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace",
                "1", "/var/lib/managed-workspace", WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace"),
                null, "external-workspace", "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(binding.getBindingId()).thenReturn("binding");
        when(binding.getGeneration()).thenReturn(1L);
        when(binding.getVersion()).thenReturn(7L);
        when(binding.getState()).thenReturn(RuntimeBindingRecord.State.READY);
        RuntimeProvisionSeed seed = mock(RuntimeProvisionSeed.class);
        RuntimeLease lease = mock(RuntimeLease.class);
        when(seed.matches(lease)).thenReturn(true);
        when(lease.getEndpoint()).thenReturn(URI.create("http://127.0.0.1:41467"));
        when(binding.getProvisionSeed()).thenReturn(seed);
        when(binding.getLease()).thenReturn(lease);
        when(binding.getResourceHandle()).thenReturn(mock(RuntimeResourceHandle.class));
        when(bindings.findById("binding")).thenReturn(binding);
        when(broker.externalRecoveryProviderRequest(binding)).thenReturn(Map.of("boot", Map.of("token", "private-token")));
    }

    // 【補足】READER 権限では復旧候補の一覧すら取得できず、下位のリポジトリやブローカーに一切触れない。
    @Test
    void nonOwnerCannotDiscoverBindings() {
        when(registry.accessOf("tenant", "reader", "workspace")).thenReturn(WorkspaceAccess.READER);
        assertThrows(RuntimeBrokerException.class,
                () -> service.listCandidates("tenant", "reader", "workspace", null, 10));
        verifyNoInteractions(bindings, broker, executions);
    }

    // 【補足】リースが無い、または実行中のツールがある場合はスナップショット取得を拒否し、
    // ブローカーに起動情報（boot。秘密を含む）を問い合わせない。
    @Test
    void missingLeaseAndUnknownExecutionNeverExportBoot() {
        RuntimeLease lease = binding.getLease();
        when(binding.getLease()).thenReturn(null);
        assertThrows(RuntimeBrokerException.class,
                () -> service.requireSnapshot("tenant", "owner", "workspace", "binding", 1, 7));
        when(binding.getLease()).thenReturn(lease);
        when(executions.hasActiveByBinding("binding", 1)).thenReturn(true);
        assertThrows(RuntimeBrokerException.class,
                () -> service.requireSnapshot("tenant", "owner", "workspace", "binding", 1, 7));
        verifyNoInteractions(broker);
    }

    // 【補足】読み取り専用スナップショットは元の接続先を含むが、JSON 化しても toString() しても秘密トークンを出さない。
    // スナップショット取得後に紐付けのバージョンが 7 → 8 に変わったら、そのスナップショットでの復旧は拒否され、
    // ブローカーの復旧処理は呼ばれない（古い情報に基づく復旧の防止）。
    @Test
    void readOnlySnapshotRejectsChangedVersionAndDoesNotSerializeCredentials() throws Exception {
        var snapshot = service.requireSnapshot("tenant", "owner", "workspace", "binding", 1, 7);
        assertEquals(URI.create("http://127.0.0.1:41467"), snapshot.originalEndpoint());
        ObjectMapper mapper = new ObjectMapper().disable(
                com.fasterxml.jackson.databind.SerializationFeature.FAIL_ON_EMPTY_BEANS);
        assertFalse(mapper.writeValueAsString(snapshot).contains("private-token"));
        assertFalse(snapshot.toString().contains("private-token"));
        when(binding.getVersion()).thenReturn(8L);
        assertThrows(RuntimeBrokerException.class,
                () -> service.recoverSnapshot("tenant", "owner", "workspace", snapshot));
        // 版本漂移后 recoverSnapshot 在到达宿主前就被 blocked() 拒绝；
        // 但 requireSnapshot 已经向 broker 取过一次只读 boot 回执，不能断言零交互。
        // （訳）バージョンがずれた後の recoverSnapshot は、ホストに到達する前に blocked() で拒否される。
        // ただし requireSnapshot が既にブローカーから読み取り専用の boot 応答を 1 回取得しているため、
        // 「ブローカーとのやり取りがゼロ」とは検証できない（復旧メソッドが呼ばれないことだけを確認する）。
        verify(broker, never()).recoverExternalWorkspaceBinding(
                org.mockito.ArgumentMatchers.anyString(),
                org.mockito.ArgumentMatchers.anyLong(),
                org.mockito.ArgumentMatchers.anyLong());
    }

    // 【補足】フェンスを張った後で「実は直前にツールが受け付けられていた」と判明するケース。
    // 復旧は失敗するが、張ったフェンスは自分のバージョンに対して補償（READY に戻す CAS）しなければならない。
    // さもないと健全な紐付けが RECOVERY_BLOCKED のまま残り、そのツールが永遠に完了できなくなる。
    // claimed（操作権取得後）→ fenced（RECOVERY_BLOCKED）→ restored（READY に戻した行）という状態の連鎖をモックで作る。
    @Test
    void brokerFencesAdmissionBeforeCheckingConcurrentTools() {
        var provisioner = mock(com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner.class);
        when(provisioner.supportsKind("external-workspace")).thenReturn(true);
        when(provisioner.supportsStartupRecovery(binding.getResourceHandle())).thenReturn(true);
        when(binding.isActive()).thenReturn(true);
        RuntimeBindingRecord claimed = mock(RuntimeBindingRecord.class);
        RuntimeBindingRecord fenced = mock(RuntimeBindingRecord.class);
        when(claimed.getBindingId()).thenReturn("binding");
        when(claimed.getGeneration()).thenReturn(1L);
        when(claimed.getVersion()).thenReturn(8L);
        // 提前取出 binding 的 mock 返回值，避免在 stubbing claimed 时再次触发 binding
        // 的 stubbed 调用，造成 UnfinishedStubbingException。
        // （訳）binding モックの戻り値を先に取り出しておく。claimed の when(...) 設定の途中で binding の
        // スタブ呼び出しが走ると、Mockito の UnfinishedStubbingException（スタブ設定の入れ子エラー）になるため。
        var claimedRequest = binding.getRequest();
        var claimedLease = binding.getLease();
        var claimedSeed = binding.getProvisionSeed();
        var claimedHandle = binding.getResourceHandle();
        when(claimed.getRequest()).thenReturn(claimedRequest);
        when(claimed.getState()).thenReturn(RuntimeBindingRecord.State.READY);
        when(claimed.getLease()).thenReturn(claimedLease);
        when(claimed.getProvisionSeed()).thenReturn(claimedSeed);
        when(claimed.getResourceHandle()).thenReturn(claimedHandle);
        when(claimed.getOperationGeneration()).thenReturn(1L);
        when(fenced.getBindingId()).thenReturn("binding");
        when(fenced.getGeneration()).thenReturn(1L);
        when(fenced.getState()).thenReturn(RuntimeBindingRecord.State.RECOVERY_BLOCKED);
        when(fenced.getOperationGeneration()).thenReturn(1L);
        when(fenced.getOperationOwner()).thenReturn("broker-owner");
        // The compensation re-reads the row it fenced, exactly as it must in
        // production: the claim renewal between steps rewrites the version.
        // 各段階の合間の操作権更新でバージョンが変わるため、補償処理は本番で必要なとおり、自身がフェンス
        // で止めた行を読み直す。
        when(bindings.findById("binding")).thenReturn(binding, fenced);
        // The tool admitted between the eligibility read and the fence is
        // exactly what the fence exists to protect: every evidence path
        // requires READY/DRAINING, so the conflict must put the row back.
        // 適格性の確認からフェンス設定までの間に受け付けたツールこそ、このフェンスが保護する対象である。
        // どの証拠取得経路にも READY または DRAINING が必要なので、競合時は行を元に戻す必要がある。
        var restoreState = new java.util.concurrent.atomic.AtomicReference<RuntimeBindingRecord.State>();
        var restored = mock(RuntimeBindingRecord.class);
        when(fenced.withState(org.mockito.ArgumentMatchers.any(),
                org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any())).thenAnswer(call -> {
                    restoreState.set(call.getArgument(0));
                    return restored;
                });
        when(bindings.compareAndSet(fenced, restored)).thenReturn(restored);
        when(bindings.claimOperation(org.mockito.ArgumentMatchers.eq("binding"),
                org.mockito.ArgumentMatchers.anyString(), org.mockito.ArgumentMatchers.any())).thenReturn(claimed);
        when(claimed.withState(org.mockito.ArgumentMatchers.eq(RuntimeBindingRecord.State.RECOVERY_BLOCKED),
                org.mockito.ArgumentMatchers.eq(claimedLease), org.mockito.ArgumentMatchers.any())).thenReturn(fenced);
        when(bindings.compareAndSet(claimed, fenced)).thenReturn(fenced);
        // 最后一次读取模拟工具在初始检查与关闭准入之间成功抢先进入。
        // （訳）3 回目（最後）の読み取りで「実行中あり」を返し、最初の確認から受付停止（フェンス）までの間に
        // ツールが割り込んで受け付けられた状況を模擬する。
        when(executions.hasActiveByBinding("binding", 1)).thenReturn(false, false, true);
        var nativeBroker = new com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService(
                mock(com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver.class), provisioner,
                mock(com.alibaba.qwen.code.runtimebroker.RuntimeTransport.class), bindings,
                mock(com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository.class), executions,
                "broker-owner", java.time.Duration.ofSeconds(30), java.time.Duration.ofSeconds(30));
        try {
            assertThrows(java.util.concurrent.CompletionException.class,
                    () -> nativeBroker.recoverExternalWorkspaceBinding("binding", 1, 7).toCompletableFuture().join());
            verify(bindings).compareAndSet(claimed, fenced);
            // The blocking fence was compensated on its own version, so the
            // healthy binding is READY again and a racing tool can still be
            // answered from it; leaving RECOVERY_BLOCKED would have failed
            // that tool's evidence path forever.
            // ブロック用のフェンスを自身のバージョンで補償したので、正常なバインディングは READY に戻り、
            // 競合したツールにもそこから応答できる。RECOVERY_BLOCKED のままなら、そのツールは証拠を永遠に
            // 取得できなかった。
            verify(bindings).compareAndSet(fenced, restored);
            assertEquals(RuntimeBindingRecord.State.READY, restoreState.get());
            verify(provisioner, never()).reconcile(org.mockito.ArgumentMatchers.any(),
                    org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any());
        } finally {
            nativeBroker.close();
        }
    }

    // 【補足】観測結果が null（何も分からなかった）の場合はフェンスを戻して READY にすることを、共通ヘルパーで確認する。
    @Test
    void anEmptyObservationRestoresTheAttemptsFence() {
        // R4-1: an observation that answers nothing is not a verdict. The
        // fence exists to close new writes while the row is re-observed, so
        // the attempt that wrote it must undo it before answering; otherwise
        // a successful recovery leaves the healthy binding RECOVERY_BLOCKED.
        // R4-1。何も返さない観測は判定結果ではない。フェンスは行を再観測する間の新規書き込みを止めるため
        // のもので、設定した試行自身が応答前に元へ戻す必要がある。さもないと復旧に成功しても正常な
        // バインディングが RECOVERY_BLOCKED のまま残る。
        assertFenceRestored(null);
    }

    @Test
    void aStartingObservationRestoresTheAttemptsFence() {
        // STARTING/UNKNOWN are the other no-verdict shapes: the Runtime is
        // neither identified nor lost, so recovery must stay retryable.
        // STARTING と UNKNOWN も確定的な判定がない場合である。Runtime は識別できず、喪失も確認できてい
        // ないため、復旧を再試行可能に保つ。
        assertFenceRestored(com.alibaba.qwen.code.runtimebroker.RuntimeObservation.starting(
                binding.getResourceHandle()));
    }

    @Test
    void aConflictingObservationKeepsTheFence() {
        // The counterpart of the two cases above: identity evidence is a
        // verdict, so the fence stays and the binding remains blocked.
        // 上の2ケースと対になる場合。識別情報の証拠は確定的な判定なので、フェンスを残し、バインディング
        // もブロックしたままにする。
        var provisioner = mock(com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner.class);
        var request = binding.getRequest();
        var lease = binding.getLease();
        var seed = binding.getProvisionSeed();
        var handle = binding.getResourceHandle();
        when(provisioner.supportsKind("external-workspace")).thenReturn(true);
        when(provisioner.supportsStartupRecovery(handle)).thenReturn(true);
        when(binding.isActive()).thenReturn(true);
        RuntimeBindingRecord claimed = recoveryRow(request, lease, seed, handle,
                RuntimeBindingRecord.State.READY, 8L);
        RuntimeBindingRecord fenced = recoveryRow(request, lease, seed, handle,
                RuntimeBindingRecord.State.RECOVERY_BLOCKED, 9L);
        RuntimeBindingRecord renewed = recoveryRow(request, lease, seed, handle,
                RuntimeBindingRecord.State.RECOVERY_BLOCKED, 10L);
        RuntimeBindingRecord blocked = recoveryRow(request, lease, seed, handle,
                RuntimeBindingRecord.State.RECOVERY_BLOCKED, 11L);
        RuntimeBindingRecord restored = recoveryRow(request, lease, seed, handle,
                RuntimeBindingRecord.State.READY, 11L);
        when(bindings.claimOperation(eq("binding"), anyString(), any())).thenReturn(claimed);
        when(claimed.withState(eq(RuntimeBindingRecord.State.RECOVERY_BLOCKED), any(), any())).thenReturn(fenced);
        when(bindings.compareAndSet(claimed, fenced)).thenReturn(fenced);
        when(bindings.renewOperation(eq("binding"), anyString(), eq(1L), any())).thenReturn(renewed);
        when(renewed.withState(eq(RuntimeBindingRecord.State.RECOVERY_BLOCKED), any(), any())).thenReturn(blocked);
        when(bindings.compareAndSet(renewed, blocked)).thenReturn(blocked);
        when(bindings.findById("binding")).thenReturn(binding, renewed, blocked);
        when(executions.hasActiveByBinding("binding", 1L)).thenReturn(false);
        when(provisioner.reconcile(any(), any(), any(), any())).thenReturn(
                java.util.concurrent.CompletableFuture.completedFuture(
                        com.alibaba.qwen.code.runtimebroker.RuntimeObservation.conflict(handle)));
        var nativeBroker = new com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService(
                mock(com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver.class), provisioner,
                mock(com.alibaba.qwen.code.runtimebroker.RuntimeTransport.class), bindings,
                mock(com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository.class), executions,
                "broker-owner", java.time.Duration.ofSeconds(30), java.time.Duration.ofSeconds(30));
        try {
            RuntimeBindingRecord recovered = nativeBroker.recoverExternalWorkspaceBinding("binding", 1, 7)
                    .toCompletableFuture().join();
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, recovered.getState());
            // The verdict write keeps the fence; only the no-verdict paths
            // write READY back.
            // 判定の書き込み時はフェンスを維持し、判定が得られなかった経路だけが READY を書き戻す。
            verify(bindings).compareAndSet(renewed, blocked);
            verify(bindings, never()).compareAndSet(any(), eq(restored));
        } finally {
            nativeBroker.close();
        }
    }

    // 【補足】「判定なし」の観測結果を与えて復旧を実行し、最終状態が READY で、元に戻す CAS が
    // 最新の操作権更新後の行（renewed, バージョン 10）を基準に行われたことを確認する共通ヘルパー。
    // バージョンは claimed=8 → fenced=9 → renewed=10 → restored=11 と進む。
    private void assertFenceRestored(
            com.alibaba.qwen.code.runtimebroker.RuntimeObservation observed) {
        var provisioner = mock(com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner.class);
        var request = binding.getRequest();
        var lease = binding.getLease();
        var seed = binding.getProvisionSeed();
        var handle = binding.getResourceHandle();
        when(provisioner.supportsKind("external-workspace")).thenReturn(true);
        when(provisioner.supportsStartupRecovery(handle)).thenReturn(true);
        when(binding.isActive()).thenReturn(true);
        RuntimeBindingRecord claimed = recoveryRow(request, lease, seed, handle,
                RuntimeBindingRecord.State.READY, 8L);
        RuntimeBindingRecord fenced = recoveryRow(request, lease, seed, handle,
                RuntimeBindingRecord.State.RECOVERY_BLOCKED, 9L);
        RuntimeBindingRecord renewed = recoveryRow(request, lease, seed, handle,
                RuntimeBindingRecord.State.RECOVERY_BLOCKED, 10L);
        RuntimeBindingRecord restored = recoveryRow(request, lease, seed, handle,
                RuntimeBindingRecord.State.READY, 11L);
        when(bindings.claimOperation(eq("binding"), anyString(), any())).thenReturn(claimed);
        when(claimed.withState(eq(RuntimeBindingRecord.State.RECOVERY_BLOCKED), any(), any())).thenReturn(fenced);
        when(bindings.compareAndSet(claimed, fenced)).thenReturn(fenced);
        when(bindings.renewOperation(eq("binding"), anyString(), eq(1L), any())).thenReturn(renewed);
        when(renewed.withState(eq(RuntimeBindingRecord.State.READY), any(), any())).thenReturn(restored);
        when(bindings.compareAndSet(renewed, restored)).thenReturn(restored);
        when(bindings.findById("binding")).thenReturn(binding, renewed);
        when(executions.hasActiveByBinding("binding", 1L)).thenReturn(false);
        when(provisioner.reconcile(any(), any(), any(), any())).thenReturn(
                java.util.concurrent.CompletableFuture.completedFuture(observed));
        var nativeBroker = new com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService(
                mock(com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver.class), provisioner,
                mock(com.alibaba.qwen.code.runtimebroker.RuntimeTransport.class), bindings,
                mock(com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository.class), executions,
                "broker-owner", java.time.Duration.ofSeconds(30), java.time.Duration.ofSeconds(30));
        try {
            RuntimeBindingRecord recovered = nativeBroker.recoverExternalWorkspaceBinding("binding", 1, 7)
                    .toCompletableFuture().join();
            assertEquals(RuntimeBindingRecord.State.READY, recovered.getState());
            // The restoration CAS names the renewed claim: the steps in
            // between rewrote the row version, so a stale snapshot would
            // leave the fence in place.
            // 復元の CAS は更新後の操作権を指定する。途中の各段階で行のバージョンが変わっており、
            // 古いスナップショットではフェンスが残ってしまう。
            verify(bindings).compareAndSet(renewed, restored);
        } finally {
            nativeBroker.close();
        }
    }

    // 【補足】指定した状態とバージョンを持つ紐付け行のモックを作るヘルパー（他の属性は共通）。
    private RuntimeBindingRecord recoveryRow(RuntimeProvisionRequest request, RuntimeLease lease,
            RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
            RuntimeBindingRecord.State state, long version) {
        RuntimeBindingRecord row = mock(RuntimeBindingRecord.class);
        when(row.getBindingId()).thenReturn("binding");
        when(row.getGeneration()).thenReturn(1L);
        when(row.getVersion()).thenReturn(version);
        when(row.getState()).thenReturn(state);
        when(row.getOperationGeneration()).thenReturn(1L);
        when(row.getOperationOwner()).thenReturn("broker-owner");
        when(row.getRequest()).thenReturn(request);
        when(row.getLease()).thenReturn(lease);
        when(row.getProvisionSeed()).thenReturn(seed);
        when(row.getResourceHandle()).thenReturn(handle);
        return row;
    }

    // 【補足】揮発性の DB（H2 インメモリ等）は再起動で消えるため、復旧の根拠となる台帳として使えない。
    // コンストラクタの時点で IllegalStateException にする。
    @Test
    void volatileCatalogIsNotARecoverySource() throws Exception {
        when(dataSource.getConnection().getMetaData().getDatabaseProductName()).thenReturn("H2");
        assertThrows(IllegalStateException.class,
                () -> new ExternalWorkspaceRecoveryService(registry, bindings, executions, broker, dataSource));
    }
}
