package com.alibaba.qwen.code.runtimebroker;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

// 【補足】このファイルの役割: Runtime（qwen ワーカープロセス）を実際に起動・観測・停止する「プロビジョナー」の契約。
// 実装例: runtime-local の LocalProcessRuntimeProvisioner（ローカルプロセス）、runtime-ssh の SshRuntimeProvisioner、
// runtime-static の StaticRuntimeProvisioner（固定エンドポイント）、runtime-external の ExternalRuntimeProvisioner、
// および種類ごとに振り分ける runtime-broker の RoutingRuntimeProvisioner。
// 呼び出し元は主に runtime-broker の RuntimeBrokerService。
// ほとんどのメソッドは default 実装を持ち、「永続的な識別情報を持たない legacy 配置」として最低限動くようになっている。
// 永続化・復旧（Broker 再起動後に同じ Runtime を見つけ直す）に対応する実装だけが、
// ensureResource / reconcile / stopDrained などをオーバーライドする。
// CompletionStage は非同期結果（JS の Promise 相当）。AutoCloseable なので try-with-resources で close() できる。

/** Ensures one physical Runtime resource for a claimed placement. （claim 済みの配置に対して、物理 Runtime リソースを 1 つ確保する） */
public interface RuntimeProvisioner extends AutoCloseable {
    /** Retries for the same request must converge on one live resource. （同じ要求の再試行は、生きている 1 つのリソースに収束しなければならない） */
    public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request);

    /**
     * Stable kind identifier persisted next to the resource handle so a
     * restored binding is never reconciled by a different provisioner. The
     * default marks a placement without durable identity.
     *
     * 日本語
     * リソースハンドルとともに永続化する安定した種類識別子。復元した紐付けを別のプロビジョナーが照合することを防ぐ。既定値は永続的な識別情報のない配置を示す。
     */
    public default String kind() {
        return "legacy";
    }

    /** Exact provider identities a routing provisioner may dispatch. （ルーティングを行うプロビジョナーがディスパッチ先に選べるプロバイダーの正確な識別情報。） */
    public default boolean supportsKind(String provisionerKind) {
        return kind().equals(provisionerKind);
    }

    /** Creates placement identity from trusted embedding configuration. （組み込み元の信頼済み設定から配置の識別情報を作成する。） */
    public default RuntimeProvisionRequest createRequest(RuntimeScope scope,
            String isolationKey) {
        return new RuntimeProvisionRequest(scope, isolationKey, kind());
    }

    /**
     * Creates placement identity for a Harness Session: the Session id resolves
     * and authorizes the placement while the isolation key may stay empty on a
     * shared (Workspace-isolated) request. The default keeps the isolation-key
     * contract.
     *
     * 日本語
     * Harness Session に対する配置の識別情報を作成する。Session ID から配置を解決して認可する一方、
     * 共有（Workspace 分離）の要求では分離キーを空にできる。既定では従来の分離キーの契約を保つ。
     */
    public default RuntimeProvisionRequest createRequest(RuntimeScope scope,
            String isolationKey, String harnessSessionId) {
        return createRequest(scope, isolationKey);
    }

    /** Short, bounded pre-create admission only; never creates a resource or calls a worker. （リソース作成前に、短時間で完了する範囲の受理判定だけを行う。リソースの作成もワーカーの呼び出しも行わない。） */
    public default void reserveResource(RuntimeBindingRecord binding) {
    }

    /** Returns the startup provider for replay of the saved seed under the Broker's drain fence and claim. （Broker が排出処理の条件と処理権を確認した上で、保存済みシードから起動手順を再生するためのプロバイダーを返す。） */
    default RuntimeProvisioner drainProvisioner(RuntimeBindingRecord binding) {
        return null;
    }

    /**
     * Provisions with credentials the Broker created and persisted, so a
     * later Broker process can prove the same identity. The default ignores
     * the seed; such a provisioner can never pass reconciliation.
     *
     * 日本語
     * Broker が作成、永続化した資格情報でリソースを準備し、後続の Broker プロセスでも
     * 同じ識別情報を証明できるようにする。既定の実装はシードを使わないため、照合に成功することはない。
     */
    public default CompletionStage<RuntimeLease> provision(
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return provision(request);
    }

    /**
     * Ensures the physical resource for a durable placement and returns its
     * scheduler handle. The default fails: a provisioner that opts into a
     * durable kind must implement the durable provisioning path.
     *
     * 日本語
     * 永続的な配置に対して物理リソースを確保し、スケジューラーのハンドルを返す。既定は失敗とする。
     * 永続的な種類に対応するプロビジョナーは、このプロビジョニング経路を実装する必要がある。
     */
    public default CompletionStage<RuntimeResourceHandle> ensureResource(
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle knownHandle) {
        CompletableFuture<RuntimeResourceHandle> failed =
                new CompletableFuture<>();
        failed.completeExceptionally(new UnsupportedOperationException(
                "Provisioner does not support durable recovery"));
        return failed;
    }

    /**
     * Observes the physical resource behind a restored binding without
     * creating or replacing it. The default proves nothing, so a restored
     * binding waits and never guesses.
     * <p>
     * The broker keeps the recovery claim renewed for the duration of the
     * call, so a slow observation may take as long as the provisioner's own
     * declared waits. A call that never answers at all is backstopped well
     * past those waits and surfaces as a retryable
     * {@code runtime_broker_reconcile_timeout}. Implementations must not
     * block the calling thread: renewal ticks run on the service's own
     * pool, but the caller may be a completion thread shared with other
     * work, so hand long waits to another executor and return a pending
     * stage.
     *
     * 日本語
     * 復元した紐付け先の物理リソースを観測する。新規作成や置き換えは行わない。既定では根拠を返せないため、復元した紐付けは推測せず待機する。
     *
     * <p>呼び出しの間、Broker は復旧の処理権を更新し続けるため、時間がかかる観測でもプロビジョナー自身が
     * 宣言した待機時間まで待てる。まったく応答しない呼び出しには、その待機時間を十分に超えたところで
     * 再試行可能な {@code runtime_broker_reconcile_timeout} を返す。
     * 呼び出し元のスレッドをブロックしてはならない。更新はサービス専用プールで動くが、呼び出し元は他の作業と
     * 共有する完了処理スレッドの場合がある。長い待機を別のエグゼキューターに引き渡し、未完了のステージを返す。
     */
    public default CompletionStage<RuntimeObservation> reconcile(
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, RuntimeLease lastLease) {
        return CompletableFuture.completedFuture(
                RuntimeObservation.unknown(handle));
    }

    /**
     * Clears only physical holders of the saved generation after durable stop proof.
     * The same backstop as {@link #reconcile} applies: the claim stays
     * renewed for the call, and a never-answering call is retried later.
     *
     * 日本語
     * 永続化された停止の根拠を得てから、保存済み世代の物理リソースを保持する主体だけを解放する。
     * {@link #reconcile} と同じ保護を適用し、呼び出しの間は処理権を更新し、応答がなければ後で再試行する。
     */
    public default CompletionStage<Void> recoverResources(RuntimeBindingRecord binding) {
        if (binding.getRequest().isManagedContext()) {
            return CompletableFuture.failedFuture(new RuntimeBrokerException(409,
                    "runtime_broker_recovery_blocked", "Workspace recovery cleanup is unavailable.", false));
        }
        return CompletableFuture.completedFuture(null);
    }

    // 【補足】ドレイン済み（実行中の作業を退避・完了させた後）の Runtime を停止する機能（stopDrained）に対応しているか。
    public default boolean supportsDrainedStop() {
        return false;
    }

    /** Implementation eligibility only; a saved original still requires binding proof. （実装として対応可能かだけを示す。保存済みの元 Runtime を止めるには、引き続きバインディングによる証明が必要） */
    default boolean supportsDrainedStopKind(String kind) {
        return kind != null && supportsKind(kind) && supportsDrainedStop();
    }

    /** Stop eligibility belongs to the saved placement, not another routed provider. （停止できるかは保存済みの配置が決めるもので、ルーティング先の別プロバイダーが決めるものではない） */
    public default boolean supportsDrainedStop(RuntimeBindingRecord binding) {
        return binding != null && supportsKind(binding.getRequest().getProvisionerKind()) && supportsDrainedStop();
    }

    // 【補足】ドレイン済み Runtime を停止し、停止の証明（RuntimeDrainReceipt）を返す。既定は 409 で未対応。
    public default CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(409,
                "workspace_close_identity_unverified", "Durable worker stop is unavailable.", false));
    }

    /** Whether saved startup identity can be observed without relaunching it. （保存済みの起動時識別情報を、再起動せずに観測できるか） */
    public default boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
        return false;
    }

    /**
     * Proves a lease this process already treats as ready still answers
     * attestation. The default accepts the in-memory lease.
     *
     * 日本語
     * このプロセスが既に準備完了とみなしているリースが、今も attestation に応答することを証明する。
     * 既定ではメモリ上のリースをそのまま受け入れる。
     */
    public default CompletionStage<Void> confirm(RuntimeProvisionRequest request,
            RuntimeLease lease) {
        return CompletableFuture.completedFuture(null);
    }

    /**
     * Whether a failed confirmation can be retried against the same owned,
     * still-live resource. Unknown implementations keep the binding fenced.
     *
     * 日本語
     * 失敗した確認（confirm）を、自分が所有する同じ生存中のリソースに対して再試行できるか。
     * 未対応の実装ではバインディングをフェンス（使用禁止）したままにする。
     */
    public default boolean canRetryFailedConfirm(RuntimeLease lease) {
        return false;
    }

    /**
     * Tears down the resource behind a lease the caller has decided to
     * discard, keyed by the complete lease identity so a fenced loser can
     * never kill the winning resource for the same request. The default
     * has nothing to release.
     *
     * 日本語
     * 呼び出し側が破棄すると決めたリースの背後にあるリソースを片付ける。リースの完全な識別情報をキーにするので、
     * フェンシングで負けた側が、同じ要求に対して勝った側のリソースを誤って停止することは決してない。
     * 既定では解放するものがない。
     */
    public default CompletionStage<Void> release(RuntimeProvisionRequest request,
            RuntimeLease lease) {
        return CompletableFuture.completedFuture(null);
    }

    /**
     * Cheap local check whether the resource behind a lease is still
     * usable. The default has no resource that can die.
     *
     * 日本語
     * リースの背後にあるリソースがまだ使えるかを、ローカルで安価に確認する。既定では「死ぬ」リソースを持たないので常に true。
     */
    public default boolean isUsable(RuntimeLease lease) {
        return true;
    }

    // 【補足】AutoCloseable の close() を、例外を投げない何もしない実装で上書きしている（Spring の Bean 破棄時などに呼ばれる）。
    @Override
    default void close() {
    }
}
