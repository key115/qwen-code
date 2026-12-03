package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.env.YamlPropertySourceLoader;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.io.ClassPathResource;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: Managed Session Store（セッション履歴などを保存するストア）の設定既定値を検証するテスト。
// 対象は ManagedAgentProperties（qwen.managed-agent.* をバインドする設定クラス）の SessionStore 部分で、主に:
//   1. session-store.enabled の既定値が harness.enabled に追従すること（Hosted Harness はストア必須）
//   2. base-url 未設定時に、サーバー自身のリスナー（server.address/port や内部専用リスナー）から
//      ループバック URL（127.0.0.1 / [::1]）を自動導出すること。導出できないときは空のままにすること
//   3. workspace-id 未設定時に Runtime Broker のワークスペース識別子を共有すること
// を確認する。validateWorkspaceFiles() は設定の検証と、これら未設定値の補完を行うメソッド。
class SessionStoreDefaultsTest {
    private static final String STORE_ENABLED =
            "qwen.managed-agent.session-store.enabled";

    private final ApplicationContextRunner context = new ApplicationContextRunner()
            .withUserConfiguration(StoreConfiguration.class);

    // 【補足】同梱 application.yml の session-store.enabled は
    // 「環境変数 QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED → 無ければ harness.enabled → 無ければ false」という
    // ネストしたプレースホルダになっている。これを実際に Spring に解決させて、
    //   - 既定: ストア無効（storeRoutes Bean なし）
    //   - harness 有効: ストアも自動的に有効
    //   - harness 有効なのに環境変数でストアだけ明示的に無効: 矛盾として起動失敗
    // となることを検証する。
    @Test
    void theShippedStoreSwitchFollowsTheHarnessUnlessSetExplicitly() throws IOException {
        Object shipped = new YamlPropertySourceLoader()
                .load("application.yml", new ClassPathResource("application.yml"))
                .get(0).getProperty(STORE_ENABLED);
        assertThat(shipped).isEqualTo(
                "${QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED:${qwen.managed-agent.harness.enabled:false}}");
        ApplicationContextRunner shippedDefault = context
                .withPropertyValues(STORE_ENABLED + "=" + shipped);
        shippedDefault.run(started -> {
            assertThat(started).hasNotFailed().doesNotHaveBean("storeRoutes");
            assertThat(store(started).isEnabled()).isFalse();
        });
        // The conditional beans read the Environment, not the bound value.
        // 条件付き Bean が読むのはバインド後の値でなく Environment である。
        shippedDefault.withPropertyValues("qwen.managed-agent.harness.enabled=true")
                .run(started -> {
                    assertThat(started).hasNotFailed().hasBean("storeRoutes");
                    assertThat(store(started).isEnabled()).isTrue();
                });
        shippedDefault.withPropertyValues("qwen.managed-agent.harness.enabled=true",
                        "QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED=false")
                .run(started -> assertThat(started).hasFailed().getFailure()
                        .hasRootCauseMessage("Hosted Harness requires the Managed Session Store"));
    }

    // 【補足】base-url を自動導出できるケースを網羅する。リスナーがループバックまたはワイルドカード
    // （0.0.0.0 / ::）で待ち受けていれば、同一ホストから 127.0.0.1（IPv6 の ::1 なら [::1]）で到達できるため、
    // その URL を base-url にする。内部専用リスナー（internal-server.port）がある場合はそちらを優先する。
    @Test
    void derivesTheBaseUrlFromALoopbackOrWildcardListener() {
        assertBaseUrl("http://127.0.0.1:8080");
        assertBaseUrl("http://127.0.0.1:9090", "server.port=9090");
        assertBaseUrl("http://127.0.0.1:8080", "server.address=127.0.0.1");
        assertBaseUrl("http://127.0.0.1:8080", "server.address=0.0.0.0");
        assertBaseUrl("http://127.0.0.1:8080", "server.address=::");
        assertBaseUrl("http://[::1]:8080", "server.address=::1");
        // The store routes move to the dedicated listener when it exists.
        // 専用リスナーがあれば、ストアのルートはそちらへ移る。
        assertBaseUrl("http://127.0.0.1:4190", "server.port=9090",
                "qwen.managed-agent.internal-server.port=4190");
        assertBaseUrl("http://[::1]:4190", "qwen.managed-agent.internal-server.port=4190",
                "qwen.managed-agent.internal-server.address=::1");
        // The internal listener stays plaintext behind a TLS public one.
        // 公開側リスナーが TLS の場合も、背後の内部リスナーは平文のままである。
        assertBaseUrl("http://127.0.0.1:4190", "server.ssl.bundle=web",
                "qwen.managed-agent.internal-server.port=4190");
        assertBaseUrl("http://127.0.0.1:8080", "server.ssl.key-store=classpath:server.p12",
                "server.ssl.enabled=false");
    }

    // 【補足】ループバックで到達できない場合は推測せず空文字のままにすることを検証する:
    // 特定の外部アドレス（10.0.0.5）でのみ待ち受け、ランダムポート（port=0 で起動前には番号不明）、
    // TLS 有効な公開リスナー（平文 http では接続できない）など。誤った URL を自動設定するより空の方が安全なため。
    @Test
    void leavesTheBaseUrlBlankWhenNoLoopbackUrlReachesTheListener() {
        assertBaseUrl("", "server.address=10.0.0.5");
        assertBaseUrl("", "server.port=0");
        // A TLS public listener refuses plaintext; its URL must name a host
        // the certificate covers.
        // TLS の公開リスナーは平文の接続を拒否する。URL に指定するホストは証明書の対象でなければなら
        // ない。
        assertBaseUrl("", "server.ssl.key-store=classpath:server.p12");
        assertBaseUrl("", "server.ssl.bundle=web");
        assertBaseUrl("", "qwen.managed-agent.internal-server.port=4190",
                "qwen.managed-agent.internal-server.address=10.0.0.5");
        ManagedAgentProperties plain = enabledStore();
        plain.validateWorkspaceFiles();
        assertThat(plain.getSessionStore().getBaseUrl()).isEmpty();
    }

    // 【補足】利用者が明示的に設定した base-url / workspace-id は、自動導出で上書きされないことを検証する。
    // @TempDir は JUnit 5 がテストごとに一時ディレクトリを作って注入し、終了後に削除してくれる機能。
    @Test
    void neverReplacesConfiguredValues(@TempDir Path workspace) {
        assertBaseUrl("https://store.example", "server.port=9090",
                "qwen.managed-agent.session-store.base-url=https://store.example");
        ManagedAgentProperties properties = enabledStore();
        properties.getSessionStore().setWorkspaceId("configured");
        properties.getRuntimeBroker().setWorkspaceId("broker");
        properties.getRuntimeBroker().setWorkspaceCwd(workspace.toString());
        properties.validateWorkspaceFiles();
        assertThat(properties.getSessionStore().getWorkspaceId()).isEqualTo("configured");
    }

    // 【補足】ストアの workspace-id が Runtime Broker と同じ識別子になることを検証する。
    //   1. Broker 側に workspace-id が明示されていればそれをそのまま使う
    //   2. 無ければ workspace-cwd の実パス（シンボリックリンクを解決した toRealPath()）の SHA-256 先頭 16 文字を使う。
    //      EmbeddedRuntimeBroker.workspaceId() と同じ計算であることも確認する
    // ストアとランタイムで識別子がずれると、同じワークスペースのセッションが別物として扱われてしまう。
    @Test
    void sharesTheBrokerWorkspaceIdentity(@TempDir Path workspace) throws IOException {
        ManagedAgentProperties explicit = enabledStore();
        explicit.getRuntimeBroker().setWorkspaceId("broker");
        explicit.getRuntimeBroker().setWorkspaceCwd(workspace.toString());
        explicit.validateWorkspaceFiles();
        assertThat(explicit.getSessionStore().getWorkspaceId()).isEqualTo("broker");

        Path link = Files.createSymbolicLink(workspace.resolve("link"), Files.createDirectory(workspace.resolve("real")));
        String expected = DigestUtils.sha256Hex(link.toRealPath().toString().getBytes(StandardCharsets.UTF_8))
                .substring(0, 16);
        ManagedAgentProperties derived = enabledStore();
        derived.getRuntimeBroker().setWorkspaceCwd(link.toString());
        derived.validateWorkspaceFiles();
        assertThat(derived.getSessionStore().getWorkspaceId())
                .isEqualTo(EmbeddedRuntimeBroker.workspaceId(derived.getRuntimeBroker()))
                .isEqualTo(expected);
    }

    // 【補足】Broker 由来の識別子が無いとき workspace-id は空のままになることを検証する:
    // cwd 未設定、provisioner=static（固定ランタイムで組み込み Broker のワークスペースを使わない）、
    // ストア自体が無効、の 3 ケース。
    @Test
    void leavesTheWorkspaceIdBlankWithoutABrokerIdentity(@TempDir Path workspace) {
        ManagedAgentProperties none = enabledStore();
        none.validateWorkspaceFiles();
        assertThat(none.getSessionStore().getWorkspaceId()).isEmpty();

        ManagedAgentProperties staticRuntime = enabledStore();
        staticRuntime.getRuntimeBroker().setProvisioner("static");
        staticRuntime.getRuntimeBroker().setWorkspaceCwd(workspace.toString());
        staticRuntime.validateWorkspaceFiles();
        assertThat(staticRuntime.getSessionStore().getWorkspaceId()).isEmpty();

        ManagedAgentProperties disabled = new ManagedAgentProperties();
        disabled.getRuntimeBroker().setWorkspaceCwd(workspace.toString());
        disabled.validateWorkspaceFiles();
        assertThat(disabled.getSessionStore().getWorkspaceId()).isEmpty();
    }

    // 【補足】存在しない workspace-cwd は実パスに解決できないため、識別子を作らず例外で拒否することを検証する。
    @Test
    void refusesAWorkspaceDirectoryThatCannotBeResolved(@TempDir Path workspace) {
        ManagedAgentProperties properties = enabledStore();
        properties.getRuntimeBroker().setWorkspaceCwd(workspace.resolve("missing").toString());
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Runtime Broker workspace cwd could not be resolved");
    }

    // 【補足】ストアを有効化し、追加のプロパティ（可変長引数 values）を与えて起動したときの base-url が expected と
    // 一致するか検証するヘルパー。as(...) で失敗時にどの設定の組み合わせだったかをメッセージに出す。
    private void assertBaseUrl(String expected, String... values) {
        context.withPropertyValues(STORE_ENABLED + "=true").withPropertyValues(values)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(store(started).getBaseUrl()).as(String.join(", ", values))
                            .isEqualTo(expected);
                });
    }

    private static ManagedAgentProperties.SessionStore store(
            org.springframework.context.ApplicationContext started) {
        return started.getBean(ManagedAgentProperties.class).getSessionStore();
    }

    private static ManagedAgentProperties enabledStore() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setEnabled(true);
        return properties;
    }

    // 【補足】本番でストア有効時にだけ登録されるルート群の代わりとなるダミー Bean（storeRoutes）を持つ設定。
    // @ConditionalOnProperty は Environment の値を見るため、プレースホルダ解決後の有効/無効がこの Bean の有無に現れる。
    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class StoreConfiguration {
        @Bean
        @ConditionalOnProperty(prefix = "qwen.managed-agent.session-store", name = "enabled", havingValue = "true")
        Object storeRoutes() {
            return new Object();
        }
    }
}
