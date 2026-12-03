package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: KubernetesHarnessDiscovery（Kubernetes の EndpointSlice を list/watch して、
// Hosted Harness（エージェント実行環境）Pod の接続先一覧を発見するコンポーネント。adapters/ 配下）の単体テスト。
// 【補足】EndpointSlice は Service の背後にある Pod の IP・ポート・Ready 状態を列挙する Kubernetes リソース。
// ここでは slice() で JSON を手組みし、静的メソッド endpoints() による変換ルールと、
// JDK 組み込みの HttpServer で作った偽 Kubernetes API に対する watch の挙動を確認する。
// 設計の要点: 所有者（Service UID）が違う・Pod を指していないなど信頼できないデータは、
// 「とりあえず使えそうなアドレスを選ぶ」のではなく例外で拒否する。
class KubernetesHarnessDiscoveryTest {
    private final ObjectMapper json = new ObjectMapper();

    // 【補足】検証内容: List API の items 内の要素は apiVersion/kind を省略してよい（Kubernetes の仕様どおり）ので、
    // 省略されていても EndpointSlice として受け入れること。一方、kind が別の種類（Endpoints）なら拒否すること。
    @Test
    void typedListMembersMayOmitTypeMetadata() throws Exception {
        var listed = (ObjectNode) json.readTree(slice("slice", "10.0.0.2", true));
        listed.remove(List.of("apiVersion", "kind"));
        var endpoints = KubernetesHarnessDiscovery.endpoints(settings(), List.of(listed));
        assertThat(endpoints).hasSize(1);
        assertThat(endpoints.getFirst().instanceId()).isEqualTo("pod-uid");
        assertThat(endpoints.getFirst().accepting()).isTrue();
        listed.put("kind", "Endpoints");
        assertThatThrownBy(() -> KubernetesHarnessDiscovery.endpoints(settings(), List.of(listed)))
                .hasMessageContaining("scope differs");
    }

    // 【補足】検証内容:
    // - 同じ Pod（targetRef の uid が同じ）を指す複数の slice は 1 つの接続先にまとめる（重複排除）。
    // - Ready でない（終了処理中など）Pod も一覧からは消さず accepting=false として残す。
    //   既存セッションの直接ルーティング（direct routing）には引き続きその Pod が必要なため。
    // - 同じ Pod に対して Ready/非 Ready が混在すれば、安全側に倒して accepting=false。
    // - 同じ Pod なのにポートが食い違う場合は矛盾として拒否する。
    @Test
    void deduplicatesPodIdentityAndRetainsNonReadyOwnersForDirectRouting() throws Exception {
        var settings = settings();
        var first = json.readTree(slice("uid-a", "10.0.0.2", true));
        var duplicate = json.readTree(slice("uid-b", "10.0.0.2", true));
        var endpoints = KubernetesHarnessDiscovery.endpoints(settings, List.of(first, duplicate));
        assertThat(endpoints).hasSize(1);
        assertThat(endpoints.getFirst().instanceId()).isEqualTo("pod-uid");
        assertThat(endpoints.getFirst().baseUri()).isEqualTo(URI.create("https://10.0.0.2:8443"));
        assertThat(endpoints.getFirst().accepting()).isTrue();
        var terminating = json.readTree(slice("uid-a", "10.0.0.2", false));
        endpoints = KubernetesHarnessDiscovery.endpoints(settings, List.of(terminating));
        assertThat(endpoints).hasSize(1);
        assertThat(endpoints.getFirst().accepting()).isFalse();
        endpoints = KubernetesHarnessDiscovery.endpoints(settings, List.of(first, terminating));
        assertThat(endpoints.getFirst().accepting()).isFalse();
        var conflictingPort = json.readTree(slice("uid-b", "10.0.0.3", true).replace("8443", "9443"));
        assertThatThrownBy(() -> KubernetesHarnessDiscovery.endpoints(settings, List.of(first, conflictingPort)))
                .hasMessageContaining("Conflicting Harness port");
    }

    // 【補足】検証内容: 所有者 Service の UID が設定と違う slice、targetRef が Pod でない slice、
    // 未知の apiVersion（v2）の Pod を指す slice は、いずれも例外で拒否されること。
    // 別 Service の Pod や想定外のリソースへ通信を誤って送らないための防御。
    @Test
    void refusesForeignServiceAndMissingPodTargetRatherThanSelectingAnAddress() throws Exception {
        var foreign = json.readTree(slice("slice", "10.0.0.2", true).replace("service-uid", "foreign-uid"));
        assertThatThrownBy(() -> KubernetesHarnessDiscovery.endpoints(settings(), List.of(foreign)))
                .hasMessageContaining("owner differs");
        var targetless = json.readTree(slice("slice", "10.0.0.2", true).replace("\"Pod\"", "\"Node\""));
        assertThatThrownBy(() -> KubernetesHarnessDiscovery.endpoints(settings(), List.of(targetless)))
                .hasMessageContaining("Pod target");
        var futureVersion = json.readTree(slice("slice", "10.0.0.2", true)
                .replace("\"kind\":\"Pod\"", "\"apiVersion\":\"v2\",\"kind\":\"Pod\""));
        assertThatThrownBy(() -> KubernetesHarnessDiscovery.endpoints(settings(), List.of(futureVersion)))
                .hasMessageContaining("Pod target");
    }

    // 【補足】検証内容（偽 Kubernetes API サーバーを使った非同期動作の確認）:
    // 1. 最初の list で 1 件の接続先を取得し、その後の watch は 410 Gone（resourceVersion 期限切れ）を返す。
    // 2. 410 を受けたら Service を再取得する。2 回目の Service 読み取りでは UID が変わっており
    //    （Service が削除・再作成されたことを意味する）、スナップショットは current=false になる
    //    ＝新規の割り当てを一時停止する。既知の接続先（endpoints）自体は保持される。
    // 3. Service の UID が変わったため、EndpointSlice の再 list（relist）は行われず list 回数は 1 のまま。
    // ポーリングで最大 3 秒待つのは、discovery がバックグラウンドスレッドで動作するため。
    @Test
    void expiredWatchRelistsAndServiceRecreationPausesNewAssignments(@TempDir Path directory) throws Exception {
        var settings = settings();
        Path token = directory.resolve("token");
        Files.writeString(token, "first-token");
        settings.setKubernetesTokenFile(token.toString());
        var lists = new AtomicInteger();
        var serviceReads = new AtomicInteger();
        var watchStarted = new CountDownLatch(1);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/api/v1/namespaces/test/services/harness", exchange -> {
            String uid = serviceReads.incrementAndGet() == 1 ? "service-uid" : "recreated-service";
            byte[] response = ("{\"kind\":\"Service\",\"metadata\":{\"namespace\":\"test\",\"name\":\"harness\",\"uid\":\"" + uid + "\"}}")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
            exchange.close();
        });
        server.createContext("/apis/discovery.k8s.io/v1/namespaces/test/endpointslices", exchange -> {
            boolean watch = exchange.getRequestURI().getRawQuery().contains("watch=true");
            String body;
            if (watch) {
                watchStarted.countDown();
                body = "{\"kind\":\"Status\",\"code\":410}";
            } else {
                lists.incrementAndGet();
                body = "{\"kind\":\"EndpointSliceList\",\"metadata\":{\"resourceVersion\":\"10\"},\"items\":["
                        + slice("slice", "10.0.0.2", true) + "]}";
            }
            byte[] response = body.getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(watch ? 410 : 200, response.length);
            exchange.getResponseBody().write(response);
            exchange.close();
        });
        server.start();
        try (var discovery = new KubernetesHarnessDiscovery(settings, json,
                URI.create("http://127.0.0.1:" + server.getAddress().getPort()), // 【補足】偽 API サーバーの URL（ポートは OS が自動割り当て）
                HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build())) {
            assertThat(watchStarted.await(3, TimeUnit.SECONDS)).isTrue();
            long until = System.nanoTime() + Duration.ofSeconds(3).toNanos();
            while ((serviceReads.get() < 2 || discovery.snapshot().current()) && System.nanoTime() < until) {
                Thread.sleep(5);
            }
            assertThat(serviceReads.get()).isGreaterThanOrEqualTo(2);
            assertThat(lists.get()).isEqualTo(1);
            assertThat(discovery.snapshot().current()).isFalse();
            assertThat(discovery.snapshot().endpoints()).hasSize(1);
        } finally {
            server.stop(0);
        }
    }

    // 【補足】Harness プールの設定: namespace "test" の Service "harness"（UID "service-uid"）を監視対象にする。
    private static ManagedAgentProperties.HarnessPool settings() {
        var properties = new ManagedAgentProperties.HarnessPool();
        properties.setNamespace("test");
        properties.setServiceName("harness");
        properties.setServiceUid("service-uid");
        return properties;
    }

    // 【補足】EndpointSlice の JSON を生成するヘルパー。id は slice 自身の UID、address は Pod の IP、
    // ready は Ready 条件。targetRef は常に同じ Pod（uid "pod-uid"）を指す。
    // Java 15 以降のテキストブロック（""" で囲む複数行文字列）と formatted() で値を埋め込んでいる。
    private static String slice(String id, String address, boolean ready) {
        return """
                {"apiVersion":"discovery.k8s.io/v1","kind":"EndpointSlice","addressType":"IPv4",
                 "metadata":{"uid":"%s","resourceVersion":"10","namespace":"test",
                 "labels":{"kubernetes.io/service-name":"harness"},"ownerReferences":[
                 {"apiVersion":"v1","kind":"Service","name":"harness","uid":"service-uid","controller":true}]},
                 "ports":[{"name":"https","protocol":"TCP","port":8443}],
                 "endpoints":[{"addresses":["%s"],"conditions":{"ready":%s},
                 "targetRef":{"kind":"Pod","namespace":"test","name":"harness-a","uid":"pod-uid"}}]}
                """.formatted(id, address, ready);
    }
}
