package com.alibaba.qwen.code.runtimebroker;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;

// 【補足】このファイルの役割: Runtime の復旧（recovery）判断に使う、プロビジョナー（Runtime を作る側）由来の証拠。
// 公開 API のリクエストからは決して受け付けず、信頼できる内部経路からのみ作られる。
// Fact（証拠が示す事実）:
//   - JOURNAL_LOST: Runtime の実行記録（ジャーナル）が失われた（実行結果を回収できない）
//   - WRITERS_STOPPED: 書き込みを行うプロセスが確実に停止した（以後ワークスペースが変更されない）
// matches() で払い出しシード・リソースハンドル・リースと突き合わせ、別の Runtime の証拠を誤用しないようにする。
// DB には toJson() の JSON（version=1, 14 キー）として保存される。

/** Trusted provisioner evidence, never accepted from a public request. （信頼できるプロビジョナー由来の証拠。公開リクエストからは決して受け付けない） */
public record RuntimeRecoveryEvidence(String evidenceId, Fact fact,
        String source, Instant observedAt, String hostDomain,
        String provisionRequestId, String runtimeInstanceId,
        String runtimeIncarnation, String leaseId, long epoch,
        RuntimeResourceHandle resourceHandle) {
    public enum Fact {
        JOURNAL_LOST,
        WRITERS_STOPPED
    }

    public RuntimeRecoveryEvidence {
        BrokerValues.requireId(evidenceId, "evidenceId");
        BrokerValues.requireId(source, "source");
        BrokerValues.requireId(hostDomain, "hostDomain");
        BrokerValues.requireId(provisionRequestId, "provisionRequestId");
        BrokerValues.requireId(runtimeInstanceId, "runtimeInstanceId");
        BrokerValues.requireId(runtimeIncarnation, "runtimeIncarnation");
        BrokerValues.requireId(leaseId, "leaseId");
        if (fact == null || observedAt == null || epoch <= 0
                || resourceHandle == null) {
            throw new IllegalArgumentException("Recovery evidence is incomplete");
        }
    }

    // 【補足】証拠の各 ID（払い出し要求 ID・Runtime ID・incarnation・lease・epoch・ハンドル）が
    // 現在のシード／ハンドル／リース（lease は null 可）とすべて一致するときだけ true。
    public boolean matches(RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
            RuntimeLease lease) {
        return seed != null
                && provisionRequestId.equals(seed.getProvisionRequestId())
                && runtimeInstanceId.equals(seed.getProvisionalRuntimeId())
                && runtimeIncarnation.equals(seed.getGatewayIncarnation())
                && leaseId.equals(seed.getLeaseId())
                && epoch == seed.getEpoch()
                && (lease == null || seed.matches(lease))
                && resourceHandle.equals(handle);
    }

    public String toJson() {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("version", 1);
        value.put("evidenceId", evidenceId);
        value.put("fact", fact.name());
        value.put("source", source);
        value.put("observedAt", observedAt.toString());
        value.put("hostDomain", hostDomain);
        value.put("provisionRequestId", provisionRequestId);
        value.put("runtimeInstanceId", runtimeInstanceId);
        value.put("runtimeIncarnation", runtimeIncarnation);
        value.put("leaseId", leaseId);
        value.put("epoch", epoch);
        value.put("handleKind", resourceHandle.getKind());
        value.put("handleVersion", resourceHandle.getVersion());
        value.put("handle", resourceHandle.toJson());
        return new String(JsonCodec.encode(value), StandardCharsets.UTF_8);
    }

    // 【補足】version が 1 でキー数が 14 ちょうどの JSON だけを受け付けて復元する。
    public static RuntimeRecoveryEvidence fromJson(String json) {
        if (json == null) {
            return null;
        }
        Map<String, Object> value = JsonCodec.parseObject(
                json.getBytes(StandardCharsets.UTF_8), "Runtime recovery evidence");
        if (!Objects.equals(value.get("version"), 1) || value.size() != 14) {
            throw new IllegalArgumentException("Unsupported recovery evidence");
        }
        return new RuntimeRecoveryEvidence((String) value.get("evidenceId"),
                Fact.valueOf((String) value.get("fact")),
                (String) value.get("source"),
                Instant.parse((String) value.get("observedAt")),
                (String) value.get("hostDomain"),
                (String) value.get("provisionRequestId"),
                (String) value.get("runtimeInstanceId"),
                (String) value.get("runtimeIncarnation"),
                (String) value.get("leaseId"),
                ((Number) value.get("epoch")).longValue(),
                RuntimeResourceHandle.fromJson((String) value.get("handleKind"),
                        ((Number) value.get("handleVersion")).intValue(),
                        (String) value.get("handle")));
    }
}
