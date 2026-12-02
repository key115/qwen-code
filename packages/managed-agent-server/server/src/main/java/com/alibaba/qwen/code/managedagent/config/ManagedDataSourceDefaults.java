package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.pool.DruidDataSource;

import java.util.List;

/**
 * The MySQL defaults every managed pool applies once its URL and credentials are
 * bound: strict session mode and the Connector/J statement cache. Schema admission
 * requires strict mode, so applying it here keeps the standalone, embedded and
 * maintenance pools uniform instead of leaving each caller to configure it.
 *
 * 日本語
 * URL と認証情報のバインド後に全管理対象プールへ適用する MySQL の既定値。厳格なセッションモードと
 * Connector/J のステートメントキャッシュを設定する。スキーマの受け入れには厳格モードが必要であり、
 * ここで適用すると、各呼び出し元で設定せずにスタンドアロン、組み込み、メンテナンス用の全プールを統一できる。
 */
public final class ManagedDataSourceDefaults {
    private ManagedDataSourceDefaults() {
    }

    /** Call after the pool's URL and connection properties are bound. （プールの URL と接続プロパティのバインド後に呼び出す。） */
    public static void applyMySqlDefaults(DruidDataSource source) {
        String url = source.getUrl();
        if (url != null && (url.startsWith("jdbc:mysql:") || url.startsWith("jdbc:mariadb:"))) {
            source.setConnectionInitSqls(List.of("SET SESSION sql_mode ="
                    + " CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'STRICT_TRANS_TABLES')"));
        }
        MySqlStatementCache.fillDefaults(source);
    }
}
