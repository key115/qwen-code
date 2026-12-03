package com.alibaba.qwen.code.managedagent.contracts.runtime;

import java.util.Objects;

import static com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity.dns;
import static com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity.require;
import static com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity.uuid;

// 【補足】このファイルの役割: ワーカー Pod に配布する成果物（ConfigMap）の識別情報。
// ConfigMap 名（DNS 形式）、UID（UUID 形式）、内容の SHA-256（小文字 16 進 64 桁）を検証して保持する。
// 中身の改ざん・差し替えを検出するために、名前だけでなく UID とハッシュも固定している【推測】。
// runtime-kubernetes の WorkspaceCsiRuntimeProvisioner などで使われる。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public record WorkerArtifact(String configMapName, String uid, String sha256) {
    public WorkerArtifact {
        dns(Objects.requireNonNull(configMapName));
        uuid(Objects.requireNonNull(uid));
        require(sha256 != null && sha256.matches("[0-9a-f]{64}"));
    }
}
