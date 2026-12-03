package com.alibaba.qwen.code.managedagent.contracts.runtime;

// 【補足】このファイルの役割: Workspace CSI のランタイム構築時に観測した Kubernetes リソースの状態の「受領証」。
// 物理ボリュームキー、登録のリビジョン、namespace UID、PVC/PV の resourceVersion、保護設定（ProtectionIdentity）を
// 記録し、後で状態が変わっていないかを照合するための証拠として使う【推測】。検証は持たない単純な record。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public record Receipt(
        String physicalKey,
        long registrationRevision,
        String namespaceUid,
        String pvcResourceVersion,
        String pvResourceVersion,
        ProtectionIdentity protection) {}
