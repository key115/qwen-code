package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunObjectStoreClient;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.Filter;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.core.Ordered;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.Principal;
import java.util.ArrayList;

// 【補足】このファイルの役割: HostedShellLifecycleRecoveryIT が「別プロセス（子 JVM）」として起動する
// Spring 制御プレーン（ManagedAgentServerApplication）の起動用 main クラス。
// 子プロセスにしているのは、テストから SIGKILL（Process.destroyForcibly()）で Spring だけを殺し、
// 再起動して復旧できるかを検証するため（同じ JVM 内ではプロセスごと強制終了できない）。
// 起動時に次の 2 つをテスト用に差し替える:
//   1. 認証: X-G0-Fixture-Actor ヘッダーの値をそのままログインユーザー（AuthenticatedTenantActor）とみなすフィルター。
//   2. オブジェクトストレージ（Aliyun OSS）: Mockito で作った偽 OSS。実体はローカルディレクトリ（objects）への読み書き。
// 起動完了後、pid とポートを ready ファイルに書き出し、親テストはそのファイルの出現を待つ。
public final class HostedShellLifecycleFixtureMain {
    private HostedShellLifecycleFixtureMain() { }

    // 【補足】args[0] は親テスト（HostedShellLifecycleRecoveryIT.startSpring()）が書いた設定 JSON のパス。
    // JSON の中身: tenant（テナント ID）、objects（偽 OSS の保存先ディレクトリ）、
    // properties（Spring のプロパティ一式）、ready（起動完了を知らせるファイルのパス）。
    public static void main(String[] args) throws Exception {
        var json = new ObjectMapper();
        var config = json.readTree(Files.readString(Path.of(args[0])));
        String tenant = config.path("tenant").asText();
        Path objects = Path.of(config.path("objects").asText());
        // 【補足】properties を "--key=value" 形式のコマンドライン引数に変換して Spring Boot に渡す
        // （Spring Boot はコマンドライン引数を最優先のプロパティソースとして扱う）。
        var arguments = new ArrayList<String>();
        config.path("properties").fields().forEachRemaining(entry ->
                arguments.add("--" + entry.getKey() + "=" + entry.getValue().asText()));
        var spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(context -> {
                    // 【補足】ApplicationContextInitializer: Bean 定義の読み込み前に呼ばれるフック。
                    // ここで登録した Bean は、本番の自動設定より先に存在するため本番の Bean を置き換えられる。
                    // 以下は認証フィルター（Servlet Filter）。リクエストを HttpServletRequestWrapper で包み、
                    // getUserPrincipal() が X-G0-Fixture-Actor ヘッダーの値を actorId とする
                    // AuthenticatedTenantActor を返すようにする。ヘッダーが無ければ未認証（null）。
                    // 本番の認証基盤を用意せずに「テナント内の特定ユーザーとして API を叩く」ための仕掛け。
                    var authentication = new FilterRegistrationBean<Filter>((request, response, chain) ->
                            chain.doFilter(new HttpServletRequestWrapper((HttpServletRequest) request) {
                                @Override
                                public Principal getUserPrincipal() {
                                    String actor = getHeader("X-G0-Fixture-Actor");
                                    return actor == null ? null : new AuthenticatedTenantActor() {
                                        public String tenantId() { return tenant; }
                                        public String actorId() { return actor; }
                                        public String getName() { return actor; }
                                    };
                                }
                            }, response));
                    // 【補足】最優先で実行し、非同期リクエスト（SSE など）にも適用し、
                    // 公開 API（/v1/agents/*）と Web Shell API の両方に掛ける。
                    authentication.setOrder(Ordered.HIGHEST_PRECEDENCE);
                    authentication.setAsyncSupported(true);
                    authentication.addUrlPatterns("/v1/agents/*", "/api/agent/web-shell/v1/*");
                    context.getBeanFactory().registerSingleton("l4Authentication", authentication);
                    // Object bytes must survive the Spring SIGKILL/restart recovery cut.
                    // オブジェクトのバイト列は、Spring を SIGKILL して再起動する復旧区間を越えて保持されなけれ
                    // ばならない。
                    // 【補足】そのため偽 OSS はメモリではなくディスク（objects ディレクトリ）に保存する。
                    // Mockito.mock の第 2 引数は既定応答（Answer）で、呼ばれたメソッド名ごとに switch 式で振る舞いを決める。
                    //   - getBucketVersioning / getBucketAcl: 起動時の検査用。バージョニング無し・非公開（Private）バケットを装う。
                    //   - putObject: CREATE_NEW で書き込み、既に存在すれば OSS と同じ「FileAlreadyExists」例外を投げる（上書き禁止の検証）。
                    //   - getObject: ファイルを読み出す。無ければ OSS の「NoSuchKey」例外。
                    //   - deleteObject: ファイル削除（GC がオブジェクトを消したかをテストがディスク上で確認できる）。
                    //   - それ以外の呼び出しは想定外として AssertionError にし、未知の I/O を見逃さない。
                    var acl = new com.aliyun.oss.model.AccessControlList();
                    acl.setCannedACL(com.aliyun.oss.model.CannedAccessControlList.Private);
                    var oss = org.mockito.Mockito.mock(com.aliyun.oss.OSS.class, invocation -> switch (invocation.getMethod().getName()) {
                        case "getBucketVersioning" -> new com.aliyun.oss.model.BucketVersioningConfiguration();
                        case "getBucketAcl" -> acl;
                        case "putObject" -> {
                            var put = (com.aliyun.oss.model.PutObjectRequest) invocation.getArgument(0);
                            Path object = objects.resolve(put.getKey());
                            Files.createDirectories(object.getParent());
                            try {
                                Files.write(object, put.getInputStream().readAllBytes(), java.nio.file.StandardOpenOption.CREATE_NEW);
                            } catch (java.nio.file.FileAlreadyExistsException exists) {
                                throw new com.aliyun.oss.OSSException("Object already exists", "FileAlreadyExists",
                                        "request", "host", put.getBucketName(), put.getKey(), "resource");
                            }
                            yield new com.aliyun.oss.model.PutObjectResult();
                        }
                        case "getObject" -> {
                            var object = new com.aliyun.oss.model.OSSObject();
                            try {
                                object.setObjectContent(Files.newInputStream(objects.resolve(invocation.<String>getArgument(1))));
                            } catch (java.nio.file.NoSuchFileException missing) {
                                throw new com.aliyun.oss.OSSException("Object not found", "NoSuchKey",
                                        "request", "host", invocation.getArgument(0), invocation.getArgument(1), "resource");
                            }
                            yield object;
                        }
                        case "deleteObject" -> {
                            Files.deleteIfExists(objects.resolve(invocation.<String>getArgument(1)));
                            yield null;
                        }
                        case "shutdown" -> null;
                        case "toString" -> "l4-publication-fixture";
                        default -> throw new AssertionError("Unexpected object I/O: " + invocation.getMethod().getName());
                    });
                    // 【補足】本番では AliyunToolPublicationStorageAutoConfiguration が同名 Bean "toolPublicationOss"
                    // を作るが、ここで先に登録して偽 OSS をラップした AliyunObjectStoreClient に差し替える。
                    context.addBeanFactoryPostProcessor(factory -> factory.registerSingleton("toolPublicationOss", new AliyunObjectStoreClient(oss)));
                }).run(arguments.toArray(String[]::new));
        // 【補足】起動完了の通知。一時ファイル（.tmp）に書いてから ATOMIC_MOVE で改名するので、
        // 親テストが書きかけの JSON を読んでしまうことがない。親は pid が自分の起動したプロセスと一致するかも確認する。
        Path ready = Path.of(config.path("ready").asText());
        Path writing = ready.resolveSibling(ready.getFileName() + ".tmp");
        json.writeValue(writing.toFile(), java.util.Map.of("pid", ProcessHandle.current().pid(),
                "port", spring.getWebServer().getPort()));
        Files.move(writing, ready, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
    }
}
