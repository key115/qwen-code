package com.alibaba.qwen.code.runtimebroker.managedschema;

import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;

// 【補足】このファイルの役割: ManagedSchemaProjection（テーブルごとの SELECT 列リストを列挙型で定義したもの）の検証。
// Repository は "SELECT *" を使わず、このプロジェクションの列リストで明示的に列を指定して読み込む。
// テストは H2（MySQL 互換モード）に正本 DDL でスキーマを作り、各テーブル（ma_<列挙名の小文字>）について:
// 1. 実在する列（id を除く）と columns() の列リストが順序まで完全一致する（列の追加漏れ・削除漏れを検出）
// 2. 将来の列 future_column を ALTER TABLE で追加しても、columns("t") による SELECT 結果に含まれない
// ことを確認する。2 は「新しいバージョンのスキーマに古いアプリが接続しても、知らない列を読まない」ための保証。
// DB_CLOSE_DELAY=-1 は、接続を閉じてもインメモリ DB を破棄しない H2 の指定（initialize() と検証で接続が別のため）。
class ManagedSchemaProjectionTest {
    @Test
    void declaresEveryExistingColumnWithoutSelectingFutureSchemaAdditions() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:explicit-projections-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            for (ManagedSchemaProjection projection : ManagedSchemaProjection.values()) {
                String table = "ma_" + projection.name().toLowerCase(Locale.ROOT);
                List<String> existing = new ArrayList<>();
                try (var columns = connection.getMetaData().getColumns(null, null, table, null)) {
                    while (columns.next()) {
                        if (!"id".equals(columns.getString("COLUMN_NAME"))) {
                            existing.add(columns.getString("COLUMN_NAME"));
                        }
                    }
                }
                assertEquals(existing, List.of(projection.columns().split(", ")), table);
                statement.execute("ALTER TABLE " + table + " ADD COLUMN future_column INT");
                try (var result = statement.executeQuery("SELECT " + projection.columns("t")
                        + " FROM " + table + " t WHERE 1 = 0")) {
                    var metadata = result.getMetaData();
                    List<String> selected = new ArrayList<>();
                    for (int index = 1; index <= metadata.getColumnCount(); index++) {
                        selected.add(metadata.getColumnLabel(index));
                    }
                    assertEquals(existing, selected, table);
                    assertFalse(selected.contains("future_column"));
                }
            }
        }
    }
}
