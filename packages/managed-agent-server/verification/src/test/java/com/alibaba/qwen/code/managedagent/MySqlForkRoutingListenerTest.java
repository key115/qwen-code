package com.alibaba.qwen.code.managedagent;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInstance;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.NullSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.junit.platform.launcher.core.LauncherDiscoveryRequestBuilder;
import org.junit.platform.launcher.core.LauncherFactory;
import org.junit.platform.launcher.listeners.SummaryGeneratingListener;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.junit.jupiter.SpringJUnitConfig;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.platform.engine.discovery.DiscoverySelectors.selectClass;

// 【補足】このファイルの役割: MySqlForkRoutingListener（MySQL 結合テストを fork ごとに別 DB へ振り分ける
// JUnit Platform リスナー）の単体テスト。
// - LauncherFactory.openSession() で JUnit のランチャーセッションを開くと、ServiceLoader 登録済みの
//   MySqlForkRoutingListener.launcherSessionOpened() が実際に呼ばれる。これを利用して本番と同じ経路で検証する。
// - 検証すること:
//   1. fork 数が未指定または 1 のときは mysql.url を書き換えない。
//   2. fork 番号に対応する mysql.url.N が、テストクラスの生成や Spring コンテキスト初期化より「前」に
//      mysql.url に反映される（遅れると最初のテストが別 DB に接続してしまう）。
//   3. 対応表の欠落・MySQL 以外の URL・範囲外の fork 番号は、黙って既存 URL を使わず例外で止める。
// - システムプロパティは JVM 全体で共有されるため、各テストの前後で退避・復元する。
class MySqlForkRoutingListenerTest {
    private static final List<String> PROPERTIES = List.of("qwen.mysql.forkCount", "qwen.mysql.forkNumber",
            "mysql.url", "mysql.url.1", "mysql.url.2");
    private final Map<String, String> originalProperties = new HashMap<>();

    @BeforeEach
    void saveProperties() {
        for (String property : PROPERTIES) {
            originalProperties.put(property, System.getProperty(property));
            System.clearProperty(property);
        }
        System.setProperty("mysql.url", "jdbc:mysql://legacy/disposable");
        // 【補足】振り分け前の「従来の」URL を入れておき、書き換えられたかどうかを判別できるようにする。
    }

    // 【補足】元々未設定だったプロパティは clearProperty で消し、他のテストへ値が漏れないようにする。
    @AfterEach
    void restoreProperties() {
        originalProperties.forEach((property, value) -> {
            if (value == null) {
                System.clearProperty(property);
            } else {
                System.setProperty(property, value);
            }
        });
    }

    // 【補足】forkCount が未指定（null）と "1" の 2 パターン。どちらも並列実行ではないので、
    // リスナーは何もせず mysql.url は従来値のままであるべき。
    @ParameterizedTest
    @NullSource
    @ValueSource(strings = "1")
    void leavesOrdinaryAndSingleForkLaunchersUnchanged(String forks) {
        if (forks != null) {
            System.setProperty("qwen.mysql.forkCount", forks);
        }
        try (var session = LauncherFactory.openSession()) {
            assertThat(session.getLauncher()).isNotNull();
            assertThat(System.getProperty("mysql.url")).isEqualTo("jdbc:mysql://legacy/disposable");
            // 【補足】セッションを開いた後も従来の URL のまま（リスナーが何もしなかった）ことを確認。
        }
    }

    // 【補足】fork 1 / 2 それぞれで、対応する mysql.url.N が選ばれることを確認する。forkNumber は pom.xml と
    // 同じく "0" + 番号（"01" など）で渡す。さらにセッション内で SpringProbe を実行し、テストクラスの
    // コンストラクタ・@DynamicPropertySource・@BeforeAll・@Nested のどの時点でも選ばれた URL が
    // 見えること（2 テストとも成功）を確かめる。
    @ParameterizedTest
    @ValueSource(ints = {1, 2})
    void routesBeforePerClassConstructionAndSpringInitialization(int fork) {
        System.setProperty("qwen.mysql.forkCount", "2");
        System.setProperty("qwen.mysql.forkNumber", "0" + fork);
        System.setProperty("mysql.url.1", "jdbc:mysql://127.0.0.1:33061/first");
        System.setProperty("mysql.url.2", "jdbc:mysql://127.0.0.1:33062/second");
        // 【補足】33061 / 33062 はダミーのポート。実際には接続せず、URL 文字列の振り分けだけを確認する。
        try (var session = LauncherFactory.openSession()) {
            assertThat(System.getProperty("mysql.url")).isEqualTo(selectedUrl());
            var request = LauncherDiscoveryRequestBuilder.request().selectors(selectClass(SpringProbe.class)).build();
            var summary = new SummaryGeneratingListener();
            session.getLauncher().execute(request, summary);
            assertThat(summary.getSummary().getFailures()).isEmpty();
            assertThat(summary.getSummary().getTestsSucceededCount()).isEqualTo(2);
        }
    }

    // 【補足】fork 2 用の mysql.url.2 が無いとき、従来の mysql.url にフォールバックせず例外にすること。
    // フォールバックすると複数 fork が同じ DB を共有してしまい、テストが干渉し合うため。
    @Test
    void refusesAMissingMappingInsteadOfUsingTheLegacyUrl() {
        System.setProperty("qwen.mysql.forkCount", "2");
        System.setProperty("qwen.mysql.forkNumber", "2");
        System.setProperty("mysql.url.1", "jdbc:mysql://127.0.0.1:33061/first");
        assertThatThrownBy(LauncherFactory::openSession).isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("mysql.url.2");
        assertThat(System.getProperty("mysql.url")).isEqualTo("jdbc:mysql://legacy/disposable");
        // 【補足】例外で止まった場合、mysql.url は書き換えられていないこと。
    }

    // 【補足】対応先が MySQL 以外（ここでは H2）の URL なら拒否すること。MySQL 結合テストのつもりで
    // 別 DB に繋いでしまう設定ミスを早期に検出する。
    @Test
    void refusesANonMySqlMapping() {
        System.setProperty("qwen.mysql.forkCount", "2");
        System.setProperty("qwen.mysql.forkNumber", "1");
        System.setProperty("mysql.url.1", "jdbc:h2:mem:shared");
        assertThatThrownBy(LauncherFactory::openSession).isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("mysql.url.1");
    }

    // 【補足】fork 番号が fork 数（2）を超える（3）場合は範囲外として拒否すること。
    @Test
    void refusesAForkOutsideTheConfiguredCount() {
        System.setProperty("qwen.mysql.forkCount", "2");
        System.setProperty("qwen.mysql.forkNumber", "3");
        assertThatThrownBy(LauncherFactory::openSession).isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("qwen.mysql.forkNumber");
    }

    // 【補足】現在の forkNumber（"01" → 1）に対応する mysql.url.N の値。期待値の算出に使う。
    private static String selectedUrl() {
        return System.getProperty("mysql.url." + Integer.parseInt(System.getProperty("qwen.mysql.forkNumber")));
    }

    // 【補足】ルーティングのタイミングを確かめるための「探針」テストクラス。直接は実行されず、
    // routesBefore...() の中で入れ子のランチャー実行によってのみ走る。
    // - constructorUrl: インスタンス生成時（PER_CLASS なのでクラスにつき 1 回）の mysql.url
    // - @DynamicPropertySource: Spring コンテキスト構築時に mysql.url を test.mysql.url として登録
    // - routedUrl: その値を ProbeConfiguration の Bean 経由で注入したもの
    // - @DirtiesContext(AFTER_CLASS): fork 1/2 で別の URL を見るため、コンテキストをキャッシュで使い回さない
    @SpringJUnitConfig(ProbeConfiguration.class)
    @TestInstance(TestInstance.Lifecycle.PER_CLASS)
    @DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
    static class SpringProbe {
        private final String constructorUrl = System.getProperty("mysql.url");
        @Autowired private String routedUrl;

        @DynamicPropertySource
        static void properties(DynamicPropertyRegistry registry) {
            String url = System.getProperty("mysql.url");
            registry.add("test.mysql.url", () -> url);
        }

        @BeforeAll
        void verifyStartupOrder() {
            assertThat(constructorUrl).isEqualTo(selectedUrl());
            assertThat(routedUrl).isEqualTo(selectedUrl());
        }

        @Test
        void usesTheSelectedDatabase() {
            assertThat(routedUrl).isEqualTo(selectedUrl());
        }

        @Nested
        class NestedProbe {
            @Test
            void keepsTheSelectedDatabase() {
                assertThat(System.getProperty("mysql.url")).isEqualTo(selectedUrl());
                assertThat(routedUrl).isEqualTo(selectedUrl());
            }
        }
    }

    // 【補足】SpringProbe 用の最小構成。test.mysql.url を String の Bean として公開するだけ。
    @Configuration(proxyBeanMethods = false)
    static class ProbeConfiguration {
        @Bean
        String routedUrl(Environment environment) {
            return environment.getRequiredProperty("test.mysql.url");
        }
    }
}
