package com.alibaba.qwen.code.runtimebroker;

// 【補足】このファイルの役割: Runtime のライフサイクル操作（停止・再起動など）を行う権限を、
// 1 リクエストの間だけ表す値オブジェクト。HTTP ヘッダー（下の定数 2 つ）で受け渡され、
// server の runtimebroker/http/RuntimeBrokerHttpProtocol.java や
// api/ManagedSessionStoreController.java などで読み取られる。
// - operationId: どのライフサイクル操作に属するリクエストかを示す ID
// - claimGeneration: 操作権を取得（claim）した世代番号。古い世代の要求を弾くフェンシング（fencing）に使う。
//   世代が新しい操作が来たら古い操作の要求は無効になる、という排他制御の考え方。

/** Request-scoped authority; never part of persisted Runtime identity. （リクエスト単位の権限。永続化される Runtime の識別情報には決して含めない） */
public record RuntimeLifecycleAuthority(String operationId, long claimGeneration) {
    public static final String OPERATION_HEADER = "X-Qwen-Lifecycle-Operation-Id";
    public static final String GENERATION_HEADER = "X-Qwen-Lifecycle-Claim-Generation";

    // 【補足】record の「コンパクトコンストラクタ」。引数リストを省略した形で、生成時の検証だけを書ける。
    // operationId は空でなく、パスに埋め込んでも安全な文字だけであること、世代は 1 以上であることを保証する。
    public RuntimeLifecycleAuthority {
        BrokerValues.requirePathSafe(BrokerValues.requireId(operationId, "operationId"), "operationId");
        if (claimGeneration < 1) {
            throw new IllegalArgumentException("Lifecycle claim generation must be positive");
        }
    }
}
