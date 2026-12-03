package com.alibaba.qwen.code.managedagent.maintenance;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCsiApplicationStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCsiReservationStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCsiRuntimeAccess;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.http.RuntimeBrokerHttpServer;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedCsiFilesProtocol;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;

// 【補足】このファイルの役割: 1 つの CSI プライベートセッション専用の Runtime Broker を、Spring Boot を使わずに
// 単独プロセスとして起動する運用者向けのエントリポイント（main）。
// 使い方: serve <reviewed-runtime-json> <port>（text / retire は WorkspaceCsiHostedMain に委譲）。
// 起動の流れ:
//   1. レビュー済みの要求 JSON（Request）と環境変数（K2_* 系の DB・Kubernetes・トークン設定）を読む。
//   2. csiRuntimeGraph() で DB リポジトリ群を組み立て、対象セッションのランタイムを解決する。
//   3. Kubernetes API クライアントと CSI ランタイムのプロビジョナーを作り、RuntimeBrokerService を構成する。
//   4. ループバック（127.0.0.1 / ::1）上の指定ポートで RuntimeBrokerHttpServer を起動し、
//      終了シグナル（シャットダウンフック）を受けるまで待機する。
// このディレクトリはビルド対象外のアーカイブ（managed-kubernetes-archive/README.md 参照）。
/** Explicit one-Session CSI operator; ordinary Spring and Hosted selectors remain closed. （一つのセッションを明示して操作する CSI 運用者用コマンド。通常の Spring や Hosted の選択経路は引き続き閉じている。） */
public final class WorkspaceCsiRuntimeMain {
    private WorkspaceCsiRuntimeMain() {
    }

    public record Request(WorkspaceCsiRegistration registration, String sessionId, String runtimeRequestKey,
            String image, List<String> command, List<com.alibaba.qwen.code.managedagent.contracts.runtime.WorkerArtifact> artifacts,
            com.alibaba.qwen.code.managedagent.contracts.runtime.ProtectionIdentity protection) {
        // 【補足】record の「コンパクトコンストラクター」。フィールド代入前に引数を検証できる（Java 16 以降の構文）。
        // セッション ID は正規形の UUID、リクエストキーは 64 桁の 16 進、イメージはダイジェスト固定（@sha256:...）、
        // コマンドは 1〜32 要素で各 8192 文字以内・NUL 文字なし、アーティファクトは 48 個以内で ConfigMap 名の重複なし。
        // 最後に List.copyOf() で不変リストにし、外部から書き換えられないようにする。
        public Request {
            if (registration == null || protection == null || sessionId == null
                    || !UUID.fromString(sessionId).toString().equals(sessionId)
                    || runtimeRequestKey == null || !runtimeRequestKey.matches("[0-9a-f]{64}")
                    || image == null || !image.matches("[^\\s]+@sha256:[0-9a-f]{64}")
                    || command == null || command.isEmpty() || command.size() > 32
                    || command.stream().anyMatch(value -> StringUtils.isBlank(value)
                            || value.length() > 8192 || value.indexOf('\0') >= 0)
                    || artifacts == null || artifacts.size() > 48
                    || artifacts.stream().anyMatch(java.util.Objects::isNull)
                    || artifacts.stream().map(com.alibaba.qwen.code.managedagent.contracts.runtime.WorkerArtifact::configMapName)
                            .distinct().count() != artifacts.size()) {
                throw new IllegalArgumentException("Invalid private CSI operator request");
            }
            command = List.copyOf(command);
            artifacts = List.copyOf(artifacts);
        }
    }

    // 【補足】失敗時は詳細（秘密情報を含み得る）を出力せず、固定メッセージを出して終了コード 1 で終了する。
    public static void main(String[] args) {
        try {
            run(args);
        } catch (Exception failure) {
            System.err.println("Private original CSI Runtime operator could not be started.");
            System.exit(1);
        }
    }

    static void run(String[] args) throws Exception {
        if (args.length == 3 && ("text".equals(args[0]) || "retire".equals(args[0]))) {
            WorkspaceCsiHostedMain.run(args);
            return;
        }
        if (args.length != 3 || !"serve".equals(args[0])) {
            throw new IllegalArgumentException("Usage: serve <reviewed-runtime-json> <port>");
        }
        // 【補足】特権ポート（1024 未満）は使わせない。
        int port = Integer.parseInt(args[2]);
        if (port < 1024 || port > 65535) {
            throw new IllegalArgumentException("A fixed unprivileged port is required");
        }
        var json = JsonMapper.builder().enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
                .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
                .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).build();
        var request = readRequest(Path.of(args[1]), json);
        var support = new com.alibaba.qwen.code.managedagent.config.runtime.RuntimeProviderRegistry().kubernetes();
        String token = required("K2_RUNTIME_BROKER_TOKEN");
        String authorityOrigin = required("K2_RUNTIME_BROKER_ORIGIN");
        ManagedCsiFilesProtocol.authority(authorityOrigin);
        var source = new DriverManagerDataSource(required("K2_JDBC_URL"), required("K2_JDBC_USER"),
                required("K2_JDBC_PASSWORD"));
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        var properties = new ManagedAgentProperties();
        properties.setAgentRevision(required("K2_AGENT_REVISION"));
        var protector = AesGcmSecretProtector.fromBase64(
                required("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY_ID"),
                required("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY"));
        var oss = MaintenanceObjectStores.k2Oss();
        var objects = oss == null ? null
                : oss.objects(required("QWEN_MANAGED_AGENT_TOOL_PUBLICATION_OSS_BUCKET"));
        var graph = csiRuntimeGraph(source, jdbc, manager, protector, json, properties,
                request.registration(), request.sessionId(), request.runtimeRequestKey(), objects);
        var bindings = graph.bindings();
        var sessions = graph.sessions();
        var application = graph.application();
        var access = graph.access();
        // 【補足】起動前に対象セッションのランタイム（元のバインディング）を同期的に解決し、存在しなければここで失敗させる。
        access.resolve(request.sessionId()).toCompletableFuture().join();
        var api = support.createClient(URI.create(required("K2_KUBERNETES_API_URL")),
                Path.of(required("K2_KUBERNETES_TOKEN_FILE")), Path.of(required("K2_KUBERNETES_CA_FILE")));
        var storage = new WorkspaceCsiReservationStore(jdbc, manager, json);
        var spec = new com.alibaba.qwen.code.runtimebroker.spi.WorkspaceCsiRuntimeSpec(request.registration(),
                request.protection(), required("K2_CLUSTER_DOMAIN"), request.image(), request.command(), request.artifacts(),
                Duration.ofSeconds(30), authorityOrigin);
        var provider = support.createWorkspaceRuntime(spec, api, storage, bindings);
        // 【補足】try-with-resources（Java の自動クローズ構文）で OSS クライアント・サービス・HTTP サーバーを管理する。
        // サーバー起動後、ワーカーからの権限確認（worker-authority）を WorkspaceCsiApplicationStore に繋ぎ、
        // 起動情報（sessionId / runtimeRequestKey / baseUri）を JSON で標準出力に出す。
        // メインスレッドは CountDownLatch で待機し、プロセス終了時のシャットダウンフックが server.close() してから解放する。
        try (var ownedOss = oss;
                var service = new RuntimeBrokerService(access, provider, access, bindings, sessions,
                        new JdbcToolExecutionRepository(source, bindings), UUID.randomUUID().toString(),
                        Duration.ofSeconds(30), Duration.ofSeconds(30));
                var server = new RuntimeBrokerHttpServer(new InetSocketAddress(InetAddress.getLoopbackAddress(), port),
                        token, service, false, access::readNative)) {
            requireAuthorityOrigin(authorityOrigin, server.getBaseUri());
            server.registerCsiApplicationAuthority(request.registration().tenantId(), request.sessionId(),
                    (credential, body) -> application.workerAuthority(request.registration().tenantId(), request.sessionId(), credential, body));
            var stopped = new CountDownLatch(1);
            var shutdown = new Thread(() -> {
                server.close();
                stopped.countDown();
            }, "csi-runtime-shutdown");
            Runtime.getRuntime().addShutdownHook(shutdown);
            server.start();
            System.out.println(json.writeValueAsString(Map.of("sessionId", request.sessionId(),
                    "runtimeRequestKey", request.runtimeRequestKey(), "baseUri", server.getBaseUri().toString())));
            stopped.await();
        }
    }

    /** The repository graph {@code serve()} constructs; extracted so its pack-aware wiring is testable. （serve() が構築するリポジトリ群の依存関係。パックから読み出すための接続関係をテストできるように切り出してある。） */
    public record CsiRuntimeGraph(JdbcRuntimeBindingRepository bindings, JdbcRuntimeSessionRepository sessions,
            WorkspaceCsiApplicationStore application, WorkspaceCsiRuntimeAccess access) {
    }

    /**
     * Builds the serve() repository graph. When {@code objects} is non-null the binding repository,
     * application store and runtime access all resolve evicted journal bytes from the published pack;
     * when it is null every evicted read stays fail-closed. Mirrors the Spring broker wiring.
     *
     * serve() 用のリポジトリ群を組み立てる。objects が null でなければ、
     * バインディング用リポジトリ、アプリケーションストア、ランタイムアクセスのいずれも、
     * 削除済みのジャーナルのバイト列を公開済みのパックから取得する。null なら
     * 削除済みデータの読み取りをすべて拒否する。Spring のブローカーの構成に合わせている。
     */
    public static CsiRuntimeGraph csiRuntimeGraph(javax.sql.DataSource source,
            org.springframework.jdbc.core.JdbcTemplate jdbc, DataSourceTransactionManager manager,
            com.alibaba.qwen.code.runtimebroker.security.SecretProtector protector, ObjectMapper json,
            com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings properties,
            WorkspaceCsiRegistration registration, String sessionId, String requestKey,
            com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore objects) {
        var bindings = new JdbcRuntimeBindingRepository(source, protector,
                MaintenanceObjectStores.readPacks(jdbc, objects));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var nativeStore = new JdbcManagedSessionStore(jdbc,
                new JdbcManagedExtensionRecordStore(jdbc), null, null,
                null, null, null, null, null,
                com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy.unbound(), bindings, null);
        var application = new WorkspaceCsiApplicationStore(jdbc, manager, nativeStore, bindings, sessions,
                new HttpRuntimeTransport(), objects);
        var access = new WorkspaceCsiRuntimeAccess(jdbc, manager, json, properties, registration,
                sessionId, requestKey, bindings, sessions, new HttpRuntimeTransport(),
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), objects);
        return new CsiRuntimeGraph(bindings, sessions, application, access);
    }

    // 【補足】DB 上のバインディングが、レビュー済み要求（リクエストキー・セッション ID・テナント・ストレージ・
    // マウントルート）と完全に一致することを確認する。別のランタイムを誤って操作するのを防ぐ。
    static void requireSelected(Request request, com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord binding) {
        if (binding == null || !request.runtimeRequestKey().equals(binding.getRequest().requestKey())
                || !request.sessionId().equals(binding.getRequest().getIsolationKey())
                || !request.registration().tenantId().equals(binding.getRequest().getScope().getTenantId())
                || !request.registration().storageId().equals(binding.getRequest().getStorageId())
                || !request.registration().mountRoot().equals(binding.getRequest().getScope().getCanonicalCwd())) {
            throw new IllegalArgumentException("Reviewed original CSI Runtime is unavailable");
        }
    }

    // 【補足】権限確認用のオリジン（URL）が http: の場合（ループバック想定）は、このプロセス自身が起動した
    // HTTP サーバーのアドレスと一致しなければならない。IPv6 のループバック表記の揺れ（[0:0:0:0:0:0:0:1] と [::1]）は正規化して比較する。
    static void requireAuthorityOrigin(String origin, URI ownedServer) {
        ManagedCsiFilesProtocol.authority(origin);
        String host = ownedServer.getHost();
        if ("[0:0:0:0:0:0:0:1]".equals(host)) {
            host = "[::1]";
        }
        if (origin.startsWith("http:") && !origin.equals(ownedServer.getScheme() + "://" + host + ":" + ownedServer.getPort())) {
            throw new IllegalArgumentException("Loopback CSI authority must name the owned Broker listener");
        }
    }

    // 【補足】要求 JSON を最大 64 KiB まで読み、Request に変換する（1 バイト多く読んで上限超過を検出）。
    static Request readRequest(Path path, ObjectMapper json) {
        try (var input = Files.newInputStream(path)) {
            byte[] bytes = input.readNBytes(64 * 1024 + 1);
            if (bytes.length > 64 * 1024) {
                throw new IllegalArgumentException("CSI operator request exceeds its size limit");
            }
            Request request = json.readValue(bytes, Request.class);
            if (request == null) {
                throw new IllegalArgumentException("CSI operator request is required");
            }
            return request;
        } catch (Exception failure) {
            throw new IllegalArgumentException("CSI operator request could not be read");
        }
    }

    // 【補足】必須の環境変数を読む。空なら、どの変数かも含めない汎用メッセージで失敗させる。
    static String required(String name) {
        String value = System.getenv(name);
        if (StringUtils.isBlank(value)) {
            throw new IllegalStateException("Required private CSI operator setting is unavailable");
        }
        return value;
    }
}
