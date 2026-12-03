package com.alibaba.qwen.code.managedagent.persistence;

import javax.sql.DataSource;

// 【補足】このファイルの役割: LocalStorageAliasTest（H2 版）を継承し、source() を実 MySQL の専用 DB に差し替えて
// 同じ別名テストを実 MySQL で実行する IT。特に REPEATABLE READ のスナップショット挙動は実 MySQL での確認が重要。
class LocalStorageAliasMySqlIT extends LocalStorageAliasTest {
    @Override
    DataSource source() {
        return mysqlSource();
    }
}
