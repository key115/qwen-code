package com.alibaba.qwen.code.runtimebroker.http;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.apache.catalina.startup.Tomcat;
import org.apache.tomcat.util.descriptor.web.FilterDef;
import org.apache.tomcat.util.descriptor.web.FilterMap;
import org.springframework.context.annotation.AnnotationConfigUtils;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.MapPropertySource;
import org.springframework.mock.web.MockServletContext;
import org.springframework.web.context.support.GenericWebApplicationContext;
import org.springframework.web.multipart.support.StandardServletMultipartResolver;
import org.springframework.web.servlet.DispatcherServlet;
import org.springframework.web.servlet.config.annotation.EnableWebMvc;

import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Comparator;
import java.util.Map;
import java.util.concurrent.ThreadPoolExecutor;

// 【補足】このファイルの役割: Runtime Broker の HTTP API（RuntimeBrokerHttpController）を、
// Spring Boot を丸ごと起動せずに「本物の組み込み Tomcat ＋ Spring MVC」で動かすためのテスト用フィクスチャ。
// テスト側は任意の RuntimeBrokerService（多くはモック）とトークンを渡し、start() 後に getBaseUri() へ
// 実際の HTTP リクエストを送って、認証フィルター・ルーティング・エラー応答を含めた振る舞いを検証する。
// 主な利用元: http/RuntimeBrokerHttpExecutorTest.java、persistence/RuntimeBrokerHttpControllerTest.java、
// RuntimeRecoveryTest.java など。try-with-resources で使い、close() で Tomcat・Spring・サービス・一時ディレクトリを片付ける。
public final class RuntimeBrokerHttpControllerTestFixture implements AutoCloseable {
    // 【補足】API のパス接頭辞（本番コントローラーの定数をそのまま公開し、テストで URL を組み立てやすくする）。
    public static final String ROUTE_PREFIX = RuntimeBrokerHttpController.ROUTE_PREFIX;
    private final GenericWebApplicationContext applicationContext;
    private final RuntimeBrokerService service;
    private final Path baseDirectory;
    private Tomcat tomcat;
    private boolean closed;

    public RuntimeBrokerHttpControllerTestFixture(String token,
            RuntimeBrokerService service) throws Exception {
        // 【補足】Spring の Web 用アプリケーションコンテキストを手作業で組み立てる。
        // 1. Bearer 認証に使うトークンを ManagedAgentProperties に設定
        // 2. @Autowired 等のアノテーション処理を有効化（registerAnnotationConfigProcessors）
        // 3. runtime-broker を有効にするプロパティを最優先で追加（コントローラーの条件付き有効化を満たすため）
        // 4. 渡された service を Bean として登録。destroyMethodName を "" にして Spring に close させず、
        //    このフィクスチャの close() で明示的に閉じる。本番の Bean 名に合わせた別名も登録する
        // 5. MVC 設定・認証フィルター・multipart 解決・コントローラーを登録して refresh() で起動
        this.service = service;
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setToken(token);
        applicationContext = new GenericWebApplicationContext(new MockServletContext());
        AnnotationConfigUtils.registerAnnotationConfigProcessors(
                applicationContext.getDefaultListableBeanFactory());
        applicationContext.getEnvironment().getPropertySources().addFirst(
                new MapPropertySource("brokerFixture", Map.of(
                        "qwen.managed-agent.runtime-broker.enabled", "true")));
        applicationContext.registerBean("embeddedRuntimeBroker",
                RuntimeBrokerService.class, () -> service,
                definition -> definition.setDestroyMethodName(""));
        applicationContext.registerAlias("embeddedRuntimeBroker",
                "runtimeBrokerService");
        applicationContext.registerBean(ManagedAgentProperties.class,
                () -> properties);
        applicationContext.registerBean(WebConfiguration.class);
        applicationContext.registerBean(RuntimeBrokerAuthenticationFilter.class);
        applicationContext.registerBean("multipartResolver",
                StandardServletMultipartResolver.class);
        applicationContext.registerBean(RuntimeBrokerHttpController.class);
        applicationContext.refresh();
        baseDirectory = Files.createTempDirectory("broker-spring-fixture-");
    }

    // 【補足】組み込み Tomcat を 127.0.0.1 の空きポート（setPort(0) で OS に自動割り当て）で起動する。
    // 認証フィルターを全パス（/*）の先頭に登録し、その後ろで Spring の DispatcherServlet がコントローラーへ振り分ける。
    // 非同期処理（async）を有効にしているのは、コントローラーが CompletableFuture 等で非同期に応答するため。
    public void start() throws Exception {
        tomcat = new Tomcat();
        tomcat.setBaseDir(baseDirectory.toString());
        tomcat.setHostname("127.0.0.1");
        tomcat.setPort(0);
        var context = tomcat.addContext("", null);
        FilterDef authentication = new FilterDef();
        authentication.setFilterName("brokerAuthentication");
        authentication.setFilter(applicationContext.getBean(
                RuntimeBrokerAuthenticationFilter.class));
        authentication.setAsyncSupported("true");
        context.addFilterDef(authentication);
        FilterMap authenticationMapping = new FilterMap();
        authenticationMapping.setFilterName("brokerAuthentication");
        authenticationMapping.addURLPattern("/*");
        authenticationMapping.setDispatcher("REQUEST");
        context.addFilterMapBefore(authenticationMapping);
        var dispatcher = Tomcat.addServlet(context, "dispatcher",
                new DispatcherServlet(applicationContext));
        dispatcher.setAsyncSupported(true);
        context.addServletMappingDecoded("/", "dispatcher");
        tomcat.start();
    }

    public URI getBaseUri() {
        return URI.create("http://127.0.0.1:" + tomcat.getConnector().getLocalPort() + "/"); // 【補足】実際に割り当てられたポートを使う
    }

    // 【補足】コントローラー内部の RuntimeBrokerHttpProtocol が持つ処理用スレッドプール（executor）を
    // リフレクション（private フィールドの読み出し）で取り出す。RuntimeBrokerHttpExecutorTest が
    // キューの長さやスレッド数を観察するためだけに使う、テスト専用の抜け道。
    ThreadPoolExecutor executor() throws Exception {
        Object controller = applicationContext.getBean(RuntimeBrokerHttpController.class);
        var protocolField = RuntimeBrokerHttpController.class.getDeclaredField("protocol");
        protocolField.setAccessible(true);
        Object protocol = protocolField.get(controller);
        var field = RuntimeBrokerHttpProtocol.class.getDeclaredField("executor");
        field.setAccessible(true);
        return (ThreadPoolExecutor) field.get(protocol);
    }

    // 【補足】後片付け。2 回目以降の呼び出しは何もしない（冪等）。
    // Tomcat の停止で例外が出ても、Spring コンテキスト・サービス・一時ディレクトリの削除は必ず行い、
    // 最後に Tomcat の例外を投げ直す（途中で止めると資源が残るため）。
    // ディレクトリは reverseOrder（深い順）に並べて、中身→親の順に削除する。
    @Override
    public void close() throws Exception {
        if (closed) {
            return;
        }
        closed = true;
        Exception failure = null;
        if (tomcat != null) {
            try {
                tomcat.stop();
                tomcat.destroy();
            } catch (Exception error) {
                failure = error;
            }
        }
        applicationContext.close();
        service.close();
        try (var paths = Files.walk(baseDirectory)) {
            paths.sorted(Comparator.reverseOrder()).forEach(path -> {
                try {
                    Files.deleteIfExists(path);
                } catch (Exception error) {
                    throw new IllegalStateException(error);
                }
            });
        }
        if (failure != null) {
            throw failure;
        }
    }

    // 【補足】Spring MVC（JSON 変換やハンドラーマッピング）を有効にするための空の設定クラス。
    @Configuration(proxyBeanMethods = false)
    @EnableWebMvc
    static class WebConfiguration {
    }
}
