package com.alibaba.qwen.code.runtimebroker;

// 【補足】このファイルの役割: Harness（エージェント本体。TypeScript 側の qwen の会話セッション）が所有する、
// 論理的な「ツール実行セッション」を表す不変オブジェクト。Runtime にツール実行を依頼するとき
// （RuntimeTransport / WorkspacePhysicalTransport の各メソッド）に引数として渡される。
// - harnessSessionId: Harness 側の会話セッション ID
// - runtimeSessionId: Runtime 側で対応するセッション ID
// - turnKind: このターンの種類。bootstrap（初回立ち上げ）/ continuation（継続）/ terminal（ターミナル接続）
// - scope: どのテナント・ワークスペース・作業ディレクトリで動くか（RuntimeScope）

/** A Harness-owned logical Managed Tool Session on one Java-owned scope. （Java 側が管理する 1 つのスコープ上で、Harness が所有する論理的な Managed Tool Session） */
public final class RuntimeSession {
    private final String harnessSessionId;
    private final String runtimeSessionId;
    private final String turnKind;
    private final RuntimeScope scope;

    public RuntimeSession(String harnessSessionId, String runtimeSessionId,
            String turnKind, RuntimeScope scope) {
        this.harnessSessionId = BrokerValues.requireHarnessSessionId(harnessSessionId,
                "harnessSessionId");
        this.runtimeSessionId = BrokerValues.requireRuntimeSessionId(runtimeSessionId,
                "runtimeSessionId");
        if (!"bootstrap".equals(turnKind)
                && !"continuation".equals(turnKind)
                && !"terminal".equals(turnKind)) {
            throw new IllegalArgumentException(
                    "turnKind must be bootstrap, continuation, or terminal");
        }
        if (scope == null) {
            throw new IllegalArgumentException("scope is required");
        }
        this.turnKind = turnKind;
        this.scope = scope;
    }

    public String getHarnessSessionId() {
        return harnessSessionId;
    }

    public String getRuntimeSessionId() {
        return runtimeSessionId;
    }

    public String getTurnKind() {
        return turnKind;
    }

    public RuntimeScope getScope() {
        return scope;
    }
}
