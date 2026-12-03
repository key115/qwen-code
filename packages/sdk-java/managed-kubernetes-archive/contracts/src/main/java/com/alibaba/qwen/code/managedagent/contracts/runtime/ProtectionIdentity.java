package com.alibaba.qwen.code.managedagent.contracts.runtime;

import java.util.List;

// 【補足】このファイルの役割: ワークスペース用ボリュームを保護する Kubernetes リソース
// （ポリシーとそのバインディング）の識別情報。名前・UID・generation（世代番号）を組で保持し、
// 保護設定が想定どおりの版のまま存在することを確認するために使う【推測】。
// コンパクトコンストラクタで、空・253 文字超・空白/制御文字を含む値、generation < 1 を拒否する。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public record ProtectionIdentity(String namespaceUid, String policyName, String policyUid,
            long policyGeneration, String bindingName, String bindingUid, long bindingGeneration) {
    public ProtectionIdentity {
        for (String value : List.of(namespaceUid, policyName, policyUid, bindingName, bindingUid)) {
            if (value.isBlank()
                    || value.length() > 253
                    || value.codePoints().anyMatch(point -> point < 33)) {
                throw new IllegalArgumentException("Invalid CSI protection identity");
            }
        }
        if (policyGeneration < 1 || bindingGeneration < 1) {
            throw new IllegalArgumentException("Invalid CSI protection generation");
        }
    }
}
