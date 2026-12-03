package com.alibaba.qwen.code.managedagent;

import com.alibaba.druid.pool.DruidDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.context.properties.ConfigurationPropertiesBean;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.ApplicationContext;
import org.springframework.mock.env.MockEnvironment;

import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: スタンドアロン起動時の DB 接続プール（Alibaba Druid の DruidDataSource）を作る
// ManagedAgentServerApplication.standaloneDataSource() が、設定を正しい順序でバインドしているかを確認する。
// - @SpringBootTest でアプリ全体の Spring コンテキストを H2（MySQL 互換モード）で起動し、
//   "managedAgentDataSource" という名前の Bean を注入して中身を検査する。
// - harness / runtime-broker は無効化して、DB 接続まわりだけを起動対象にしている。
// - 背景: Druid の connection-properties を文字列で設定すると接続プロパティ全体が置き換わる。
//   既定値（MySQL のプリペアドステートメントキャッシュ設定）を先に入れると消えてしまうため、
//   「spring.datasource → spring.datasource.druid の順でバインド → 最後に既定値を補う」順序が重要。
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:standalone-pool-binding;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "spring.datasource.druid.max-active=3",
        "spring.datasource.druid.max-wait=5000",
        "spring.datasource.druid.connect-properties.connectTimeout=5000",
        "spring.datasource.druid.connect-properties.socketTimeout=10000",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.runtime-broker.enabled=false"
})
class StandaloneDataSourceConfigurationTest {
    @Autowired
    @Qualifier("managedAgentDataSource")
    DruidDataSource source;

    @Autowired
    ApplicationContext context;

    // 【補足】共通設定（url / username / password）と Druid 固有設定（max-active、max-wait、
    // connect-properties）の両方が、プールを開く（isInited() == true）前に反映されていることを確認する。
    // プールを開いた後に設定しても、既に作られた接続には効かないため。
    @Test
    void standaloneBeanBindsCommonAndDruidSettingsBeforeOpeningThePool() {
        assertThat(source.getUrl()).startsWith("jdbc:h2:mem:standalone-pool-binding;");
        assertThat(source.getUsername()).isEqualTo("sa");
        assertThat(source.getPassword()).isEmpty();
        assertThat(source.getMaxActive()).isEqualTo(3);
        assertThat(source.getMaxWait()).isEqualTo(5000);
        assertThat(source.getConnectProperties().getProperty("connectTimeout")).isEqualTo("5000");
        assertThat(source.getConnectProperties().getProperty("socketTimeout")).isEqualTo("10000");
        assertThat(source.isInited()).isTrue();
    }

    @Test
    void standaloneBeanFillsStatementCacheDefaultsAfterItsDruidSettings() {
        // The string form replaces every connection property, so a default added
        // before the Druid settings were bound would be gone.
        // 文字列形式は接続プロパティ全体を置き換えるため、Druid の設定をバインドする前に加えた既定値は消
        // えてしまう。
        try (DruidDataSource mysql = new ManagedAgentServerApplication().standaloneDataSource(new MockEnvironment()
                .withProperty("spring.datasource.url", "jdbc:mysql://db/qwen?prepStmtCacheSqlLimit=4096")
                // 【補足】MySQL の URL を与えると、既定値（cachePrepStmts=true など）の補完対象になる。
                // ただし URL や connection-properties に既に書かれた項目は上書きしない。
                .withProperty("spring.datasource.druid.max-active", "3")
                .withProperty("spring.datasource.druid.connection-properties", "prepStmtCacheSize=64;connectTimeout=5000"))) {
            assertThat(mysql.getMaxActive()).isEqualTo(3);
            assertThat(mysql.getUrl()).isEqualTo("jdbc:mysql://db/qwen?prepStmtCacheSqlLimit=4096");
            // 【補足】文字列で指定した 2 項目が残り、さらに既定値 cachePrepStmts=true が足されていること。
            // MockEnvironment から直接呼んだだけなので、プールはまだ開かれていない（isInited() == false）。
            assertThat(Map.copyOf(mysql.getConnectProperties())).isEqualTo(Map.of(
                    "prepStmtCacheSize", "64", "connectTimeout", "5000", "cachePrepStmts", "true"));
            assertThat(mysql.isInited()).isFalse();
        }
        assertThat(source.getConnectProperties()).doesNotContainKey("cachePrepStmts");
        // 【補足】↑ コンテキスト側の Bean は H2 の URL なので、MySQL 用の既定値は入らないこと。
        // Spring would bind a @ConfigurationProperties bean again after its factory
        // returned, and the string form would drop the defaults.
        // Spring はファクトリーが返した後に @ConfigurationProperties の Bean を再びバインドする。
        // その際、文字列形式の設定が既定値を消してしまう。
        assertThat(ConfigurationPropertiesBean.getAll(context)).doesNotContainKey("managedAgentDataSource");
    }
}
