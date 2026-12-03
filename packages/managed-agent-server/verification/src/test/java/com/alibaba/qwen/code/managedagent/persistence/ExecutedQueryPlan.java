package com.alibaba.qwen.code.managedagent.persistence;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;

import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

// 【補足】このファイルの役割: SQL を「実際に実行して」得た実行計画（execution plan）を解析する
// テスト用ユーティリティ。推定値ではなく実測の走査行数を取り出し、性能系の MySQL 結合テスト
// （WorkspaceQueryScaleMySqlIT / IdentityJoinScaleMySqlIT / StorageRowLockOrderMySqlIT など）が
// 「このクエリは想定したインデックスを使い、走査行数が N 行以下」と検証するのに使う。
// - MySQL: EXPLAIN ANALYZE のツリー形式テキストから "rows=X loops=Y" を拾い、X*Y を合計する。
// - MariaDB: ANALYZE FORMAT=JSON の r_rows（実測行数）と r_loops（実行回数）を使う。
// 推定値（rows）だけを見ると、統計が古いときに大量走査を見逃すため、実測値を必須にしている。
final class ExecutedQueryPlan {
    // 【補足】例: "(actual time=0.01..0.02 rows=1.5 loops=2)" から 1.5 と 2 を取り出す正規表現。
    // [^)]*? は最短一致で、同じ括弧内の rows= だけを対象にする。
    private static final Pattern MYSQL_ROWS = Pattern.compile(
            "actual time=[^)]*?rows=([0-9.]+) loops=([0-9.]+)");

    private ExecutedQueryPlan() {}

    // 【補足】接続先の DB 製品を判定し、方言に合った分析用プレフィックスを付けて SQL を実行する。
    // arguments は ? プレースホルダへのバインド値（可変長引数 Object...）。
    static Plan explain(JdbcTemplate jdbc, String sql, Object... arguments) {
        boolean mariaDb;
        try (var connection = java.util.Objects.requireNonNull(jdbc.getDataSource()).getConnection()) {
            mariaDb = connection.getMetaData().getDatabaseProductVersion().contains("MariaDB");
        } catch (SQLException error) {
            throw new IllegalStateException("Cannot identify execution-plan dialect", error);
        }
        String plan = jdbc.queryForObject(
                (mariaDb ? "ANALYZE FORMAT=JSON " : "EXPLAIN ANALYZE ") + sql,
                String.class, arguments);
        return mariaDb ? mariaDb(plan) : mysql(plan);
    }

    static Plan mysql(String text) {
        var counts = new ArrayList<Double>();
        var rows = MYSQL_ROWS.matcher(text);
        while (rows.find()) {
            counts.add(Double.parseDouble(rows.group(1)) * Double.parseDouble(rows.group(2)));
        }
        return new Plan(text, counts, List.of(), List.of(), text.contains("Table scan"), false);
    }

    static Plan mariaDb(String text) {
        var counts = new ArrayList<Double>();
        var indexes = new ArrayList<String>();
        var preExecutionPages = new ArrayList<Long>();
        try {
            JsonNode root = new ObjectMapper().readTree(text);
            boolean tableScan = collect(root, counts, indexes, preExecutionPages);
            return new Plan(text, counts, indexes, preExecutionPages, tableScan, true);
        } catch (java.io.IOException error) {
            throw new IllegalArgumentException("Invalid MariaDB execution plan", error);
        }
    }

    // 【補足】MariaDB の JSON 実行計画を再帰的にたどり、"table_name" を持つノード（＝テーブルアクセス
    // 1 つ分）ごとに統計を集める。戻り値は「どこかで全件走査（access_type=ALL）があったか」。
    // r_rows/r_loops の扱い:
    // 1. 両方数値 → 実測行数 r_rows × 実行回数 r_loops を加算。
    // 2. r_loops=0 かつ r_rows=null → 一度も実行されなかった結合先なので 0 行。ただし const アクセス
    //    （主キー/一意キーで 1 行に確定）は最適化段階で先読みするため、そのページ読み取り数
    //    （r_engine_stats.pages_accessed）を「実行前のページ読み取り」として別に記録する。
    // 3. それ以外（推定値しか無い等）→ 実測の証拠が無いので例外にする。
    private static boolean collect(JsonNode node, List<Double> counts, List<String> indexes,
                                   List<Long> preExecutionPages) {
        boolean tableScan = false;
        if (node.has("table_name")) {
            tableScan = "ALL".equals(node.path("access_type").asText());
            if (node.path("key").isTextual()) {
                indexes.add(node.path("key").asText());
            }
            JsonNode rows = node.path("r_rows");
            JsonNode loops = node.path("r_loops");
            if (rows.isNumber() && loops.isNumber()) {
                counts.add(rows.asDouble() * loops.asDouble());
            } else if (loops.isNumber() && loops.asDouble() == 0 && rows.isNull()) {
                counts.add(0d);
                JsonNode pages = node.path("r_engine_stats").path("pages_accessed");
                if ("const".equals(node.path("access_type").asText())
                        && node.path("key").isTextual() && !node.path("key").asText().isBlank()
                        && pages.isIntegralNumber() && pages.canConvertToLong() && pages.asLong() > 0) {
                    preExecutionPages.add(pages.asLong());
                }
            } else {
                throw new IllegalArgumentException("Missing actual row/loop statistics: " + node);
            }
        }
        // 【補足】JsonNode は子要素（オブジェクトの値・配列要素）を Iterable として列挙できる。
        // nested_loop 配列などの入れ子を深さ優先で全部たどる。
        for (JsonNode child : node) {
            tableScan |= collect(child, counts, indexes, preExecutionPages);
        }
        return tableScan;
    }

    // 【補足】解析結果。record は Java 16+ の不変データクラス（コンストラクタ・getter・equals が自動生成）。
    // usesIndex(): MariaDB は実際に選ばれた key の一覧で判定するが、MySQL は計画テキストに
    // インデックス名が現れるかで判定する（MySQL のツリー形式は構造化されていないため）。
    record Plan(String text, List<Double> rowCounts, List<String> indexes,
                List<Long> preExecutionPages, boolean tableScan, boolean mariaDb) {
        long scannedRows() {
            return rowCounts.stream().mapToLong(Math::round).sum();
        }

        long preExecutionPageReads() {
            return preExecutionPages.stream().mapToLong(Long::longValue).sum();
        }

        boolean usesIndex(String index) {
            return mariaDb ? indexes.contains(index) : text.contains(index);
        }
    }
}
