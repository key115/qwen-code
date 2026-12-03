package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;

import java.sql.Connection;
import java.sql.SQLException;
import java.util.List;

// 【補足】このファイルの役割: ワークスペースのクローズ処理が「Harness セッション（エージェント実行単位）が
// 使っていた Runtime 資源が本当に止まったか」を、呼び出し元と同じ JDBC 接続（= 同じトランザクション）で
// 確認するための拡張インターフェース。
// 主な呼び出し元は managedagent/persistence/JdbcWorkspaceLifecycleStore.java で、リポジトリが
// このインターフェースを実装している場合だけ instanceof で判定して呼ぶ。実装は
// JdbcRuntimeBindingRepository（verifyHarnessResources / verifyHarnessStopped をオーバーライド）。
// 【補足】default メソッド（Java 8 以降のインターフェース既定実装）は「検証できない」を表す 409 例外を投げる。
// 検証手段を持たない実装でクローズが誤って成功扱いになるのを防ぐ、安全側（fail-closed）の既定値である。
public interface JdbcHarnessResources {
    // 【補足】指定 Harness セッションに紐づく Runtime バインディングを検証して返す。既定実装は常に失敗する。
    default List<RuntimeBindingRecord> verifyHarnessResources(Connection connection,
            String tenantId, String harnessSessionId) throws SQLException {
        throw new RuntimeBrokerException(409, "workspace_close_identity_unverified", "Resource verification is unavailable", false);
    }

    // 【補足】指定 Harness セッションの Runtime 資源がすべて停止済みであることを確認する。
    // 停止を証明できなければ例外を投げ、クローズ処理を先に進めさせない。既定実装は常に失敗する。
    default void verifyHarnessStopped(Connection connection, String tenantId, String harnessSessionId)
            throws SQLException {
        throw new RuntimeBrokerException(409, "workspace_close_identity_unverified", "Stop verification is unavailable", false);
    }
}
