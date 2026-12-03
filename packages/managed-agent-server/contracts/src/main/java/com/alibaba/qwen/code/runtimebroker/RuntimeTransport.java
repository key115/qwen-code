package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

// 【補足】このファイルの役割: Broker が Runtime（ツールを実際に実行する qwen ワーカー）と通信する方法を抽象化した契約。
// 実装:
// - runtime-http の adapter/HttpRuntimeTransport.java（HTTP。WorkspacePhysicalTransport 経由）
// - control-plane の workspace/runtime/WorkspaceRuntimeTransport.java（ワークスペース管理と組み合わせた実装）
// 呼び出し元は主に runtime-broker の RuntimeBrokerService。
// ツール実行プロトコルには版がある:
// - v2: execute / cancel / status / acknowledgeV2（基本形）
// - v3: executeV3 / statusV3 / cancelV3 / acknowledgeV3（出力の逐次配信 publication に対応）
// - v4: executeV4 / statusV4 / cancelV4 / acknowledgeV4（計測付き結果。RuntimeToolMeasurements 参照）
// 抽象メソッド（acquire, control, execute, cancel, release）以外は default 実装で 501「未対応」を返し、
// 対応する Transport だけがオーバーライドする。default で失敗させる（fail closed）ことで、
// 未対応の Transport が誤って成功扱いされるのを防ぐ。

/**
 * Executes protocol operations against one attested Runtime lease.
 *
 * <p>Acquire and release must be idempotent by Runtime Session identifier.
 * Execute results must contain a string {@code executionStatus}. Cancel
 * results must contain {@code state} with one of {@code prepared},
 * {@code executing}, {@code cancel_requested}, {@code settled}, or
 * {@code unknown}; a settled response must also contain a valid execution
 * result. Status results use the same states. Release acknowledges
 * completion only with {@code true}.
 *
 * 日本語
 * attestation 済みの Runtime リース 1 つに対してプロトコル操作を実行する。
 *
 * <p>acquire と release は Runtime Session ID 単位で冪等（同じ ID で何度呼んでも結果が同じ）でなければならない。
 * execute の結果は文字列の {@code executionStatus} を含むこと。cancel の結果は {@code state} を含み、
 * その値は {@code prepared}・{@code executing}・{@code cancel_requested}・{@code settled}・{@code unknown}
 * のいずれかであること。settled の応答には有効な実行結果も含めること。status の結果も同じ状態値を使う。
 * release が完了を認めるのは {@code true} を返したときだけである。
 */
public interface RuntimeTransport {
    // 【補足】v4（計測付き）系。capture は出力キャプチャ（publication）の設定。
    public default CompletionStage<Map<String, Object>> executeV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> payload,
            Map<String, Object> capture) {
        return CompletableFuture.failedFuture(
                new RuntimeBrokerException(
                        501,
                        "runtime_tool_v4_unsupported",
                        "Runtime measurements are unavailable.",
                        false));
    }

    public default CompletionStage<Map<String, Object>> statusV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            long afterSequence) {
        return CompletableFuture.failedFuture(
                new RuntimeBrokerException(
                        501,
                        "runtime_tool_v4_unsupported",
                        "Runtime measurements are unavailable.",
                        false));
    }

    public default CompletionStage<Map<String, Object>> cancelV4(
            RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
        return CompletableFuture.failedFuture(
                new RuntimeBrokerException(
                        501,
                        "runtime_tool_v4_unsupported",
                        "Runtime measurements are unavailable.",
                        false));
    }

    public default CompletionStage<Void> acknowledgeV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> result,
            Map<String, Object> receipt) {
        return CompletableFuture.failedFuture(
                new RuntimeBrokerException(
                        501,
                        "runtime_tool_v4_unsupported",
                        "Runtime measurements are unavailable.",
                        false));
    }

    public default CompletionStage<Map<String, Object>> extensionControl(RuntimeBindingRecord runtime,
            String harnessSessionId, Map<String, Object> operation) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "managed_extension_unavailable", "Extension metadata controls are unavailable.", false));
    }

    /** Closes a parked owner's idle MCP connections; refused while it has pending work. （待機状態の所有者のアイドルな MCP 接続を閉じる。処理待ちの作業がある間は拒否される） */
    public default CompletionStage<Void> reclaimMcp(RuntimeLease lease, RuntimeSession session) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "managed_mcp_management_unavailable", "Runtime MCP reclamation is unavailable.", false));
    }

    public default CompletionStage<List<Map<String, Object>>> mcpDefinitions(RuntimeBindingRecord runtime) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "managed_mcp_management_unavailable", "Runtime MCP definitions are unavailable.", false));
    }

    /**
     * Re-proves the identity behind a restored lease. The default fails
     * closed: a transport that cannot attest can never adopt a binding.
     *
     * 日本語
     * 復元したリースの背後にある識別情報を再証明する。既定は安全側に失敗（fail closed）する。
     * attestation できない Transport がバインディングを引き継ぐ（adopt）ことは決してできない。
     */
    public default CompletionStage<RuntimeAttestation> attest(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        CompletableFuture<RuntimeAttestation> failed =
                new CompletableFuture<>();
        failed.completeExceptionally(new RuntimeBrokerException(503,
                "runtime_broker_attestation_unavailable",
                "Runtime transport does not support attestation.", false));
        return failed;
    }

    /**
     * Installs directory context only; does not activate a Session. The
     * Session record must be ACQUIRING or READY and name this binding at its
     * current generation. The binding must be READY with no drain requested
     * and hold the Session's placement: its scope and, under session
     * isolation, its Harness Session.
     *
     * 日本語
     * ディレクトリのコンテキスト（どのディレクトリで作業するか等）をインストールするだけで、Session を有効化はしない。
     * Session レコードは ACQUIRING か READY で、現在の世代のこのバインディングを指していなければならない。
     * バインディングは READY でドレイン要求がなく、その Session の配置（スコープ、および session 隔離の場合は
     * その Harness Session）を保持していなければならない。
     */
    public default CompletionStage<Map<String, Object>> installContext(
            RuntimeBindingRecord runtime, RuntimeSessionRecord session,
            String operationId, ContextBinding binding) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "managed_runtime_incompatible",
                "Runtime transport does not support context installation.", false));
    }

    // 【補足】Runtime 上に Runtime Session を確保する（冪等）。
    public CompletionStage<Void> acquire(RuntimeLease lease,
            RuntimeSession session);

    public default CompletionStage<Map<String, Object>> installPublisher(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> publisher, Long writerGeneration) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "managed_tool_publisher_unavailable",
                "Runtime transport does not support output publication.", false));
    }

    public default CompletionStage<Map<String, Object>> acknowledge(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> receipt) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "managed_tool_result_acknowledge_unsupported",
                "Runtime transport does not support result acknowledgement.", false));
    }

    // 【補足】control: ツール実行以外の制御操作（operation の内容で種類が決まる汎用の口）。
    // execute: v2 のツール実行。reference は実行を一意に特定する参照情報（executionCallId など）。
    public CompletionStage<Object> control(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> operation);

    public CompletionStage<Map<String, Object>> execute(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference);

    /** Releases the worker journal payload only after the original v2 result is durable. （元の v2 結果が永続化された後でのみ、ワーカーのジャーナル上のペイロードを解放する） */
    public default CompletionStage<Void> acknowledgeV2(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        return CompletableFuture.completedFuture(null);
    }

    public default CompletionStage<Void> detachPublisher(
            RuntimeLease lease, RuntimeSession session, Long writerGeneration) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_publisher_detach_unsupported",
                "Runtime transport does not support Shell publisher detach.", false));
    }

    public default CompletionStage<Map<String, Object>> pullObservations(
            RuntimeLease lease, String executionCallId, long afterSeq,
            long ackThrough, int waitMs, int maxEntries) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_observation_pull_unsupported",
                "Runtime transport does not support observation pull.", false));
    }

    // 【補足】publication grant（出力配信の認可）を Runtime に設置する。RuntimePublicationVerifier.verify() の結果を渡す。
    public default CompletionStage<Void> installPublication(RuntimeLease lease,
            RuntimeSession session, RuntimePublicationGrant grant) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_publication_unsupported",
                "Runtime transport does not support publication grants.", false));
    }

    public default CompletionStage<Map<String, Object>> executeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> payload, Map<String, Object> capture) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_tool_v3_unsupported",
                "Runtime transport does not support Tool v3.", false));
    }

    public default CompletionStage<Map<String, Object>> statusV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            long afterSequence) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_tool_v3_unsupported", "Runtime transport does not support Tool v3 status.", false));
    }

    public default CompletionStage<Map<String, Object>> cancelV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_tool_v3_unsupported", "Runtime transport does not support Tool v3 cancel.", false));
    }

    public default CompletionStage<Map<String, Object>> acknowledgeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> receipt) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_tool_v3_unsupported", "Runtime transport does not support Tool v3 ACK.", false));
    }

    // 【補足】reference と payload を合成して v2 の execute(lease, session, reference) に委譲する補助メソッド。
    // dispatchMode は Broker 内部の振り分け用なので Runtime へは送らない。
    public default CompletionStage<Map<String, Object>> execute(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> payload) {
        Map<String, Object> request = new LinkedHashMap<>(reference);
        request.remove("dispatchMode");
        request.putAll(payload);
        return execute(lease, session, Map.copyOf(request));
    }

    public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference);

    /**
     * Looks up the original invocation by its {@code reference} without
     * preparing, attaching, or executing anything. {@code afterSequence} is
     * the last result sequence the Broker recorded; this contract version
     * returns no events after it. The result contains only {@code state},
     * plus {@code result} when the state is {@code settled}. {@code unknown}
     * means this Runtime holds no record of the reference; it is never
     * evidence that the call did not run. A settled result is the Runtime's
     * own terminal answer, {@code not_started} included. The call must not
     * block, and its stage must complete in bounded time; the service also
     * abandons it after the operation lease duration. Settling runs
     * repository work on the thread that completes the stage, so a
     * transport should not complete it on an I/O thread. The default fails
     * closed, so a transport without the lookup can never settle an
     * execution.
     *
     * <p>An HTTP adapter must validate the wire envelope and project it to
     * this shape, stripping {@code protocolVersion} and {@code lastSequence}.
     * The Broker does not consume the Runtime's response cursor yet.
     *
     * 日本語
     * 元の呼び出しを {@code reference} で検索するだけで、準備・接続・実行は一切しない。{@code afterSequence} は
     * Broker が記録した最後の結果連番で、この契約の版ではそれより後のイベントは返さない。結果は {@code state} のみを含み、
     * 状態が {@code settled} のときだけ {@code result} も含む。{@code unknown} は「この Runtime がその参照の記録を
     * 持っていない」という意味で、「呼び出しが実行されなかった」証拠には決してならない。settled の結果は Runtime 自身の
     * 最終回答であり、{@code not_started}（未開始）も含まれる。この呼び出しはブロックしてはならず、ステージ（非同期結果）は
     * 有限時間で完了しなければならない。サービス側も操作リースの期間を過ぎたら見切りをつける。確定処理はステージを
     * 完了させたスレッド上でリポジトリ操作を行うので、Transport は I/O スレッド上でステージを完了させるべきではない。
     * 既定は安全側に失敗するため、検索機能のない Transport が実行を確定させることは決してない。
     *
     * <p>HTTP アダプターは通信上のエンベロープを検証し、{@code protocolVersion} と {@code lastSequence} を取り除いて
     * この形に射影しなければならない。Broker はまだ Runtime の応答カーソルを利用していない。
     *
     * 【補足】Broker 再起動や通信断の後に「あの実行はどうなったか」を Runtime に問い合わせるために使う。
     * 戻り値は RuntimeExecutionStatus.from() で検証・変換される。
     */
    public default CompletionStage<Map<String, Object>> status(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            long afterSequence) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_execution_status_unsupported",
                "Runtime transport does not support execution lookup.",
                false));
    }

    // 【補足】Runtime Session を解放する（冪等）。true のときだけ解放完了とみなす。
    public CompletionStage<Boolean> release(RuntimeLease lease,
            RuntimeSession session);

    /**
     * Frees only the Workspace execution mount the Session holds, leaving
     * the Session itself — its READY identity, its renewals and every later
     * full {@link #release} — untouched. The recovery-blocked turn of a
     * managed Workspace Session parks alive forever by contract; its mount
     * lease is what must not park with it, or every later tool turn on the
     * same storage wedges behind it (#13800). Only a Workspace-owning
     * transport vouches for that distinction, so the default fails closed.
     *
     * 日本語
     * Session が保持しているワークスペース実行用マウントだけを解放し、Session 自体（READY の識別情報、更新、
     * その後の完全な {@link #release}）には手を付けない。managed ワークスペース Session で復旧がブロックされたターンは、
     * 契約上いつまでも生きたまま待機（park）する。そのときマウントのリースまで一緒に待機させてはならない。
     * さもないと、同じストレージ上の後続のツールターンがすべてその後ろで詰まってしまう（#13800）。
     * この区別を保証できるのはワークスペースを所有する Transport だけなので、既定は安全側に失敗する。
     */
    public default CompletionStage<Boolean> releaseMount(RuntimeLease lease,
            RuntimeSession session) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "workspace_mount_release_unsupported",
                "Runtime transport does not support Workspace mount release.",
                false));
    }

    /**
     * Finishes durable ownership for a Session the Broker has already retired.
     * The caller must hold durable proof that the Runtime stopped holding the
     * Session — a persisted drain receipt matching the binding and no active
     * executions — and must never call this on a mere transport failure. A
     * transport without durable ownership has nothing to clear.
     *
     * 日本語
     * Broker が既に退役させた Session について、永続的な所有権の後始末を完了させる。呼び出し側は、Runtime がその
     * Session の保持をやめたことの永続的な証明（バインディングに一致する保存済みのドレイン受領証 RuntimeDrainReceipt と、
     * 実行中の処理がないこと）を持っていなければならず、単なる通信失敗を理由にこれを呼んではならない。
     * 永続的な所有権を持たない Transport には片付けるものがない（既定は true）。
     */
    public default CompletionStage<Boolean> releaseRetired(RuntimeLease lease,
            RuntimeSession session) {
        return CompletableFuture.completedFuture(true);
    }

    /**
     * Claims the Workspace execution mount again for an acquired Session
     * whose mount was handed back by {@link #releaseMount}; a mount the
     * Session still holds is left as it is. A transport without Workspace
     * ownership has no mount to claim.
     *
     * 日本語
     * {@link #releaseMount} でマウントを返却した、確保済みの Session のために、ワークスペース実行用マウントを再取得する。
     * Session がまだ保持しているマウントはそのままにする。ワークスペースを所有しない Transport には取得するマウントがない。
     */
    public default CompletionStage<Void> reclaimMount(RuntimeLease lease,
            RuntimeSession session) {
        return CompletableFuture.completedFuture(null);
    }
}
