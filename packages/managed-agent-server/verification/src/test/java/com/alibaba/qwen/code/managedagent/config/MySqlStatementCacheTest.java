package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.pool.DruidDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.mock.env.MockEnvironment;

import java.util.Map;
import java.util.Properties;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: MySqlStatementCache.fillDefaults()（server の config パッケージ）の単体テスト。
// MySQL Connector/J（MySQL の JDBC ドライバー）はクライアント側のプリペアドステートメントキャッシュが既定で無効なので、
// このメソッドは Druid 接続プールの接続プロパティに cachePrepStmts=true などの推奨値を補う。
// 原則: 「利用者が URL か接続プロパティで明示した設定は、大文字小文字や書き方を問わず上書きしない」
// 「MySQL 以外のドライバーや、サーバー側ステートメントを使う構成には何も足さない」。
// filled() ヘルパーで URL と接続プロパティを与えて fillDefaults() を呼び、補われた結果の Map を比較する。
class MySqlStatementCacheTest {
    // 【補足】ALL: 何も指定していない MySQL プールに補われる 3 つの既定値（キャッシュ有効・512 件・SQL 長 8192 文字まで）。
    private static final Map<String, String> ALL = Map.of(
            "cachePrepStmts", "true", "prepStmtCacheSize", "512", "prepStmtCacheSqlLimit", "8192");

    // 【補足】MySQL の各種 URL 形式（通常・パラメーター付き・loadbalance・DNS SRV の mysql+srv）すべてで 3 つの既定値が補われる。
    @Test
    void aMySqlPoolGetsEveryDefault() {
        assertThat(filled("jdbc:mysql://db:3306/qwen_managed_agent", new Properties())).isEqualTo(ALL);
        assertThat(filled("jdbc:mysql://db:3306/qwen_managed_agent?useSSL=false", new Properties())).isEqualTo(ALL);
        assertThat(filled("jdbc:mysql:loadbalance://a,b/qwen_managed_agent", new Properties())).isEqualTo(ALL);
        assertThat(filled("jdbc:mysql+srv://cluster/qwen_managed_agent", new Properties())).isEqualTo(ALL);
    }

    // 【補足】URL に書かれた設定は、大文字小文字（CachePrepStmts）、ホスト指定内の (key=value) 形式、
    // パーセントエンコード（%63 = "c"）のいずれでも「指定済み」と判定し、その項目だけ補わない。
    // 一方 "#" 以降のフラグメントはドライバーが読まないので、そこにある記述は判定に影響しない。
    @Test
    void aSettingTheUrlNamesKeepsItsValueInAnyCaseOrPlace() {
        assertThat(filled("jdbc:mysql://db/qwen?CachePrepStmts=false", new Properties())).isEqualTo(Map.of(
                "prepStmtCacheSize", "512", "prepStmtCacheSqlLimit", "8192"));
        assertThat(filled("jdbc:mysql://address=(host=db)(port=3306)(prepstmtcachesize=64)/qwen", new Properties()))
                .isEqualTo(Map.of("cachePrepStmts", "true", "prepStmtCacheSqlLimit", "8192"));
        // Connector/J decodes percent escapes in names before it reads them.
        // Connector/J は名前を読む前に、その名前のパーセントエスケープをデコードする。
        assertThat(filled("jdbc:mysql://db/qwen?%63achePrepStmts=false", new Properties())).isEqualTo(Map.of(
                "prepStmtCacheSize", "512", "prepStmtCacheSqlLimit", "8192"));
        // A fragment is not decoded, so a stray escape in it does not hide the name.
        // フラグメントはデコードしないため、その中に余分なエスケープがあっても名前は隠れない。
        assertThat(filled("jdbc:mysql://db/qwen?prepStmt%43acheSize=16#50%", new Properties())).isEqualTo(Map.of(
                "cachePrepStmts", "true", "prepStmtCacheSqlLimit", "8192"));
    }

    // 【補足】接続プロパティ側で指定した設定も（大文字の PREPSTMTCACHESQLLIMIT でも）保持し、無関係な設定
    // （connectTimeout）は残したまま、足りない項目だけを補う。
    @Test
    void aSettingTheConnectionPropertiesNameKeepsItsValue() {
        var properties = new Properties();
        properties.setProperty("connectTimeout", "5000");
        properties.setProperty("PREPSTMTCACHESQLLIMIT", "2048");
        assertThat(filled("jdbc:mysql://db/qwen", properties)).isEqualTo(Map.of(
                "connectTimeout", "5000", "PREPSTMTCACHESQLLIMIT", "2048",
                "cachePrepStmts", "true", "prepStmtCacheSize", "512"));
        // Druid keeps the space after a separator in the name.
        // Druid は区切り記号の直後の空白を名前に残す。
        var source = new DruidDataSource();
        source.setUrl("jdbc:mysql://db/qwen");
        source.setConnectionProperties("connectTimeout=5000; cachePrepStmts=false");
        MySqlStatementCache.fillDefaults(source);
        assertThat(Map.copyOf(source.getConnectProperties())).isEqualTo(Map.of(
                "connectTimeout", "5000", " cachePrepStmts", "false",
                "prepStmtCacheSize", "512", "prepStmtCacheSqlLimit", "8192"));
    }

    // 【補足】useServerPrepStmts（サーバー側プリペアドステートメント）や useCursorFetch を URL・接続プロパティの
    // どちらかで指定している場合は、利用者がステートメントの扱いを自分で決めているとみなし、何も補わない
    // （useServerPrepStmts=false の明示でも同様）。
    @Test
    void serverSideStatementsInEitherPlaceGetNoDefaults() {
        assertThat(filled("jdbc:mysql://db/qwen?useServerPrepStmts=true", new Properties())).isEmpty();
        var properties = new Properties();
        properties.setProperty("useServerPrepStmts", "false");
        assertThat(filled("jdbc:mysql://db/qwen", properties)).isEqualTo(Map.of("useServerPrepStmts", "false"));
        // A cursor fetch turns server-side statements on.
        // カーソルで取得するとサーバー側ステートメントが有効になる。
        assertThat(filled("jdbc:mysql://db/qwen?useCursorFetch=true", new Properties())).isEmpty();
        var cursor = new Properties();
        cursor.setProperty("useCursorFetch", "true");
        assertThat(filled("jdbc:mysql://db/qwen", cursor)).isEqualTo(Map.of("useCursorFetch", "true"));
    }

    // 【補足】H2・MariaDB のドライバーや URL 未設定のプールには何も補わない（MySQL 固有のプロパティなので）。
    @Test
    void anotherDriverGetsNoDefaults() {
        assertThat(filled("jdbc:h2:mem:qwen;MODE=MySQL", new Properties())).isEmpty();
        assertThat(filled("jdbc:mariadb://db/qwen", new Properties())).isEmpty();
        var source = new DruidDataSource();
        MySqlStatementCache.fillDefaults(source);
        assertThat(source.getConnectProperties()).isEmpty();
    }

    // 【補足】実際の managedAgentDataSource() で作るプールにも既定値が入ること、かつこの時点ではまだ接続を張って
    // いない（isInited()=false: Druid は最初の getConnection() まで初期化を遅らせる）ことを確認する。
    @Test
    void theEmbeddedPoolGetsTheDefaults() {
        try (DruidDataSource source = new ManagedAgentPersistenceConfiguration().managedAgentDataSource(
                new MockEnvironment().withProperty("qwen.managed-agent.datasource.url", "jdbc:mysql://db/qwen"))) {
            assertThat(Map.copyOf(source.getConnectProperties())).isEqualTo(ALL);
            assertThat(source.isInited()).isFalse();
        }
    }

    private static Map<Object, Object> filled(String url, Properties properties) {
        var source = new DruidDataSource();
        source.setUrl(url);
        source.setConnectProperties(properties);
        MySqlStatementCache.fillDefaults(source);
        return Map.copyOf(source.getConnectProperties());
    }
}
