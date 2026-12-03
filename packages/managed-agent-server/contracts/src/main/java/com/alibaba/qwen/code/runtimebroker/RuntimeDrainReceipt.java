package com.alibaba.qwen.code.runtimebroker;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

// 【補足】このファイルの役割: 元の Runtime ワーカー 1 台が「正常に停止・退役した」ことの信頼できる証明（drain receipt）。
// 「ジャーナル（実行記録）が失われた」ことの証明（RuntimeRecoveryEvidence の JOURNAL_LOST）とは別物で、
// こちらはワーカーが書き込みを止めて安全に片付いたことを示す。DB には toJson() の JSON で保存され、
// fromJson() で復元される。
// executionMode / stopScope は拡張機能（extension）用 Runtime のみが持つ項目で、組み合わせは次の 2 通りだけ:
//   - "linux-cgroup" ならプロセスツリー全体（"process_tree"）を停止
//   - "developer-process-group" ならプロセスグループ（"process_group"）を停止
// 通常の Runtime では両方 null（JSON の version=1）、拡張用は version=2。

/** Trusted proof of clean retirement of one original worker, not journal loss. （元のワーカー 1 台がきれいに退役したことの信頼できる証明。ジャーナル喪失の証明ではない） */
public record RuntimeDrainReceipt(String bindingId, long generation,
        String provisionRequestId, RuntimeResourceHandle resourceHandle,
        Instant stoppedAt, String executionMode, String stopScope) {
    // 【補足】拡張機能用の項目を持たない、通常 Runtime 向けの補助コンストラクタ。
    public RuntimeDrainReceipt(String bindingId, long generation, String provisionRequestId,
            RuntimeResourceHandle resourceHandle, Instant stoppedAt) {
        this(bindingId, generation, provisionRequestId, resourceHandle, stoppedAt, null, null);
    }

    // 【補足】コンパクトコンストラクタでの検証。executionMode と stopScope は「両方 null」か
    // 「上記 2 通りの正しい組み合わせ」のどちらかでなければならない。
    public RuntimeDrainReceipt {
        if (executionMode == null ? stopScope != null
                : !("linux-cgroup".equals(executionMode) && "process_tree".equals(stopScope)
                    || "developer-process-group".equals(executionMode) && "process_group".equals(stopScope))) {
            throw new IllegalArgumentException("Invalid extension drain receipt scope");
        }
        BrokerValues.requireBindingId(bindingId, "bindingId");
        BrokerValues.requireId(provisionRequestId, "provisionRequestId");
        if (generation <= 0 || resourceHandle == null || stoppedAt == null) {
            throw new IllegalArgumentException("Drain receipt is incomplete");
        }
    }

    // 【補足】この証明が指定バインディング（Runtime の割り当て記録）に対するものかを判定する。
    // 1. バインディングの権限ダイジェストが拡張機能用なら、実行モードと停止範囲が一致していること
    //    （拡張用でないのに executionMode を持つ証明は不一致）
    // 2. bindingId・世代（generation）・払い出し要求 ID が一致し、リソースハンドルも（記録があれば）一致すること
    // 古い世代や別の Runtime の証明を誤って受け入れないための照合。
    public boolean matches(RuntimeBindingRecord binding) {
        String digest = binding.getRequest().getScope().getCapabilityDigest();
        boolean extended = ManagedExtensionExecutionProfile.admits(digest);
        if (extended) {
            if (!ManagedExtensionExecutionProfile.mode(digest).equals(executionMode)
                    || !("linux-cgroup".equals(executionMode) ? "process_tree" : "process_group").equals(stopScope)) {
                return false;
            }
        } else if (executionMode != null || stopScope != null) {
            return false;
        }
        return bindingId.equals(binding.getBindingId()) && generation == binding.getGeneration()
                && binding.getProvisionSeed() != null
                && provisionRequestId.equals(binding.getProvisionSeed().getProvisionRequestId())
                && (binding.getResourceHandle() == null || resourceHandle.equals(binding.getResourceHandle()));
    }

    public String toJson() {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("version", executionMode == null ? 1 : 2);
        value.put("bindingId", bindingId);
        value.put("generation", generation);
        value.put("provisionRequestId", provisionRequestId);
        value.put("handleKind", resourceHandle.getKind());
        value.put("handleVersion", resourceHandle.getVersion());
        value.put("handle", resourceHandle.toJson());
        value.put("stoppedAt", stoppedAt.toString());
        if (executionMode != null) {
            value.put("executionMode", executionMode);
            value.put("stopScope", stopScope);
        }
        return new String(JsonCodec.encode(value), StandardCharsets.UTF_8);
    }

    // 【補足】DB 保存形式の JSON から復元する。version ごとにキー集合が完全一致することを要求し、
    // 未知のキーや欠けたキーがある JSON は拒否する（壊れた・改ざんされたデータの検出）。
    public static RuntimeDrainReceipt fromJson(String json) {
        if (json == null) {
            return null;
        }
        var value = JsonCodec.parseObject(json.getBytes(StandardCharsets.UTF_8), "Runtime drain receipt");
        boolean extended = Integer.valueOf(2).equals(value.get("version"));
        if (extended && (!Set.of("linux-cgroup", "developer-process-group").contains(value.get("executionMode"))
                || !("linux-cgroup".equals(value.get("executionMode")) ? "process_tree" : "process_group").equals(value.get("stopScope")))) {
            throw new IllegalArgumentException("Invalid extension stop scope");
        }
        if (extended ? !value.keySet().equals(Set.of("version", "bindingId", "generation", "provisionRequestId", "handleKind", "handleVersion", "handle", "stoppedAt", "executionMode", "stopScope")) : !Integer.valueOf(1).equals(value.get("version")) || !value.keySet().equals(Set.of("version", "bindingId", "generation", "provisionRequestId", "handleKind", "handleVersion", "handle", "stoppedAt"))) {
            throw new IllegalArgumentException("Unsupported drain receipt");
        }
        return new RuntimeDrainReceipt((String) value.get("bindingId"),
                ((Number) value.get("generation")).longValue(), (String) value.get("provisionRequestId"),
                RuntimeResourceHandle.fromJson((String) value.get("handleKind"),
                        ((Number) value.get("handleVersion")).intValue(), (String) value.get("handle")),
                Instant.parse((String) value.get("stoppedAt")), extended ? (String) value.get("executionMode") : null, extended ? (String) value.get("stopScope") : null);
    }
}
