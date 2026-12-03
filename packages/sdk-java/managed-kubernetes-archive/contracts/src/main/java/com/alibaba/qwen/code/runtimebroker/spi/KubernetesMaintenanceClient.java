package com.alibaba.qwen.code.runtimebroker.spi;
import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.contracts.runtime.ProtectionIdentity;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ResidentReclamation;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletionStage;
// 【補足】このファイルの役割: 保守作業（常駐ワークスペースの退役・回収など）で使う Kubernetes API クライアントの SPI。
// 実装は runtime-kubernetes の KubernetesHttpRuntimeClient。戻り値の CompletionStage は Java の非同期結果
// （JavaScript の Promise に相当）で、呼び出し側は toCompletableFuture().join() で完了を待つ。
// - reclamationBaseline / reclamationReceipt: 回収前の基準状態・回収後の受領証を観測して作る
// - verifyProtection: ボリューム保護設定が期待どおり存在するか検証する
// - get / getCluster / create: namespace スコープ・クラスタースコープのリソース取得と作成
// - deletePod / patchPodFinalizers: Pod の削除と finalizer の変更（DeleteResponse で状態・本文・完了可否を返す）
// - getNodeLease / list*: Node の Lease、PV、VolumeAttachment、Pod の取得
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public interface KubernetesMaintenanceClient extends KubernetesRuntimeClient {
    ResidentReclamation.Baseline reclamationBaseline(
            RuntimeBindingRecord original,
            ManagedAgentSettings.RuntimeBroker.ResidentWorkspace selected,
            String finalizer, Instant now);
    ResidentReclamation.Receipt reclamationReceipt(
            RuntimeBindingRecord original,
            ManagedAgentSettings.RuntimeBroker.ResidentWorkspace selected,
            ResidentReclamation.Baseline baseline,
            Map<String, Object> pod, Instant now);

    record DeleteResponse(int status, byte[] body, boolean complete) { }
    CompletionStage<Void> verifyProtection(
            WorkspaceCsiRegistration registration,
            ProtectionIdentity protection);
    CompletionStage<Map<String, Object>> get(String resource, String namespace, String name);
    CompletionStage<Map<String, Object>> getCluster(String resource, String name);
    CompletionStage<Map<String, Object>> create(String resource, String namespace, Map<String, Object> body);
    CompletionStage<DeleteResponse> deletePod(String namespace, String podName, byte[] deleteOptions);
    CompletionStage<DeleteResponse> patchPodFinalizers(String namespace, String podName, byte[] patch);
    CompletionStage<Map<String, Object>> getNodeLease(String nodeName);
    CompletionStage<List<Map<String, Object>>> listPersistentVolumes();
    CompletionStage<List<Map<String, Object>>> listVolumeAttachments();
    CompletionStage<List<Map<String, Object>>> listPods(String namespace);
}
