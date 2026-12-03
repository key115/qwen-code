package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;

import java.util.Map;

/** Saved remote directory identity and marker supplied by the storage registry. （ストレージ登録簿から提供される、保存済みリモートディレクトリの識別情報とマーカー。） */
// 【補足】このファイルの役割: SSH ノード上の Workspace ディレクトリが「登録したときと同じもの」かを確認するための情報。
// registration には identity（ディレクトリ識別情報）、marker（ディレクトリ内に置いた目印ファイルの内容と推測）、
// qwenVersion が含まれ、identity.root と marker.root が mountRoot と一致し、marker.storageId が storageId と
// 一致しなければ登録不完全として拒否する。ディレクトリの差し替え等による取り違えを防ぐ。
public record SshRuntimeStorage(String nodeId, String storageId, String mountRoot,
        Map<String, Object> registration) {
    public SshRuntimeStorage {
        BrokerValues.requireId(nodeId, "nodeId");
        ManagedContextProtocol.storageId(storageId);
        if (mountRoot == null || !mountRoot.startsWith("/") || registration == null
                || !(registration.get("identity") instanceof Map<?, ?> identity)
                || !(registration.get("marker") instanceof Map<?, ?> marker)
                || !(registration.get("qwenVersion") instanceof String qwenVersion) || qwenVersion.isBlank()
                || !mountRoot.equals(identity.get("root")) || !mountRoot.equals(marker.get("root"))
                || !storageId.equals(marker.get("storageId"))) {
            throw new IllegalArgumentException("SSH storage registration is incomplete");
        }
        registration = BrokerValues.immutableMap(registration);
    }
}
