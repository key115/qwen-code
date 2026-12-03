package com.alibaba.qwen.code.runtimebroker.provisioning.kubernetes;

import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.spi.KubernetesRuntimeClient;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.function.Consumer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: WorkspaceCsiResourceGuard（runtime-kubernetes/.../WorkspaceCsiResourceGuard.java）の単体テスト。
// このガードは Pod を起動する前に、Kubernetes 上の次のオブジェクトが「登録どおり・改ざんなし」であることを読み取りだけで確かめる:
// - PVC（PersistentVolumeClaim）と PV（PersistentVolume）: UID・束縛先・アクセスモード・CSI ドライバー/ハンドル等が一致し Bound であること。
// - Namespace: 削除中でなく、Pod Security が restricted であること。
// - ValidatingAdmissionPolicy と その Binding（保護ポリシー）: 弱められておらず、型チェック済みであること。
// どれか 1 つでも違えば workspace_csi_protection_unavailable（再試行不可）で拒否し、一時的な API 障害だけ再試行可とする。
// モック: Api クラスは KubernetesRuntimeClient のテスト用実装で、objects に正常なオブジェクト一式を持ち、
// 読み取り回数を数える。テストは 1 オブジェクトの 1 フィールドだけ壊して拒否されることを確認するパターンが中心。
class WorkspaceCsiResourceGuardTest {
    // 【補足】期待値となる CSI 登録情報（テナント・ストレージ・クラスタ・namespace・PVC/PV 名と UID・ドライバー・ハンドル等）と、
    // 保護リソースの ID（namespace UID、ポリシー名/UID/世代、Binding 名/UID/世代）。
    private final WorkspaceCsiRegistration registration = new WorkspaceCsiRegistration("tenant", "storage",
            "cluster", "runtime", "claim", "pvc-uid", "volume", "pv-uid", "diskplugin.csi.alibabacloud.com",
            "opaque-handle", "backend", "serial", "/workspace", 1);
    private final com.alibaba.qwen.code.managedagent.contracts.runtime.ProtectionIdentity protection =
            new com.alibaba.qwen.code.managedagent.contracts.runtime.ProtectionIdentity("ns-uid", "protect", "policy-uid", 2,
                    "protect-binding", "binding-uid", 1);

    // 【補足】正常系: 検証が成功し、レシートに物理キー・登録リビジョン・namespace UID が入る。
    // 読み取りは計 7 回（PVC・PV・namespace 各 1 回、ポリシーと Binding は各 2 回）。保護リソースを
    // ストレージ確認の前後で 2 回読み、その間に作り直されて（incarnation が変わって）いないことを確かめている。
    // 作成系 API は一度も呼ばない。クラスタ名が登録と異なる場合はコンストラクタで拒否。
    @Test
    void corroboratesExactBoundObjectsAndRechecksBothProtectionIncarnations() {
        var api = new Api();
        var receipt = guard(api).verify().toCompletableFuture().join();
        assertThat(receipt.physicalKey()).isEqualTo(registration.physicalKey());
        assertThat(receipt.registrationRevision()).isEqualTo(1);
        assertThat(receipt.namespaceUid()).isEqualTo("ns-uid");
        assertThat(api.reads).isEqualTo(7);
        assertThat(api.policyReads).isEqualTo(2);
        assertThat(api.bindingReads).isEqualTo(2);
        assertThat(api.creates).isZero();
        assertThatThrownBy(() -> new WorkspaceCsiResourceGuard(api, "another-cluster", registration, protection))
                .isInstanceOf(RuntimeBrokerException.class);
    }

    // 【補足】ストレージと namespace の改ざん・置き換えを拒否することを検証する:
    // - 全 5 種: UID が別物（同名で作り直された）、削除予定（deletionTimestamp あり）、resourceVersion 欠落、オブジェクト不在。
    // - PVC の束縛先 PV 名違い。PVC/PV のアクセスモードが ReadWriteOncePod 以外、Block モード、Bound 以外。
    // - PV の claimRef（どの PVC に束縛されているか）や CSI 設定（ドライバー・ハンドル・ファイルシステム・readOnly）の不一致、
    //   hostPath の追加（ホストの / をマウントされる危険）。
    // - namespace が Terminating、Pod Security が privileged に緩められている。
    @Test
    void rejectsReplacementWrongBindingModesDriverHandleFilesystemAndNamespace() {
        for (String resource : List.of("persistentvolumeclaims", "persistentvolumes", "namespaces",
                "validatingadmissionpolicies", "validatingadmissionpolicybindings")) {
            reject(resource, object -> nested(object, "metadata").put("uid", "replacement"));
            reject(resource, object -> nested(object, "metadata").put("deletionTimestamp", "2026-10-02T00:00:00Z"));
            reject(resource, object -> nested(object, "metadata").remove("resourceVersion"));
            var absent = new Api();
            absent.objects.remove(resource);
            refused(absent);
        }
        reject("persistentvolumeclaims", object -> nested(object, "spec").put("volumeName", "different"));
        for (String resource : List.of("persistentvolumeclaims", "persistentvolumes")) {
            reject(resource, object -> nested(object, "spec").put("accessModes", List.of("ReadWriteOnce")));
            reject(resource, object -> nested(object, "spec").put("volumeMode", "Block"));
            reject(resource, object -> nested(object, "status").put("phase", "Pending"));
        }
        for (String field : List.of("namespace", "name", "uid", "kind", "apiVersion")) {
            reject("persistentvolumes", object -> nested(object, "spec", "claimRef").put(field, "foreign"));
        }
        for (String field : List.of("driver", "volumeHandle", "fsType", "readOnly")) {
            reject("persistentvolumes", object -> nested(object, "spec", "csi").put(field, "foreign"));
        }
        reject("persistentvolumes", object -> nested(object, "spec").put("hostPath", Map.of("path", "/")));
        reject("namespaces", object -> nested(object, "status").put("phase", "Terminating"));
        reject("namespaces", object -> nested(object, "metadata", "labels").put("pod-security.kubernetes.io/enforce", "privileged"));
    }

    // 【補足】保護ポリシーの弱体化・未反映を拒否することを検証する:
    // - ポリシー: failurePolicy=Ignore（失敗時に素通り）、検証式が空、世代の不一致、observedGeneration が古い
    //   （API サーバーが最新版をまだ反映していない）、typeChecking 欠落、式の警告あり。
    // - Binding: validationActions が Audit（記録だけで拒否しない）、参照ポリシー名違い。
    // - ストレージ読み取りの最中（namespace 読み取り直後）にポリシー/Binding の世代が変わった場合。
    // - 403 など再試行不可の API エラー。
    @Test
    void rejectsPolicyWeakeningStaleTypeCheckingAndChangeDuringStorageReads() {
        reject("validatingadmissionpolicies", object -> nested(object, "spec").put("failurePolicy", "Ignore"));
        reject("validatingadmissionpolicies", object -> nested(object, "spec").put("validations", List.of()));
        reject("validatingadmissionpolicies", object -> nested(object, "metadata").put("generation", 3));
        reject("validatingadmissionpolicies", object -> nested(object, "status").put("observedGeneration", 1));
        reject("validatingadmissionpolicies", object -> nested(object, "status").remove("typeChecking"));
        reject("validatingadmissionpolicies", object -> nested(object, "status", "typeChecking")
                .put("expressionWarnings", List.of(Map.of("warning", "invalid expression"))));
        reject("validatingadmissionpolicybindings", object -> nested(object, "spec").put("validationActions", List.of("Audit")));
        reject("validatingadmissionpolicybindings", object -> nested(object, "spec").put("policyName", "different"));
        for (String resource : List.of("validatingadmissionpolicies", "validatingadmissionpolicybindings")) {
            var api = new Api();
            api.afterStorage = () -> nested(api.objects.get(resource), "metadata").put("generation", 4);
            refused(api);
        }
        var denied = new Api();
        denied.failure = new RuntimeBrokerException(403, "denied", "sensitive body", false);
        refused(denied);
    }

    // 【補足】API の一時障害（429/503）は、同期的な例外でも非同期の失敗でも、503 workspace_csi_protection_unavailable
    // （再試行可）に変換されることを検証する。元の例外（cause）・詳細・本文やボリュームハンドルなどの機密情報は含めない。
    // 403 は再試行不可として扱う。
    @Test
    void preservesRetryabilityWithoutExposingUpstreamFailure() {
        for (boolean synchronous : List.of(false, true)) {
            for (int status : List.of(429, 503)) {
                var api = new Api();
                api.synchronousFailure = synchronous;
                api.failure = new RuntimeBrokerException(status, "runtime_kubernetes_api_failed",
                        "sensitive body opaque-handle", true, new IllegalStateException("sensitive cause"));
                assertThatThrownBy(() -> guard(api).verify().toCompletableFuture().join())
                        .hasCauseInstanceOf(RuntimeBrokerException.class).satisfies(error -> {
                            var cause = (RuntimeBrokerException) error.getCause();
                            assertThat(cause.getStatusCode()).isEqualTo(503);
                            assertThat(cause.getCode()).isEqualTo("workspace_csi_protection_unavailable");
                            assertThat(cause.isRetryable()).isTrue();
                            assertThat(cause.getCause()).isNull();
                            assertThat(cause.getDetails()).isEmpty();
                            assertThat(cause.toString()).doesNotContain("sensitive body", "opaque-handle", "sensitive cause");
                        });
                assertThat(api.creates).isZero();
            }
            var denied = new Api();
            denied.synchronousFailure = synchronous;
            denied.failure = new RuntimeBrokerException(403, "denied", "sensitive body", false);
            refused(denied);
        }
    }

    private WorkspaceCsiResourceGuard guard(Api api) {
        return new WorkspaceCsiResourceGuard(api, "cluster", registration, protection);
    }

    // 【補足】reject: 正常な Api を作り、指定リソースのオブジェクトに mutation（改変処理）を適用してから拒否を確認する。
    // refused: 検証が workspace_csi_protection_unavailable・再試行不可で失敗し、機密文字列を含まず、作成 API も呼ばないことを確認する。
    private void reject(String resource, Consumer<Map<String, Object>> mutation) {
        var api = new Api();
        mutation.accept(api.objects.get(resource));
        refused(api);
    }

    private void refused(Api api) {
        assertThatThrownBy(() -> guard(api).verify().toCompletableFuture().join())
                .hasCauseInstanceOf(RuntimeBrokerException.class).satisfies(error -> {
                    var cause = (RuntimeBrokerException) error.getCause();
                    assertThat(cause.getCode()).isEqualTo("workspace_csi_protection_unavailable");
                    assertThat(cause.isRetryable()).isFalse();
                    assertThat(cause.toString()).doesNotContain("opaque-handle", "sensitive body");
                });
        assertThat(api.creates).isZero();
    }

    // 【補足】KubernetesRuntimeClient の手書きスタブ（偽 API）。
    // - objects: リソース種別 → 返すオブジェクト（JSON を Map で表現）。コンストラクタで正常な一式を用意する。
    //   ポリシーと Binding は本番コード（WorkspaceCsiResourceGuard.policy()/binding()）が生成する定義に UID 等を足したもの。
    // - afterStorage: namespace を読んだ直後に実行するフック（読み取り途中の変更を再現する）。
    // - failure / synchronousFailure: 設定されていれば読み取りを例外送出（同期）または失敗 Future（非同期）にする。
    // - get() は PVC の取得だけを想定し、それ以外の引数ならテスト失敗にする。create() は呼ばれたら即失敗。
    private final class Api implements KubernetesRuntimeClient {
        private final Map<String, Map<String, Object>> objects = new LinkedHashMap<>();
        private int reads;
        private int creates;
        private int policyReads;
        private int bindingReads;
        private Runnable afterStorage = () -> {};
        private RuntimeBrokerException failure;
        private boolean synchronousFailure;

        private Api() {
            objects.put("persistentvolumeclaims", object("PersistentVolumeClaim", "claim", "runtime", "pvc-uid",
                    Map.of("volumeName", "volume", "volumeMode", "Filesystem", "accessModes", List.of("ReadWriteOncePod"))));
            objects.put("persistentvolumes", object("PersistentVolume", "volume", null, "pv-uid",
                    Map.of("volumeMode", "Filesystem", "accessModes", List.of("ReadWriteOncePod"),
                            "claimRef", Map.of("apiVersion", "v1", "kind", "PersistentVolumeClaim", "name", "claim",
                                    "namespace", "runtime", "uid", "pvc-uid"),
                            "csi", Map.of("driver", registration.driver(), "volumeHandle", "opaque-handle", "fsType", "ext4"))));
            var namespace = object("Namespace", "runtime", null, "ns-uid", Map.of());
            nested(namespace, "metadata").put("labels", new LinkedHashMap<>(Map.of(
                    "pod-security.kubernetes.io/enforce", "restricted", "pod-security.kubernetes.io/enforce-version", "v1.36")));
            nested(namespace, "status").put("phase", "Active");
            objects.put("namespaces", namespace);
            var policy = copy(WorkspaceCsiResourceGuard.policy(registration, "protect"));
            nested(policy, "metadata").putAll(Map.of("uid", "policy-uid", "generation", 2, "resourceVersion", "12"));
            policy.put("status", new LinkedHashMap<>(Map.of("observedGeneration", 2, "typeChecking", new LinkedHashMap<>())));
            objects.put("validatingadmissionpolicies", policy);
            var binding = copy(WorkspaceCsiResourceGuard.binding("protect", "protect-binding"));
            nested(binding, "metadata").putAll(Map.of("uid", "binding-uid", "generation", 1, "resourceVersion", "13"));
            objects.put("validatingadmissionpolicybindings", binding);
        }

        @Override
        public CompletionStage<Map<String, Object>> get(String resource, String namespace, String name) {
            assertThat(resource).isEqualTo("persistentvolumeclaims");
            assertThat(namespace).isEqualTo("runtime");
            assertThat(name).isEqualTo("claim");
            return read(resource);
        }

        @Override
        public CompletionStage<Map<String, Object>> getCluster(String resource, String name) {
            if (resource.equals("validatingadmissionpolicies")) {
                policyReads++;
            } else if (resource.equals("validatingadmissionpolicybindings")) {
                bindingReads++;
            }
            var result = read(resource);
            if (resource.equals("namespaces")) {
                afterStorage.run();
            }
            return result;
        }

        private CompletionStage<Map<String, Object>> read(String resource) {
            reads++;
            if (failure != null && synchronousFailure) {
                throw failure;
            }
            return failure == null ? CompletableFuture.completedFuture(objects.get(resource))
                    : CompletableFuture.failedFuture(failure);
        }

        @Override
        public CompletionStage<Map<String, Object>> create(String resource, String namespace, Map<String, Object> body) {
            creates++;
            throw new AssertionError("Guard must not create resources");
        }
    }

    private static Map<String, Object> object(String kind, String name, String namespace, String uid, Map<String, Object> spec) {
        var metadata = new LinkedHashMap<String, Object>(Map.of("name", name, "uid", uid, "resourceVersion", "10"));
        if (namespace != null) {
            metadata.put("namespace", namespace);
        }
        return copy(Map.of("apiVersion", "v1", "kind", kind, "metadata", metadata, "spec", spec,
                "status", Map.of("phase", "Bound")));
    }

    // 【補足】Map.of() は不変（immutable）なので、Jackson で変換して変更可能な入れ子の Map（ディープコピー）にする。
    // テストでフィールドを書き換えられるようにするため。
    private static Map<String, Object> copy(Map<String, Object> object) {
        return new ObjectMapper().convertValue(object, new TypeReference<>() { });
    }

    // 【補足】nested(object, "spec", "csi") のようにキーをたどって入れ子の Map を取り出すヘルパー（例: object.spec.csi）。
    @SuppressWarnings("unchecked")
    private static Map<String, Object> nested(Map<String, Object> object, String... path) {
        Map<String, Object> current = object;
        for (String field : path) {
            current = (Map<String, Object>) current.get(field);
        }
        return current;
    }
}
