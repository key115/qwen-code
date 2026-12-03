package com.alibaba.qwen.code.runtimebroker;

import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.function.BooleanSupplier;

// 【補足】このファイルの役割: Runtime Broker の業務操作一覧（ファサード）。コントロールプレーンや HTTP 層は、
// このインターフェース経由で「Runtime の確保・ツール実行・ターミナル・解放・ドレイン」を依頼する。
// 実装は runtime-broker の service/RuntimeBrokerService.java。呼び出し元の例: server の
// api/TerminalRelayHandler.java、persistence の WorkspaceMigrationStore.java など。
// ほぼすべての戻り値が CompletionStage（非同期結果。JS の Promise 相当）で、DB 操作や Runtime との通信を待たずに返る。
// 用語:
// - Harness Session: エージェント（TypeScript 側 qwen）の会話セッション
// - Runtime Session: その会話のために Runtime 上で確保したツール実行セッション
// - binding: Harness Session（またはワークスペース）と物理 Runtime の割り当て記録（RuntimeBindingRecord）
// - drain: 実行中の作業を安全に終わらせてから Runtime を手放すこと
// - hold: Runtime を回収させないための保持レコード（ターミナルや長時間実行で使う）
// - execution: ツール 1 回分の実行（ToolExecutionRecord）。prepare → start → acknowledge の順で進む
public interface RuntimeBrokerOperations {
    // 【補足】Harness Session に対応する最新のバインディングを取得する（AnyState 版は終了済みの状態も含めて探す）。
    public RuntimeBindingRecord findLatestBindingByHarnessSession(
            String tenantId, String harnessSessionId);

    public RuntimeBindingRecord findLatestBindingByHarnessSessionAnyState(
            String tenantId, String harnessSessionId);

    public boolean supportsDrainedStop();

    // 【補足】以下はドレイン系: requestHarnessDrain はドレイン要求の記録、drainHarnessSession は実際のドレイン実行、
    // drainHarnessResources / prepareHarnessResources はライフサイクル権限付きのリソース単位の処理。
    public void requestHarnessDrain(String tenantId, String harnessSessionId);

    public CompletionStage<Void> drainHarnessSession(String tenantId, String harnessSessionId);

    public CompletionStage<Void> drainHarnessResources(String tenantId, String harnessSessionId,
            RuntimeLifecycleAuthority authority, boolean stoppedOnly);

    public CompletionStage<Void> prepareHarnessResources(String tenantId, String harnessSessionId,
            RuntimeLifecycleAuthority authority);

    public CompletionStage<Void> retireStorageBinding(String tenantId, String storageId,
            String operationId, String bindingId, long generation);

    // 【補足】warm: 実際の利用前に Runtime を先に起動しておく（ウォームアップ）。初回ツール実行の待ち時間を減らす。
    public CompletionStage<RuntimeBindingRecord> warm(
            String harnessSessionId);

    // 【補足】Harness Session に許可されたスコープ（ワークスペース・権限ダイジェスト等）を解決して返す。
    public CompletionStage<RuntimeScope> capabilities(
            String harnessSessionId, RuntimeLifecycleAuthority authority);

    public default CompletionStage<HarnessSessionResolver.Capabilities> capabilitiesContext(
            String harnessSessionId, RuntimeLifecycleAuthority authority) {
        return capabilities(harnessSessionId, authority).thenApply(scope -> new HarnessSessionResolver.Capabilities(scope, null));
    }

    public CompletionStage<List<Map<String, Object>>> mcpDefinitions(String harnessSessionId, String runtimeSessionId);

    /**
     * Closes a parked owner's MCP connections and hands back its mount, without
     * a terminal release. Answers false when {@code parked} stops holding or
     * this process does not hold the live binding.
     *
     * 日本語
     * 待機状態（parked）の所有者の MCP 接続を閉じ、そのマウントを返却する。終端の解放（terminal release）は行わない。
     * {@code parked} が保持をやめた場合、またはこのプロセスが生きたバインディングを保持していない場合は false を返す。
     * 【補足】BooleanSupplier は「呼ぶたびに boolean を返す関数」で、処理の途中でまだ parked かを再確認するために渡す。
     */
    public default CompletionStage<Boolean> reclaimParkedMcp(String bindingId, long generation,
            String runtimeSessionId, BooleanSupplier parked) {
        return CompletableFuture.completedFuture(false);
    }

    public CompletionStage<Map<String, Object>> extensionControl(String harnessSessionId, String expectedBindingId,
            Long expectedGeneration, Map<String, Object> operation);

    public CompletionStage<RuntimeBindingRecord> warm(String harnessSessionId, RuntimeLifecycleAuthority authority);

    // 【補足】Runtime Session を確保する（必要なら Runtime を起動）。turnKind は bootstrap / continuation / terminal。
    // acquireRecovery は、既知のバインディング・世代を指定して復旧時に確保し直す版。
    public CompletionStage<RuntimeSessionRecord> acquire(String harnessSessionId, String runtimeSessionId,
            String turnKind, RuntimeLifecycleAuthority authority, String mountClaimId);

    public CompletionStage<RuntimeSessionRecord> acquireRecovery(String harnessSessionId, String runtimeSessionId,
            String bindingId, long generation, RuntimeLifecycleAuthority authority, String mountClaimId);

    public CompletionStage<RuntimeScope> authorizeLifecycle(String harnessSessionId, RuntimeLifecycleAuthority authority);

    public CompletionStage<Object> control(String harnessSessionId,
            String runtimeSessionId, Map<String, Object> operation, RuntimeLifecycleAuthority authority);

    // 【補足】ツール実行レコードを作る。idempotencyKey（冪等キー）により、同じ要求の再送で二重作成されない。
    public CompletionStage<ToolExecutionRecord> createExecution(
            String harnessSessionId, String runtimeSessionId,
            String idempotencyKey, Map<String, Object> reference);

    // 【補足】ターミナル接続のための hold を確保する（既存があれば再利用し、created=false で返す）。
    public CompletionStage<TerminalHoldAdmission> admitTerminalHold(
            String harnessSessionId, String terminalId);

    /** Discharges a terminal hold that this attach newly admitted and whose
     * worker attach never produced a PTY. Only the hold named by
     * {@code executionCallId} is settled, and only while it is still the active
     * prepared hold: a reconnect reuses a live PTY's hold, so a failed
     * reconnect must never discharge it, and a failed concurrent attach must
     * never discharge a successful one's hold. Returns null when the named hold
     * is not the active hold (already settled, replaced, or never created). */
    // 日本語
    // この接続（attach）で新規に受け付け、かつワーカー側の接続で PTY が一度も作られなかったターミナル hold を解放する。
    // 確定（settle）させるのは {@code executionCallId} で指定した hold だけで、それがまだ有効な準備済み hold である間に限る。
    // 再接続は生きている PTY の hold を再利用するので、失敗した再接続がそれを解放してはならず、
    // 同時に行われた別の接続が失敗しても、成功した側の hold を解放してはならない。
    // 指定した hold が有効な hold でない（確定済み・置き換え済み・未作成）場合は null を返す。
    public CompletionStage<ToolExecutionRecord> abandonTerminalHold(
            String harnessSessionId, String terminalId, String executionCallId);

    /** Records that a reusing attach's worker terminal actually established a
     * PTY on the active hold. Only then does the hold protect a live PTY that
     * a failed concurrent attach must not discharge; a reuse whose worker
     * attach never produced a PTY leaves the hold dischargeable, so a double
     * attach that both fail cannot wedge the Session close. */
    // 日本語
    // hold を再利用した接続で、ワーカーのターミナルが有効な hold 上に実際に PTY を確立したことを記録する。
    // これ以降に限り、その hold は「同時に失敗した接続が解放してはならない生きた PTY」を保護する。
    // 再利用したがワーカー接続で PTY が作られなかった場合は hold を解放可能なままにするので、
    // 2 つの接続が両方失敗しても Session のクローズが詰まる（wedge）ことはない。
    public CompletionStage<Void> markTerminalPtyEstablished(
            String harnessSessionId, String terminalId);

    // 【補足】ツール実行の流れ: prepareExecution（ペイロードのダイジェストと publication を登録）→
    // startExecution（Runtime へ dispatch）→ getExecution / observeExecution で状態確認 →
    // acknowledgeExecution（Harness が結果を受け取ったことを確定）。キャンセルは cancelExecution。
    public CompletionStage<ToolExecutionRecord> prepareExecution(
            String harnessSessionId, String runtimeSessionId,
            String idempotencyKey, Map<String, Object> reference,
            String payloadDigest, String publicationId);

    public CompletionStage<ToolExecutionRecord> startExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId, String payloadJson,
            String publicationId, String publicationToken);

    public CompletionStage<ToolExecutionRecord> startExecution(
            String harnessSessionId, String runtimeSessionId, String executionCallId);

    public CompletionStage<ToolExecutionRecord> getExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId);

    public CompletionStage<List<String>> listActiveHoldRuntimeSessionIds(
            String harnessSessionId);

    // 【補足】publisher: Runtime 上の実行出力を逐次配信する仕組み。writerGeneration は書き手の世代番号で、
    // 古い書き手からの配信を弾くために使う。listStagedDeliveries / acknowledgeStagedDeliveries は
    // Broker がステージ（一時保存）した配信を取得・消し込みする（RuntimeStageStore 参照）。
    public CompletionStage<Map<String, Object>> installPublisher(String harnessSessionId,
            String runtimeSessionId, Map<String, Object> publisher, Long writerGeneration);

    public default CompletionStage<Void> detachPublisher(
            String harnessSessionId,
            String runtimeSessionId,
            Long writerGeneration,
            Map<String, Long> appliedThrough) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_publisher_detach_unsupported",
                "Runtime Broker does not support Shell publisher detach.", false));
    }

    public default CompletionStage<List<Map<String, Object>>> listStagedDeliveries(
            String harnessSessionId, String writerId, long writerGeneration) {
        return CompletableFuture.completedFuture(List.of());
    }

    public default CompletionStage<Void> acknowledgeStagedDeliveries(
            String harnessSessionId,
            String writerId,
            long writerGeneration,
            String executionCallId,
            long throughSeq) {
        return CompletableFuture.completedFuture(null);
    }

    public CompletionStage<Map<String, Object>> acknowledgeExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId, Map<String, Object> receipt);

    public CompletionStage<ToolExecutionRecord> cancelExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId);

    // 【補足】reconcileExecution は Runtime 側の実際の状態と DB の記録を突き合わせて整合させる。
    // observeExecution は突き合わせ結果を観測するだけ（状態を変えない）【推測】。
    public CompletionStage<ExecutionReconciliation> reconcileExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId);

    public CompletionStage<ExecutionReconciliation> observeExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId);

    // 【補足】解放系: release は Runtime Session の解放（drain=true なら作業完了を待ってから）、
    // releaseOriginal は指定バインディング・世代の元 Runtime の解放、releaseMount はマウント（ストレージの割り当て）だけの解放。
    public CompletionStage<Boolean> releaseOriginal(String harnessSessionId, String runtimeSessionId,
            String bindingId, long generation, RuntimeLifecycleAuthority authority, boolean drain);

    public CompletionStage<Boolean> release(String harnessSessionId,
            String runtimeSessionId, boolean drain, RuntimeLifecycleAuthority authority);

    public CompletionStage<Boolean> releaseMount(String harnessSessionId,
            String runtimeSessionId, String mountClaimId,
            RuntimeLifecycleAuthority authority);

    public CompletionStage<ToolExecutionRecord> observeBackgroundProcess(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId);

    public CompletionStage<ToolExecutionRecord> stopBackgroundProcess(
            String tenantId, String harnessSessionId,
            String executionCallId);

    // 【補足】障害後に、指定世代のバインディングを復旧（Runtime を再観測・再接続）する。
    public CompletionStage<RuntimeBindingRecord> recoverBinding(String bindingId, long expectedGeneration);
}
