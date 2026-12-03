package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.repository.ResidentRetirementRepository;
import com.alibaba.qwen.code.managedagent.repository.ResidentRetirementRepository.*;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings.RuntimeBroker.ResidentWorkspace;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity;
import com.alibaba.qwen.code.runtimebroker.spi.KubernetesMaintenanceClient;

import java.time.Instant;
import java.util.List;
import java.util.Map;

import static com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity.digest;
import static com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity.map;
// 【補足】このファイルの役割: 常駐（Resident）ワークスペースの「退役（retirement）」手順を進めるサービス。
// 使われなくなったワークスペースの Pod を安全に削除し、ボリュームの所有権を解放するまでを、
// 失敗・再実行に耐える形（各段階を ResidentRetirementRepository に永続化）で実行する。
// 全体の流れ（呼び出し側が段階ごとに呼ぶ）:
// 1. prepareReclamation(): 状態が DRAINING のとき、Pod の基準状態（Baseline）を記録し、Pod に専用の finalizer を付ける
//    （finalizer があると Kubernetes は Pod オブジェクトを即座には消さないので、削除後の状態を観測できる）
// 2. deletePod(): 保護設定と Pod・Node の状態を厳密に確認してから、UID と resourceVersion を前提条件にして Pod を削除
// 3. reclaim(): 後片付けの受領証（Receipt）を記録し、finalizer を外して Pod が消えたら所有権を解放（release）
// 想定と少しでも違えば 409（resident_retirement_unavailable）で中断する。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public final class ResidentWorkspaceRetirementService {
    private final ResidentRetirementRepository repository;
    public ResidentWorkspaceRetirementService(ResidentRetirementRepository repository) { this.repository = repository; }

    // 【補足】Pod を削除する段階。手順:
    // 1. resourceVersion を検証し、(podUid, resourceVersion) から作業キー workKey を作る
    // 2. 同じ workKey の削除試行が既にあれば何もせず現状を返す（冪等性: 再実行しても二重削除しない）
    // 3. ボリューム保護設定、Pod の同一性（UID・spec のダイジェスト・コンテナ ID 等）、Node が Ready であることを確認
    // 4. DeleteOptions（猶予 30 秒、UID と resourceVersion の前提条件付き）を作り、試行を先に永続化してから削除 API を呼ぶ
    // 5. 結果を completeDeletion() で記録して現状を返す
    public Status deletePod(
            Request request, String resourceVersion, KubernetesMaintenanceClient api) {
        require(resourceVersion != null && resourceVersion.matches("[\\x21-\\x7e]{1,256}"));
        var selected = repository.selected(request);
        var original = repository.original(request, selected);
        var placement = map(original.getResourceHandle().getValue().get("placement"));
        String workKey = com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key((String) placement.get("podUid"), resourceVersion);
        if (repository.hasDeletionAttempt(request, workKey)) {
            return repository.inspect(request);
        }
        api.verifyProtection(selected.registration(), selected.protection()).toCompletableFuture().join();
        String podName = (String) placement.get("podName");
        var pod = api.get("pods", selected.registration().namespace(), podName).toCompletableFuture().join();
        var saved = repository.loadState(request);
        var baseline = saved.get("reclamationBaseline") == null ? null : repository.baseline(saved);
        verifyPod(original, pod, resourceVersion, baseline == null ? List.of() : List.of(baseline.finalizer()));
        var node = api.getCluster("nodes", (String) placement.get("nodeName")).toCompletableFuture().join();
        require(node != null && placement.get("nodeUid").equals(map(node.get("metadata")).get("uid"))
                && map(node.get("status")).get("conditions") instanceof List<?> conditions
                && conditions.stream().anyMatch(value -> "Ready".equals(map(value).get("type"))
                        && "True".equals(map(value).get("status"))));
        byte[] body = WorkspaceCsiRuntimeIdentity.bytes(Map.of("apiVersion", "v1", "kind", "DeleteOptions",
                "gracePeriodSeconds", 30, "propagationPolicy", "Background", "preconditions",
                Map.of("uid", placement.get("podUid"), "resourceVersion", resourceVersion)));
        Attempt attempt = repository.beginDeletion(request, selected, workKey, resourceVersion, body);
        if (attempt == null) {
            return repository.inspect(request);
        }
        KubernetesMaintenanceClient.DeleteResponse reply = null;
        try {
            reply = api.deletePod(selected.registration().namespace(), podName, attempt.body()).toCompletableFuture().join();
        } catch (java.util.concurrent.CompletionException failure) {
            // The durable UNKNOWN attempt must survive a lost reply without resending.
            // 応答を受け取れなくても、永続化した試行を UNKNOWN のまま維持し、再送しない。
        }
        var response = reply;
        repository.completeDeletion(request, selected, attempt, response);
        return repository.inspect(request);
    }

    // 【補足】回収準備の段階。状態が DRAINING 以外ならそのまま返す（NOT_STARTED なら不正として 409）。
    // 既に基準状態が記録済みで Pod に finalizer が付いていれば、Pod を再検証して終わる（再実行時）。
    // そうでなければ基準状態を観測・記録し、finalizer を追加するパッチを当てる。
    public Status prepareReclamation(
            Request request, String resourceVersion, KubernetesMaintenanceClient api) {
        require(resourceVersion != null && resourceVersion.matches("[\\x21-\\x7e]{1,256}"));
        var prior = repository.inspect(request);
        if (!"DRAINING".equals(prior.state())) {
            require(!"NOT_STARTED".equals(prior.state()));
            return prior;
        }
        var selected = repository.selected(request);
        var original = repository.original(request, selected);
        var saved = repository.loadState(request);
        require(repository.planVersion(request, saved) == 2);
        verifyProtection(selected, api);
        var placement = map(original.getResourceHandle().getValue().get("placement"));
        var pod = api.get("pods", selected.registration().namespace(), (String) placement.get("podName")).toCompletableFuture().join();
        require(pod != null);
        String finalizer = finalizer(request, original);
        var retained = saved.get("reclamationBaseline") == null ? null : repository.baseline(saved);
        if (retained != null && List.of(finalizer).equals(map(pod.get("metadata")).get("finalizers"))) {
            verifyPod(original, pod, resourceVersion, List.of(finalizer));
            return repository.inspect(request);
        }
        verifyPod(original, pod, resourceVersion, List.of());
        var observed = api.reclamationBaseline(original, selected, finalizer, Instant.now());
        repository.recordBaseline(request, selected, observed, finalizer);
        patchFinalizer(request, selected, original, pod, "ADD", api);
        return repository.inspect(request);
    }

    // 【補足】回収完了の段階。既に RELEASED なら何もしない。
    // DRAINING 中なら、削除試行があることを確認したうえで後片付けの受領証を観測・記録する。
    // Pod がまだ存在する場合は、それが元の Pod で削除中（deletionTimestamp あり）であることを確認し、
    // 自分の finalizer を外す。外した後も Pod が残っていれば現状を返し、次回の呼び出しで再確認する。
    // Pod が消えていれば、受領証を証拠として所有権を解放する。
    public Status reclaim(Request request, KubernetesMaintenanceClient api) {
        var prior = repository.inspect(request);
        if ("RELEASED".equals(prior.state())) {
            return prior;
        }
        var selected = repository.selected(request);
        var original = repository.original(request, selected);
        var saved = repository.loadState(request);
        require(repository.planVersion(request, saved) == 2);
        var baseline = repository.baseline(saved);
        require(baseline.finalizer().equals(finalizer(request, original)));
        var placement = map(original.getResourceHandle().getValue().get("placement"));
        String namespace = selected.registration().namespace();
        String name = (String) placement.get("podName");
        if ("DRAINING".equals(saved.get("state"))) {
            require(repository.hasDeletionAttempts(request));
            verifyProtection(selected, api);
            var pod = api.get("pods", namespace, name).toCompletableFuture().join();
            var observed = api.reclamationReceipt(original, selected, baseline, pod, Instant.now());
            repository.recordCleanup(request, selected, baseline, observed, original);
        }
        saved = repository.loadState(request);
        var proof = repository.receipt(saved, original);
        var pod = api.get("pods", namespace, name).toCompletableFuture().join();
        if (pod != null) {
            var metadata = map(pod.get("metadata"));
            require(placement.get("podUid").equals(metadata.get("uid"))
                    && placement.get("podName").equals(metadata.get("name"))
                    && placement.get("namespace").equals(metadata.get("namespace"))
                    && metadata.get("deletionTimestamp") instanceof String
                    && digest(pod.get("spec")).equals(original.getResourceHandle().getValue().get("podSpecDigest")));
            Instant.parse((String) metadata.get("deletionTimestamp"));
            if (List.of(baseline.finalizer()).equals(metadata.get("finalizers"))) {
                patchFinalizer(request, selected, original, pod, "REMOVE", api);
            } else {
                require(empty(metadata.get("finalizers")));
            }
            if (api.get("pods", namespace, name).toCompletableFuture().join() != null) {
                return repository.inspect(request);
            }
        }
        return repository.release(request, selected, proof);
    }

    // 【補足】Pod の finalizer を JSON Patch で追加（ADD）または削除（REMOVE）する。
    // パッチ先頭の "test" 操作で UID・resourceVersion・現在の finalizers が想定どおりかを検査させ、
    // 途中で Pod が変わっていればパッチ全体が失敗するようにしている（楽観的排他制御）。
    // 試行を先に永続化（beginFinalizer）してから API を呼び、結果を completeFinalizer で記録する。
    private void patchFinalizer(
            Request request,
            ResidentWorkspace selected,
            RuntimeBindingRecord original,
            Map<String, Object> pod,
            String action,
            KubernetesMaintenanceClient api) {
        var metadata = map(pod.get("metadata"));
        String resourceVersion = (String) metadata.get("resourceVersion");
        require(resourceVersion != null && resourceVersion.matches("[\\x21-\\x7e]{1,256}"));
        String finalizer = finalizer(request, original);
        var before = metadata.get("finalizers");
        require("ADD".equals(action) ? empty(before) : List.of(finalizer).equals(before));
        var patch = new java.util.ArrayList<Map<String, Object>>();
        patch.add(Map.of("op", "test", "path", "/metadata/uid", "value", metadata.get("uid")));
        patch.add(Map.of("op", "test", "path", "/metadata/resourceVersion", "value", resourceVersion));
        if (before != null) {
            patch.add(Map.of("op", "test", "path", "/metadata/finalizers", "value", before));
        }
        patch.add(Map.of("op", "add", "path", "/metadata/finalizers", "value", "ADD".equals(action) ? List.of(finalizer) : List.of()));
        byte[] body = WorkspaceCsiRuntimeIdentity.bytes(patch);
        var attempt = repository.beginFinalizer(request, selected, original, finalizer, action, metadata, resourceVersion, body);
        KubernetesMaintenanceClient.DeleteResponse response = null;
        try {
            response = api.patchPodFinalizers(selected.registration().namespace(),
                    (String) map(original.getResourceHandle().getValue().get("placement")).get("podName"), body).toCompletableFuture().join();
        } catch (java.util.concurrent.CompletionException failure) {
            // Independent platform readback can recover the effect; this attempt stays UNKNOWN.
            // プラットフォームの状態を別経路で読み戻すことで処理の結果を
            // 確認できる場合があるが、この試行の状態は UNKNOWN のままとする。
        }
        var reply = response;
        repository.completeFinalizer(request, selected, attempt, reply);
    }

    private static void verifyProtection(
            ResidentWorkspace selected, KubernetesMaintenanceClient api) {
        api.verifyProtection(selected.registration(), selected.protection()).toCompletableFuture().join();
    }

    // 【補足】Pod が「退役対象として記録した元の Pod そのもの」で、正常稼働中であることを厳密に確認する。
    // 名前・namespace・UID・resourceVersion・spec のダイジェストが一致し、削除中でなく、所有者なし、
    // finalizers が期待どおり、Running で Pod IP が一致、コンテナが 1 つで ID・イメージが一致し、再起動 0 回で ready。
    private static void verifyPod(
            RuntimeBindingRecord original,
            Map<String, Object> pod,
            String resourceVersion,
            List<String> finalizers) {
        require(pod != null && "v1".equals(pod.get("apiVersion")) && "Pod".equals(pod.get("kind")));
        var placement = map(original.getResourceHandle().getValue().get("placement"));
        var metadata = map(pod.get("metadata"));
        require(placement.get("podName").equals(metadata.get("name")) && placement.get("namespace").equals(metadata.get("namespace"))
                && placement.get("podUid").equals(metadata.get("uid")) && resourceVersion.equals(metadata.get("resourceVersion"))
                && metadata.get("deletionTimestamp") == null && metadata.get("deletionGracePeriodSeconds") == null
                && empty(metadata.get("ownerReferences"))
                && (finalizers.isEmpty() ? empty(metadata.get("finalizers")) : finalizers.equals(metadata.get("finalizers")))
                && digest(pod.get("spec")).equals(original.getResourceHandle().getValue().get("podSpecDigest")));
        var status = map(pod.get("status"));
        require("Running".equals(status.get("phase")) && placement.get("podIp").equals(status.get("podIP"))
                && status.get("containerStatuses") instanceof List<?> containers && containers.size() == 1);
        var container = map(((List<?>) status.get("containerStatuses")).getFirst());
        require(placement.get("containerName").equals(container.get("name"))
                && placement.get("containerId").equals(container.get("containerID")) && placement.get("imageId").equals(container.get("imageID"))
                && Long.valueOf(0).equals(BrokerValues.exactLong(container.get("restartCount")))
                && Boolean.TRUE.equals(container.get("ready")) && map(container.get("state")).containsKey("running"));
    }

    // 【補足】この退役手順専用の finalizer 名。テナント・退役 ID・バインディング ID から決まるので、
    // 再実行しても同じ名前になり、他の手順の finalizer と衝突しない。
    private static String finalizer(Request request, RuntimeBindingRecord original) {
        return "qwen.ai/retirement-" + com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key(request.tenantId(), request.retirementId(), original.getBindingId()).substring(0, 40);
    }

    private static boolean empty(Object value) {
        return value == null || value instanceof List<?> list && list.isEmpty();
    }

    private static void require(boolean valid) {
        if (!valid) {
            throw unavailable();
        }
    }

    private static RuntimeBrokerException unavailable() {
        return new RuntimeBrokerException(409, "resident_retirement_unavailable", "Original idle Workspace maintenance is unavailable.", false);
    }
}
