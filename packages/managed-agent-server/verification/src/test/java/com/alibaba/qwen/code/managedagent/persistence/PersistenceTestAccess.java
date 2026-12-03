package com.alibaba.qwen.code.managedagent.persistence;
// 【補足】このファイルの役割: 本番コードのパッケージプライベート（package-private、Java のアクセス修飾子
// なし）な static メソッドを、別パッケージのテストから呼べるようにする「抜け穴」クラス。
// テストソースを同じパッケージ名 com.alibaba.qwen.code.managedagent.persistence に置くことで
// JdbcManagedWorkspaceRegistry.descriptorRef() や ManagedConfigStore.blocked() にアクセスし、
// それを public メソッドとして外のパッケージのテストへ中継している。
// 本番コード側の可視性を広げずにテストだけで内部ロジックを検証するための設計。
public final class PersistenceTestAccess {
    private PersistenceTestAccess() { }
    public static String descriptorRef(String tenant, String workspace) { return JdbcManagedWorkspaceRegistry.descriptorRef(tenant, workspace); }
    public static boolean blocked(org.springframework.jdbc.core.JdbcTemplate jdbc, String tenant, String session) { return ManagedConfigStore.blocked(jdbc, tenant, session); }
}
