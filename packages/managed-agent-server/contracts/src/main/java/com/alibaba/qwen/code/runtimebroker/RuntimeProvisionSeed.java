package com.alibaba.qwen.code.runtimebroker;

import java.security.SecureRandom;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

// 【補足】このファイルの役割: 物理 Runtime を起動する「前」に Broker が決めておく識別情報と認証トークン（シード）。
// 流れ:
// 1. Broker が create(bindingId, generation) でシードを作り、encode() で DB に保存する
// 2. プロビジョナーはこのシードの値（Runtime ID・leaseId・epoch・token）を使って Runtime を起動する
// 3. Broker が再起動した後でも、DB のシードを decode() し、Runtime の attestation や RuntimeLease と
//    matches() で照合することで「同じ Runtime だ」と証明できる
// 起動前に ID を決めておくことで、起動途中で Broker が落ちても二重起動や取り違えを防げる。

/**
 * Credentials fixed before one physical Runtime is provisioned.
 *
 * <p>Durable encoding stays with the later reconcile slice. Attestation only
 * needs the identity this seed already binds.
 *
 * 日本語
 * 物理 Runtime 1 台を払い出す前に確定させる資格情報。
 *
 * <p>永続化用のエンコード（形式の確定）は後続の reconcile（照合）の作業単位に任せる。
 * attestation に必要なのは、このシードが既に結び付けている識別情報だけである。
 */
public final class RuntimeProvisionSeed {
    private static final SecureRandom RANDOM = new SecureRandom();

    private final String provisionRequestId;
    private final String provisionalRuntimeId;
    private final String gatewayIncarnation;
    private final String leaseId;
    private final long epoch;
    private final String token;

    public RuntimeProvisionSeed(String provisionRequestId,
            String provisionalRuntimeId, String gatewayIncarnation,
            String leaseId, long epoch, String token) {
        this.provisionRequestId = BrokerValues.requireId(provisionRequestId,
                "provisionRequestId");
        this.provisionalRuntimeId = BrokerValues.requireId(
                provisionalRuntimeId, "provisionalRuntimeId");
        this.gatewayIncarnation = BrokerValues.requireId(gatewayIncarnation,
                "gatewayIncarnation");
        this.leaseId = BrokerValues.requireId(leaseId, "leaseId");
        if (epoch <= 0) {
            throw new IllegalArgumentException("epoch must be positive");
        }
        this.epoch = epoch;
        this.token = BrokerValues.requireId(token, "token");
    }

    /**
     * Creates fresh credentials bound to one binding generation, so a retried
     * provision for the same binding keeps a stable identity.
     *
     * 日本語
     * 1 つのバインディング世代に結び付いた新しい資格情報を作る。同じバインディングへの払い出しを
     * 再試行しても、識別情報が安定して変わらないようにするため。
     *
     * 【補足】provisionRequestId と gatewayIncarnation は "bindingId:generation"、Runtime ID は bindingId、
     * epoch は generation から決定的に作る（再試行しても同じ）。一方 leaseId（UUID）と token（32 バイトの
     * 暗号学的乱数を Base64URL 化）は毎回ランダム。
     */
    public static RuntimeProvisionSeed create(String bindingId,
            long generation) {
        String id = BrokerValues.requireBindingId(bindingId, "bindingId");
        if (generation <= 0) {
            throw new IllegalArgumentException("generation must be positive");
        }
        byte[] tokenBytes = new byte[32];
        RANDOM.nextBytes(tokenBytes);
        String provisionRequestId = id + ":" + generation;
        return new RuntimeProvisionSeed(provisionRequestId, id,
                provisionRequestId, UUID.randomUUID().toString(), generation,
                Base64.getUrlEncoder().withoutPadding()
                        .encodeToString(tokenBytes));
    }

    public String getProvisionRequestId() {
        return provisionRequestId;
    }

    public String getProvisionalRuntimeId() {
        return provisionalRuntimeId;
    }

    public String getGatewayIncarnation() {
        return gatewayIncarnation;
    }

    public String getLeaseId() {
        return leaseId;
    }

    public long getEpoch() {
        return epoch;
    }

    public String getToken() {
        return token;
    }

    // 【補足】リースがこのシードから作られたもの（leaseId・epoch・token・Runtime ID が一致）かを判定する。
    public boolean matches(RuntimeLease lease) {
        return lease != null && leaseId.equals(lease.getLeaseId())
                && epoch == lease.getEpoch()
                && token.equals(lease.getToken())
                && provisionalRuntimeId.equals(lease.getRuntimeInstanceId());
    }

    // 【補足】DB 保存用の JSON（6 フィールド）にする。token を含むため保存先の扱いに注意が必要な値。
    public byte[] encode() {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("provisionRequestId", provisionRequestId);
        value.put("provisionalRuntimeId", provisionalRuntimeId);
        value.put("gatewayIncarnation", gatewayIncarnation);
        value.put("leaseId", leaseId);
        value.put("epoch", epoch);
        value.put("token", token);
        return JsonCodec.encode(value);
    }

    // 【補足】encode() の逆。フィールド数がちょうど 6、epoch が正確な整数、各文字列が妥当であることを確認し、
    // 不正なら IllegalStateException（保存データの破損＝恒久的な異常）として扱う。
    public static RuntimeProvisionSeed decode(byte[] encoded) {
        Map<String, Object> value = JsonCodec.parseObject(encoded,
                "Runtime provision seed");
        if (value.size() != 6) {
            throw new IllegalStateException(
                    "Runtime provision seed is invalid");
        }
        Long parsedEpoch = BrokerValues.exactLong(value.get("epoch"));
        if (parsedEpoch == null) {
            throw new IllegalStateException(
                    "Runtime provision seed is invalid");
        }
        try {
            return new RuntimeProvisionSeed(required(value,
                    "provisionRequestId"), required(value,
                            "provisionalRuntimeId"), required(value,
                                    "gatewayIncarnation"), required(value,
                                            "leaseId"), parsedEpoch,
                    required(value, "token"));
        } catch (IllegalArgumentException exception) {
            throw new IllegalStateException(
                    "Runtime provision seed is invalid", exception);
        }
    }

    private static String required(Map<String, Object> value,
            String field) {
        Object raw = value.get(field);
        if (!(raw instanceof String)) {
            throw new IllegalStateException(
                    "Runtime provision seed is invalid");
        }
        return (String) raw;
    }

    @Override
    public boolean equals(Object candidate) {
        if (this == candidate) {
            return true;
        }
        if (!(candidate instanceof RuntimeProvisionSeed)) {
            return false;
        }
        RuntimeProvisionSeed other = (RuntimeProvisionSeed) candidate;
        return epoch == other.epoch
                && provisionRequestId.equals(other.provisionRequestId)
                && provisionalRuntimeId.equals(other.provisionalRuntimeId)
                && gatewayIncarnation.equals(other.gatewayIncarnation)
                && leaseId.equals(other.leaseId)
                && token.equals(other.token);
    }

    @Override
    public int hashCode() {
        return Objects.hash(provisionRequestId, provisionalRuntimeId,
                gatewayIncarnation, leaseId, epoch, token);
    }
}
