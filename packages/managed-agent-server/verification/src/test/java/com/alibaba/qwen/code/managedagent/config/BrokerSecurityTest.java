package com.alibaba.qwen.code.managedagent.config;

import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.boot.autoconfigure.web.servlet.WebMvcProperties;

import java.net.InetAddress;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: BrokerSecurity（server の config パッケージ）の起動時検証の単体テスト。
// BrokerSecurity は、設定（ManagedAgentProperties）と待ち受けアドレス（ServerProperties）を見て
// 認証モード（OPEN = 認証なし / SIGNED = 署名付きリクエスト）を決め、危険な組み合わせなら
// IllegalStateException で起動を止める「フェイルクローズ（fail-closed）」の門番。
// 典型的なルール:
//   - auth.mode=auto はループバック（127.0.0.1 / ::1）なら OPEN、それ以外の公開アドレスでは起動拒否
//   - 公開アドレスで認証なし/平文 HTTP を使うには allow-insecure-bind の明示が必要
//   - /internal/** の内部 API を公開リスナーから分離するため、内部ポート（internal-server.port）や
//     binding-key を要求する
// テストは Spring を起動せず、security() ヘルパーで BrokerSecurity を直接 new して例外の有無と文言を確かめる。
class BrokerSecurityTest {
    private static final String KEY =
            "0123456789abcdef0123456789abcdef";

    // 【補足】ローカルディレクトリの取り込み（サーバー機のファイルを読む強い権限）を有効にするには、
    // 「誰の操作か」を確定できる仕組みが必要。OPEN では信頼済み actor ヘッダーの設定が必須で、
    // さらに単一利用者向け機能なので 0.0.0.0（全インターフェース）での待ち受けは allow-insecure-bind でも拒否する。
    @Test
    void localDirectoryImportRequiresExplicitTrustedLoopbackAuthority() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .hasMessageContaining("trusted actor header");
        properties.setTrustedActorHeader("X-Qwen-Actor-Id");
        assertThatCode(() -> security(properties, "127.0.0.1")).doesNotThrowAnyException();
        properties.getAuth().setAllowInsecureBind(true);
        assertThatThrownBy(() -> security(properties, "0.0.0.0")).hasMessageContaining("single-user");
    }

    // 【補足】署名モード（signed）でループバック（IPv4 / IPv6）待ち受けなら、ローカルディレクトリ取り込みを許可する。
    @Test
    void localDirectoryImportAcceptsSignedLoopbackAuthority() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        for (String address : new String[] {"127.0.0.1", "::1"}) {
            assertThat(security(properties, address).getMode())
                    .as(address).isEqualTo(BrokerSecurity.Mode.SIGNED);
        }
    }

    // 【補足】署名モードでも、ループバック以外（ワイルドカード・LAN アドレス・未指定 null）で待ち受けるなら
    // ローカルディレクトリ取り込みは拒否する。allow-insecure-bind でも上書きできない。
    @Test
    void localDirectoryImportRefusesSignedRemoteListenersEvenWithInsecureOverride() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        properties.getAuth().setAllowInsecureBind(true);
        for (String address : new String[] {"0.0.0.0", "10.0.0.8", null}) {
            assertThatThrownBy(() -> security(properties, address))
                    .as(address).hasMessageContaining("single-user");
        }
    }

    // 【補足】既定（auth.mode=auto）でループバック待ち受けなら OPEN（ローカル開発向けの認証なし）になる。
    @Test
    void autoResolvesOpenOnLoopback() throws Exception {
        BrokerSecurity security = security(new ManagedAgentProperties(),
                "127.0.0.1");
        assertThat(security.getMode()).isEqualTo(BrokerSecurity.Mode.OPEN);
    }

    // 【補足】auto でも allow-insecure-bind を明示すれば、0.0.0.0 待ち受けで OPEN を許す（利用者が危険を承知した場合）。
    @Test
    void autoHonorsTheInsecureBindOverride() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setAllowInsecureBind(true);
        assertThat(security(properties, "0.0.0.0").getMode())
                .isEqualTo(BrokerSecurity.Mode.OPEN);
    }

    // 【補足】ランタイムブローカー（runtime broker）を有効にした場合、公開リスナーがループバックなら問題ないが、
    // 外部アドレスで待ち受けるなら内部 API 用の別ポート（internal-server.port）が必須。
    // 内部 API を公開ポートに同居させると外部から到達できてしまうため。
    @Test
    void runtimeBrokerRequiresAnInternalPortOnANonLoopbackPublicListener() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setEnabled(true);
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();

        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        properties.getAuth().setAllowInsecureBind(true);
        assertThatThrownBy(() -> security(properties, "10.0.0.8"))
                .hasMessageContaining("internal-server.port");
        properties.getInternalServer().setPort(8081);
        assertThatCode(() -> security(properties, "10.0.0.8"))
                .doesNotThrowAnyException();
    }

    // 【補足】次の 2 テストは、URL パスで内部 API を判別するフィルターがすり抜けられる設定を拒否する。
    // context-path（全 URL の前に付く接頭辞、例: /broker）や Spring MVC の servlet.path を変えると、
    // フィルターが想定する "/internal/..." の位置がずれてしまう。
    @Test
    void refusesAContextPathThatWouldBypassThePathFilters()
            throws Exception {
        ServerProperties server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        server.getServlet().setContextPath("/broker");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        assertThatThrownBy(() -> new BrokerSecurity(properties, server, new WebMvcProperties()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("context-path");
    }

    @Test
    void refusesANonRootServletPathThatWouldBypassThePathFilters()
            throws Exception {
        ServerProperties server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        WebMvcProperties mvc = new WebMvcProperties();
        mvc.getServlet().setPath("/broker");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        assertThatThrownBy(() -> new BrokerSecurity(properties, server, mvc))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("servlet.path");
    }

    // 【補足】セッションストアの URL（Harness が状態を読み書きしに来る先）の検証。
    // Harness 側のクライアントは非ループバックの平文 http を拒否するので、サーバー起動時点で同じ規則で弾き、
    // 「起動はできたが全 Harness が接続に失敗する」状態を防ぐ。
    // 拒否: http://broker.internal、http://127.example.com（127 で始まるだけのホスト名）、http://127
    // 許可: allow-insecure-http を明示した場合、https、各種ループバック表記（127.1 = 127.0.0.1 の短縮形など）
    @Test
    void refusesAPlaintextStoreUrlEveryHarnessWouldReject()
            throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore()
                .setBaseUrl("http://broker.internal:4183");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("allow-insecure-http");
        properties.getSessionStore()
                .setBaseUrl("http://127.example.com:4183");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("allow-insecure-http");
        // A bare "127" is not loopback either: WHATWG URL parsing maps it
        // to 0.0.0.127, which the client refuses.
        // "127" 単独もループバックではない。WHATWG の URL 解析では 0.0.0.127 に変換され、クライアントは
        // これを拒否する。
        properties.getSessionStore().setBaseUrl("http://127:4183");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("allow-insecure-http");
        properties.getSessionStore().setAllowInsecureHttp(true);
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
        properties.getSessionStore().setAllowInsecureHttp(false);
        properties.getSessionStore()
                .setBaseUrl("https://broker.internal:4183");
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
        for (String loopback : new String[] {"http://127.0.0.1:4183",
                "http://localhost:4183", "http://broker.localhost:4183",
                "http://[::1]:4183", "http://127.1:4183"}) {
            properties.getSessionStore().setBaseUrl(loopback);
            assertThatCode(() -> security(properties, "127.0.0.1"))
                    .as(loopback)
                    .doesNotThrowAnyException();
        }
    }

    // 【補足】ツール公開サービス（tool publication）の URL も、非ループバックの平文 http は拒否する
    // （allow-insecure-bind で上書き可）。https なら許可。
    @Test
    void refusesAPlaintextNonLoopbackPublicationUrl() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getToolPublication().setEnabled(true);
        properties.getToolPublication()
                .setServiceBaseUrl("http://publication.internal:4184");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("service-base-url");
        properties.getAuth().setAllowInsecureBind(true);
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
        properties.getAuth().setAllowInsecureBind(false);
        properties.getToolPublication()
                .setServiceBaseUrl("https://publication.internal:4184");
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();

        // The consumer resolves /internal/... against the base, so a path
        // prefix or a loopback spelling outside its literal set is refused
        // even with TLS.
        // 利用側はベース URL を基準に /internal/... を解決する。そのため、TLS でもパス接頭辞を含む URL
        // や、許可したリテラル集合にないループバック表記を拒否する。
        for (String bad : new String[] {
                "https://publication.internal:4184/broker/",
                "http://127.0.0.2:4184"}) {
            properties.getToolPublication().setServiceBaseUrl(bad);
            assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                    .as(bad)
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("service-base-url");
        }
        for (String good : new String[] {"http://127.0.0.1:4184",
                "http://localhost:4184", "http://[::1]:4184"}) {
            properties.getToolPublication().setServiceBaseUrl(good);
            assertThatCode(() -> security(properties, "127.0.0.1"))
                    .as(good)
                    .doesNotThrowAnyException();
        }
    }

    // 【補足】allow-insecure-bind で安全チェックを飛ばした場合、飛ばしたチェックの名前をすべてログに出すことの確認。
    // Logback の ListAppender をロガーに一時的に付けてログ出力をメモリに集め、メッセージに
    // skipped= と各ガード名（public-bind など）が含まれるかを見る。運用者が「何を無効にしたか」を把握できるようにするため。
    @Test
    void theInsecureBindOverrideNamesEveryGuardItSkips() throws Exception {
        ch.qos.logback.classic.Logger logger =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(BrokerSecurity.class);
        ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent> appender =
                new ch.qos.logback.core.read.ListAppender<>();
        appender.start();
        logger.addAppender(appender);
        try {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getAuth().setAllowInsecureBind(true);
            properties.getSessionStore().setEnabled(true);
            properties.getHarness().setEnabled(true);
            properties.getHarness().setBaseUrl("http://10.0.0.9:4170");
            properties.getToolPublication().setEnabled(true);
            properties.getToolPublication()
                    .setServiceBaseUrl("http://10.0.0.10:4184");
            BrokerSecurity security = security(properties, "10.0.0.8");
            assertThat(security.getMode()).isEqualTo(BrokerSecurity.Mode.OPEN);
            assertThat(appender.list).anySatisfy(event -> assertThat(
                    event.getFormattedMessage())
                    .contains("skipped=")
                    .contains("public-bind")
                    .contains("internal-binding-key")
                    .contains("harness-transport")
                    .contains("publication-transport"));
        } finally {
            logger.detachAppender(appender);
        }
    }

    // 【補足】auto のまま外部アドレス・ワイルドカード・未指定（null = 全インターフェース）で待ち受けると、
    // auth.mode を明示せよというエラーで起動を拒否する。
    @Test
    void autoRefusesNonLoopbackAndWildcardAddresses() throws Exception {
        for (String address : new String[] {"0.0.0.0", "10.0.0.8"}) {
            assertThatThrownBy(
                            () -> security(new ManagedAgentProperties(),
                                    address))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("auth.mode");
        }
        assertThatThrownBy(() -> security(new ManagedAgentProperties(), null))
                .isInstanceOf(IllegalStateException.class);
    }

    // 【補足】mode=open を明示しても、外部アドレスでは allow-insecure-bind が無い限り拒否する。
    @Test
    void openRequiresLoopbackUnlessExplicitlyOverridden() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("open");
        assertThatThrownBy(() -> security(properties, "10.0.0.8"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("allow-insecure-bind");
        properties.getAuth().setAllowInsecureBind(true);
        assertThat(security(properties, "10.0.0.8").getMode())
                .isEqualTo(BrokerSecurity.Mode.OPEN);
    }

    // 【補足】mode=signed の検証: 署名鍵が無い・短すぎる場合は拒否。信頼済み actor ヘッダーとの併用も拒否する
    // （ヘッダーを付けるだけで署名を迂回できてしまうため）。条件を満たせば外部アドレスでも SIGNED で起動し、鍵は 32 バイト。
    @Test
    void signedRequiresAdequateKeyAndNoHeaderStandIn() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("signing-key");
        properties.getAuth().setSigningKey("short");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class);
        properties.getAuth().setSigningKey(KEY);
        properties.setTrustedActorHeader("X-E2E-Trusted-Actor");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("trusted-actor-header");
        properties.setTrustedActorHeader("");
        BrokerSecurity security = security(properties, "10.0.0.8");
        assertThat(security.getMode()).isEqualTo(BrokerSecurity.Mode.SIGNED);
        assertThat(security.getSigningKey()).hasSize(32);
    }

    // 【補足】未知のモード（mtls）は黙って既定値にせず、使えるモード名を示して拒否する。
    @Test
    void rejectsAnUnknownMode() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("mtls");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("auto, open or signed");
    }

    // 【補足】内部 API（セッションストア・ツール公開など）がループバックの外から到達可能になる場合は、
    // 内部呼び出しを認証する binding-key が必須。3 つのケースを確認する:
    // 1. 公開リスナーが外部アドレスでセッションストア有効 → binding-key が必要
    // 2. 専用内部リスナーを 0.0.0.0 で待ち受け → 必要。127.0.0.1 や空文字（= ループバック）なら不要
    // 3. 外部アドレスでツール公開を有効 → 必要
    @Test
    void internalSurfaceLeavingLoopbackRequiresTheBindingKey()
            throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        properties.getSessionStore().setEnabled(true);
        assertThatThrownBy(() -> security(properties, "10.0.0.8"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("binding-key");
        properties.getSessionStore().setBindingKey(
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        assertThatCode(() -> security(properties, "10.0.0.8"))
                .doesNotThrowAnyException();

        ManagedAgentProperties dedicated = new ManagedAgentProperties();
        dedicated.getInternalServer().setPort(4183);
        dedicated.getInternalServer().setAddress("0.0.0.0");
        assertThatThrownBy(() -> security(dedicated, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("binding-key");
        dedicated.getInternalServer().setAddress("127.0.0.1");
        assertThatCode(() -> security(dedicated, "127.0.0.1"))
                .doesNotThrowAnyException();
        // A blank address (unset template variable) binds loopback, exactly
        // as the connector resolves it.
        // アドレスが空白（テンプレート変数が未設定）なら、コネクターの解決規則どおりループバックに
        // バインドする。
        dedicated.getInternalServer().setAddress("");
        assertThatCode(() -> security(dedicated, "127.0.0.1"))
                .doesNotThrowAnyException();

        ManagedAgentProperties publications = new ManagedAgentProperties();
        publications.getAuth().setMode("signed");
        publications.getAuth().setSigningKey(KEY);
        publications.getToolPublication().setEnabled(true);
        assertThatThrownBy(() -> security(publications, "10.0.0.8"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("binding-key");
    }

    @Test
    void refusesAnInternalPortEqualToThePublicPort() throws Exception {
        // Equal port numbers on different addresses bind two sockets, and
        // the port-based routing filter would serve /internal/** on the
        // public address.
        // 日本語
        // アドレスが違えば同じポート番号でも 2 つのソケットをバインドできてしまう。すると、ポート番号で
        // 振り分けるルーティングフィルターが公開アドレス側でも /internal/** を提供してしまう。
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getInternalServer().setPort(8080);
        properties.getInternalServer().setAddress("127.0.0.1");
        ServerProperties server = new ServerProperties();
        server.setAddress(InetAddress.getByName("10.0.0.8"));
        server.setPort(8080);
        properties.getAuth().setAllowInsecureBind(true);
        assertThatThrownBy(() -> new BrokerSecurity(properties, server, new WebMvcProperties()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("internal-server.port");
        // An unset server.port is the Spring Boot default 8080.
        // server.port が未設定なら Spring Boot の既定値 8080 を使う。
        server.setPort(null);
        assertThatThrownBy(() -> new BrokerSecurity(properties, server, new WebMvcProperties()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("internal-server.port");
        properties.getInternalServer().setPort(8081);
        assertThatCode(() -> new BrokerSecurity(properties, server, new WebMvcProperties()))
                .doesNotThrowAnyException();
    }

    // 【補足】署名の時刻ずれ許容幅（allowed-drift）が 1 秒未満なら拒否する。
    // 署名検証は秒単位で比較するため、500ms は 0 秒に切り捨てられ、すべてのリクエストが拒否されてしまう
    // （BrokerSecurity のコンストラクター内のコメント参照）。
    @Test
    void refusesASubSecondSignatureDrift() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setAllowedDrift(
                java.time.Duration.ofMillis(500));
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("allowed-drift");
    }

    // 【補足】内部ポート（4183）を分けているのに、セッションストア URL がループバックの別ポート（8080 = 公開ポート）を
    // 指していたら設定ミスとして拒否する。内部 API は内部ポートでしか提供されないので、そのままでは必ず失敗する。
    @Test
    void refusesALoopbackStoreUrlMissingTheInternalPort() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:8080");
        properties.getInternalServer().setPort(4183);
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("base-url");
        properties.getSessionStore()
                .setBaseUrl("http://127.0.0.1:4183");
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
    }

    // 【補足】Harness の接続先 URL（harness.base-url）も、非ループバックの平文 http は拒否
    // （https なら可、allow-insecure-bind で上書き可）。127.1 のような短縮ループバック表記は許可する。
    @Test
    void refusesAPlaintextNonLoopbackHarnessUrl() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setBaseUrl("http://10.0.0.9:4170");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("harness.base-url");
        properties.getHarness().setBaseUrl("https://harness.internal:4170");
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
        properties.getHarness().setBaseUrl("http://10.0.0.9:4170");
        properties.getAuth().setAllowInsecureBind(true);
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
        // Abbreviated loopback spellings the client accepts (URI.getHost is
        // null for them, so the authority fallback must classify them).
        // クライアントが受け付けるループバックの短縮表記。これらに対して URI.getHost は null
        // を返すため、authority を使う代替処理で分類する必要がある。
        properties.getAuth().setAllowInsecureBind(false);
        properties.getHarness().setBaseUrl("http://127.1:4170");
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
    }

    // 【補足】チャネル機能（GitHub などの外部連携）を有効にするには、内部 API 用の分離リスナー（internal-server.port）が必須。
    @Test
    void refusesChannelsEnabledWithoutAnIsolatedInternalListener()
            throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getChannels().setEnabled(true);
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("internal-server.port");
        properties.getInternalServer().setPort(4183);
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
    }

    // 【補足】公開 API の署名鍵と内部 API の binding-key に同じ値を使うのは拒否する。
    // 片方が漏れたときにもう片方の境界まで破られないよう、鍵を分離させるため。
    @Test
    void refusesReusingTheSigningKeyAsTheBindingKey() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        properties.getSessionStore().setBindingKey(KEY);
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("must differ");
        properties.getSessionStore().setBindingKey(
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
    }

    // 【補足】isLoopback() の判定表。127.0.0.0/8 全体、localhost（大文字小文字無視）、IPv6 の ::1 の各表記は true。
    @Test
    void classifiesLoopbackAddresses() {
        for (String loopback : new String[] {"127.0.0.1", "127.1.2.3",
                "localhost", "LOCALHOST", "::1", "[::1]",
                "0:0:0:0:0:0:0:1"}) {
            assertThat(BrokerSecurity.isLoopback(loopback)).isTrue();
        }
        // Only resolver-independent negatives: a hostname lookup answers
        // whatever the runner's resolver says (a catch-all resolver maps
        // anything to loopback, which is then genuinely loopback).
        // リゾルバーに依存しない否定例だけを扱う。ホスト名の解決結果はランナーのリゾルバー次第であり、
        // すべてをループバックに解決する環境なら、その結果は実際にループバックである。
        for (String remote : new String[] {"0.0.0.0", "10.0.0.8",
                "192.168.1.1", "", " "}) {
            assertThat(BrokerSecurity.isLoopback(remote)).isFalse();
        }
        assertThat(BrokerSecurity.isLoopback(null)).isFalse();
    }

    // 【補足】指定アドレス（null なら未指定 = 全インターフェース）で待ち受ける ServerProperties を作り、
    // BrokerSecurity を生成するヘルパー。検証に失敗するとコンストラクターが IllegalStateException を投げる。
    private static BrokerSecurity security(ManagedAgentProperties properties,
            String address) throws Exception {
        ServerProperties server = new ServerProperties();
        server.setAddress(address == null ? null
                : InetAddress.getByName(address));
        return new BrokerSecurity(properties, server, new WebMvcProperties());
    }
}
