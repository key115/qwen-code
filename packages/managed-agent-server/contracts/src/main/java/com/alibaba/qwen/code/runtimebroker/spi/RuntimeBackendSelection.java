package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;

import java.util.Set;

/** The configured execution backends, independent of classpath discovery. （設定で選ばれた実行バックエンドの集合。クラスパス上で何が見つかるかとは無関係に決まる。） */
// 【補足】このファイルの役割: 設定（ManagedAgentSettings）から、有効にすべきプロビジョナー種別の集合を決める。
// 判定ルール:
// 1. Runtime Broker が無効 → 空集合。
// 2. 主プロビジョナーが ssh-process → SSH ノード設定が必須で、{ssh-process} のみ。
// 3. SSH ノードが設定されている → 主プロビジョナーは local-process 限定で、{local-process, ssh-process}。
// 4. それ以外 → {主プロビジョナー} のみ。
// 矛盾する設定は起動時に IllegalStateException で失敗させ、誤設定のまま動かないようにする。
// `var` は Java 10 の局所変数型推論（TypeScript の const/let の型推論に近い）。
public record RuntimeBackendSelection(Set<String> kinds) {
    public RuntimeBackendSelection {
        kinds = Set.copyOf(kinds);
    }

    public static RuntimeBackendSelection from(ManagedAgentSettings settings) {
        var broker = settings.getRuntimeBroker();
        if (!broker.isEnabled()) {
            return new RuntimeBackendSelection(Set.of());
        }
        String primary = broker.getProvisioner();
        boolean nodes = !broker.getSsh().getNodes().isEmpty();
        if (RuntimeProviderKinds.SSH_PROCESS.equals(primary)) {
            if (!nodes) {
                throw new IllegalStateException("SSH Runtime requires configured nodes");
            }
            return new RuntimeBackendSelection(Set.of(primary));
        }
        if (nodes) {
            if (!RuntimeProviderKinds.LOCAL_PROCESS.equals(primary)) {
                throw new IllegalStateException("SSH nodes require local-process or ssh-process provisioning");
            }
            return new RuntimeBackendSelection(Set.of(primary, RuntimeProviderKinds.SSH_PROCESS));
        }
        return new RuntimeBackendSelection(Set.of(primary));
    }

    public boolean includes(String kind) {
        return kinds.contains(kind);
    }
}
