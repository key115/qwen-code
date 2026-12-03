package com.alibaba.qwen.code.runtimebroker;

import java.net.URI;

// 【補足】このファイルの役割: 「この Runtime に今この瞬間リクエストを送ってよい」ことを表す貸与（lease）情報。
// Runtime（リモートで動く qwen ワーカープロセス）の接続先 URL と認証トークン、
// および leaseId/epoch によるフェンシング（fencing: 古い所有者からの操作を弾く仕組み）識別子を持つ。
// RuntimeTransport の各メソッド（実行・中断・状態取得など）の第 1 引数として渡され、
// HTTP 実装（runtime-http の HttpRuntimeTransport）が endpoint と token を使って通信する。
// epoch は Runtime が作り直されるたびに増える世代番号で、古い epoch での要求は Runtime 側で拒否される【推測】。

/** One attested Runtime endpoint and its immutable fencing identity. （attest（正当性確認）済みの Runtime エンドポイント 1 つと、その不変なフェンシング識別情報） */
public final class RuntimeLease {
    private final String runtimeInstanceId;
    private final URI endpoint;
    private final String token;
    private final String leaseId;
    private final long epoch;

    public RuntimeLease(String runtimeInstanceId, URI endpoint, String token,
            String leaseId, long epoch) {
        this.runtimeInstanceId = BrokerValues.requireRuntimeIdentity(runtimeInstanceId,
                "runtimeInstanceId");
        // 【補足】endpoint はパスやクエリを含まない「オリジン」（scheme://host:port）だけであることを要求する。
        this.endpoint = BrokerValues.requireOrigin(endpoint, "endpoint");
        this.token = BrokerValues.requireId(token, "token");
        this.leaseId = BrokerValues.requireRuntimeIdentity(leaseId, "leaseId");
        if (epoch < 0) {
            throw new IllegalArgumentException("epoch must be non-negative");
        }
        this.epoch = epoch;
    }

    public String getRuntimeInstanceId() {
        return runtimeInstanceId;
    }

    public URI getEndpoint() {
        return endpoint;
    }

    public String getToken() {
        return token;
    }

    public String getLeaseId() {
        return leaseId;
    }

    public long getEpoch() {
        return epoch;
    }
}
