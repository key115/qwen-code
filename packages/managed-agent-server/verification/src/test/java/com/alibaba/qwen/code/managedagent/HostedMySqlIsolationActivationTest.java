package com.alibaba.qwen.code.managedagent;

import org.junit.jupiter.api.Test;
import org.junit.platform.launcher.core.LauncherDiscoveryRequestBuilder;
import org.junit.platform.launcher.core.LauncherFactory;
import org.junit.platform.launcher.listeners.SummaryGeneratingListener;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.platform.engine.discovery.DiscoverySelectors.selectClass;

// 【補足】このファイルの役割: HostedMySqlIsolationExtension（テストクラスごとに MySQL の ma_* テーブルを
// 空にする JUnit 拡張）が、本番の hosted-harness-mysql プロファイル（verification/pom.xml）と同じ経路で
// 本当に有効化されることを確かめるメタテスト。
// 拡張は @ExtendWith で明示指定されておらず、
// src/test/resources/META-INF/services/org.junit.jupiter.api.extension.Extension に登録された
// ServiceLoader（Java 標準のサービス検出機構）経由で読み込まれる。登録ファイルの消失や
// 設定キー名の打ち間違いがあると、拡張が黙って動かずテスト間でデータが漏れるため、その退行を検出する。
class HostedMySqlIsolationActivationTest {
    // The probe fails only if service discovery, autodetection and the
    // configuration parameter all reach the extension. Without mysql.url the
    // extension throws before touching a database.
    // サービス検出、自動検出、設定パラメーターのすべてが拡張に届いた場合だけ、この検査は失敗する。
    // mysql.url がなければ、拡張はデータベースに触れる前に例外を投げる。
    @Test
    void theHostedProfileArmsTheExtensionThroughServiceDiscovery() {
        // 【補足】手順:
        // 1. mysql.url を一時的に消し、拡張が動けば必ず IllegalArgumentException になる状態を作る。
        // 2. JUnit Platform の Launcher をテスト内で起動し、内側の Probe クラスだけを実行する。
        //    pom.xml と同じ 2 つの設定（自動検出 ON、qwen.hosted.mysql.isolation=true）を渡す。
        // 3. 「期待どおりの例外で失敗した」ことを確認する。失敗しなければ拡張が読み込まれていない。
        // 最後に finally で元の mysql.url を戻し、同じ JVM の他テストへ影響を残さない。
        String originalUrl = System.getProperty("mysql.url");
        System.clearProperty("mysql.url");
        try {
            var request = LauncherDiscoveryRequestBuilder.request()
                    .selectors(selectClass(Probe.class))
                    .configurationParameter("junit.jupiter.extensions.autodetection.enabled", "true")
                    .configurationParameter(HostedMySqlIsolationExtension.ENABLED, "true")
                    .build();
            var summary = new SummaryGeneratingListener();
            LauncherFactory.create().execute(request, summary);

            assertThat(summary.getSummary().getFailures())
                    .anySatisfy(failure -> assertThat(failure.getException())
                            .isInstanceOf(IllegalArgumentException.class)
                            .hasMessage("Hosted isolation requires a disposable mysql.url"
                                    + " and mysql.user"));
        } finally {
            if (originalUrl != null) {
                System.setProperty("mysql.url", originalUrl);
            }
        }
    }

    // 【補足】入れ子の Launcher から実行されるだけのダミーテスト。拡張の beforeAll() が先に例外を投げるので、
    // 本体は実行されない（されたら拡張が無効だったことになる）。
    static class Probe {
        @Test
        void bodyNeverRuns() {
        }
    }
}
