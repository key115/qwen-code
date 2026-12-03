package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.nio.file.Path;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

// 【補足】このファイルの役割: RuntimeTransport（Runtime との基本通信）を拡張し、
// 「物理的に」ワークスペースを持つ Runtime 向けの追加操作を定義するインターフェース。
// 実装は runtime-http の adapter/HttpRuntimeTransport.java（HTTP で Runtime と通信）。
// 追加される操作:
// 1. 拡張機能（extension）パッケージのインストール・制御・事前準備
// 2. ワークスペースの有効化/無効化（activateWorkspace）
// 3. v3 プロトコルでの publisher（出力配信元）の設置・取り外し、観測データ（observation）の取得、実行
// 戻り値の CompletionStage は Java の非同期結果（JavaScript の Promise に相当）。
public interface WorkspacePhysicalTransport extends RuntimeTransport {
    // 【補足】拡張機能の操作前に必要な準備（例: パッケージの配置）を差し込むためのコールバック。
    // configureExtensionPreparation() で外部から設定される。
    public interface ExtensionPreparation {
        CompletionStage<Map<String, Object>> prepare(RuntimeBindingRecord runtime, String harnessSessionId,
                Map<String, Object> operation);
    }

    void configureExtensionPreparation(ExtensionPreparation preparation);
    CompletionStage<Map<String, Object>> installExtensionPackage(RuntimeBindingRecord runtime, String digest, Path archive);

    public CompletionStage<Map<String, Object>> extensionControl(RuntimeBindingRecord runtime, String harnessSessionId,
            ContextBinding binding, Map<String, Object> operation);

    public CompletionStage<Void> activateWorkspace(RuntimeBindingRecord runtime,
            RuntimeSessionRecord sessionRecord, ContextBinding binding, boolean active);

    public CompletionStage<Map<String, Object>> installPublisherV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> publisher, Long writerGeneration);

    // 【補足】以下 2 つの default メソッドは「未対応」を表す 501 エラーで失敗する既定実装。
    // 対応する Transport だけがオーバーライドする。CompletableFuture.failedFuture は
    // 「最初から失敗している非同期結果」（JS の Promise.reject 相当）を作る。
    // pullObservationsV3 は afterSeq より後の観測データを最大 maxEntries 件、最大 waitMs ミリ秒待って取得し、
    // ackThrough までは受信済みであることを Runtime に伝える（ロングポーリング方式）。
    public default CompletionStage<Void> detachPublisherV3(
            RuntimeLease lease, RuntimeSession session, Long writerGeneration) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_publisher_detach_unsupported",
                "Runtime transport does not support Shell publisher detach.", false));
    }

    public default CompletionStage<Map<String, Object>> pullObservationsV3(
            RuntimeLease lease, String executionCallId, long afterSeq,
            long ackThrough, int waitMs, int maxEntries) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_observation_pull_unsupported",
                "Runtime transport does not support observation pull.", false));
    }

    public CompletionStage<Map<String, Object>> executeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> capture);
}
