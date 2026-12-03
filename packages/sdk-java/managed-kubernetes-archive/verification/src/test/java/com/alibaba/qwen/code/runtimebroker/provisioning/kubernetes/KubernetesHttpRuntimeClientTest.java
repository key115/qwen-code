package com.alibaba.qwen.code.runtimebroker.provisioning.kubernetes;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: KubernetesHttpRuntimeClient（runtime-kubernetes/.../KubernetesHttpRuntimeClient.java）の単体テスト。
// このクライアントは Broker が Kubernetes API サーバーへ直接 HTTP でアクセスする薄い層で、
// Pod/Secret/ConfigMap の取得・作成、Pod の削除・finalizer パッチ、PV/VolumeAttachment 等の一覧取得を行う。
// テストでは JDK の HttpServer を偽の API サーバー（モック）として立て、次の性質を確認する:
// - 許可されたリソース・名前・パスだけにアクセスし、危険な名前（../ や ? を含む等）は送信前に拒否する。
// - サービスアカウントトークンをファイルから毎回読み直す（トークンのローテーション対応）。
// - 404=不在、401/403/409=恒久エラー、429/500=再試行可、リダイレクト不可、応答サイズ上限、タイムアウト。
// - 一覧取得は「完全な一覧」であることを証明できる場合だけ成功とする（後片付けの判断に使うため）。
// 呼び出し元: ResidentWorkspaceProvisioner、WorkspaceCsiRuntimeProvisioner、ResidentWorkspaceReclamation など（README の archived layout 参照）。
class KubernetesHttpRuntimeClientTest {
    // 【補足】@TempDir は JUnit がテストごとに作って後で消す一時ディレクトリ。トークンファイルの置き場に使う。
    // 以下の AtomicReference 群は、偽サーバースレッドが受け取ったリクエスト内容を記録し、テストスレッドで検証するためのもの。
    // response/status は次に返す応答、stall*/dropResponse は応答を止める・切断する異常系の切り替えスイッチ。
    @TempDir
    Path directory;
    private HttpServer server;
    private URI origin;
    private Path token;
    private KubernetesHttpRuntimeClient client;
    private final AtomicReference<String> authorization = new AtomicReference<>();
    private final AtomicReference<String> path = new AtomicReference<>();
    private final AtomicReference<String> method = new AtomicReference<>();
    private final AtomicReference<String> requestBody = new AtomicReference<>();
    private final AtomicReference<String> contentType = new AtomicReference<>();
    private final AtomicReference<String> accept = new AtomicReference<>();
    private final AtomicReference<byte[]> response = new AtomicReference<>("{\"kind\":\"Pod\"}".getBytes(StandardCharsets.UTF_8));
    private final AtomicInteger status = new AtomicInteger(200);
    private final AtomicInteger calls = new AtomicInteger();
    private final CountDownLatch releaseBody = new CountDownLatch(1);
    private volatile boolean stallBody;
    private volatile boolean stallHeaders;
    private volatile boolean dropResponse;
    private java.util.concurrent.ExecutorService executor;

    // 【補足】各テスト前に偽 API サーバーを起動する。仮想スレッド（Java 21 の軽量スレッド）でリクエストを処理し、
    // 応答の Location ヘッダーには常にリダイレクト先を入れておく（3xx を返したときにクライアントが追従しないことの確認用）。
    // クライアントはリダイレクト追従なし（NEVER）・タイムアウト 1 秒で生成する。
    @BeforeEach
    void start() throws Exception {
        token = directory.resolve("token");
        Files.writeString(token, "token-one\n");
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        executor = Executors.newVirtualThreadPerTaskExecutor();
        server.setExecutor(executor);
        server.createContext("/", exchange -> {
            calls.incrementAndGet();
            authorization.set(exchange.getRequestHeaders().getFirst("Authorization"));
            path.set(exchange.getRequestURI().toString());
            method.set(exchange.getRequestMethod());
            requestBody.set(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            contentType.set(exchange.getRequestHeaders().getFirst("Content-Type"));
            accept.set(exchange.getRequestHeaders().getFirst("Accept"));
            if (dropResponse) {
                exchange.close();
                return;
            }
            exchange.getResponseHeaders().set("Location", origin.resolve("/redirected").toString());
            try {
                if (stallHeaders) {
                    releaseBody.await(3, TimeUnit.SECONDS);
                }
                exchange.sendResponseHeaders(status.get(), response.get().length);
                if (stallBody) {
                    releaseBody.await(3, TimeUnit.SECONDS);
                }
                exchange.getResponseBody().write(response.get());
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
            } finally {
                exchange.close();
            }
        });
        server.start();
        origin = URI.create("http://127.0.0.1:" + server.getAddress().getPort());
        client = new KubernetesHttpRuntimeClient(origin, token,
                HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build(), Duration.ofSeconds(1));
    }

    @AfterEach
    void stop() {
        releaseBody.countDown();
        server.stop(0);
        executor.shutdownNow();
    }

    // 【補足】ワーカー成果物（ConfigMap に格納された不変データ）は読み取りのみ許可され、ConfigMap の作成は送信前に拒否される。
    @Test
    void readsImmutableWorkerArtifactsWithoutAddingConfigMapWriteSupport() {
        client.get("configmaps", "runtimes", "worker-000").toCompletableFuture().join();
        assertEquals("/api/v1/namespaces/runtimes/configmaps/worker-000", path.get());
        assertEquals("GET", method.get());
        assertThrows(IllegalArgumentException.class, () -> client.create("configmaps", "runtimes", Map.of()));
        assertEquals(1, calls.get());
    }

    // 【補足】回収（reclamation）処理用 API の検証:
    // - ノードの生存確認に使う Node Lease（kube-node-lease 名前空間）を正しいパスで読む。
    // - Pod の finalizer 除去は JSON Patch（application/json-patch+json）で指定 Pod のパスにだけ送り、
    //   409 などの結果もステータスと完全な本文として呼び出し側に返す（例外にしない）。
    @Test
    void reclamationReadsNodeLeaseAndPatchesOnlyTheExplicitPodPath() {
        client.getNodeLease("node-a").toCompletableFuture().join();
        assertEquals("/apis/coordination.k8s.io/v1/namespaces/kube-node-lease/leases/node-a", path.get());
        var patch = JsonCodec.encode(List.of(Map.of("op", "test", "path", "/metadata/uid", "value", "original")));
        status.set(409);
        var result = client.patchPodFinalizers("runtime", "original", patch).toCompletableFuture().join();
        assertEquals(409, result.status());
        assertTrue(result.complete());
        assertEquals("PATCH", method.get());
        assertEquals("application/json-patch+json", contentType.get());
        assertEquals("/api/v1/namespaces/runtime/pods/original", path.get());
        assertEquals(new String(patch, StandardCharsets.UTF_8), requestBody.get());
    }

    // 【補足】「空の一覧」と「取得できなかった／途中までの一覧」を区別することを検証する。
    // resourceVersion 付きで continue トークンのない空一覧 → 空リストを返す。404 → 502。
    // continue トークンが前回と同じ値（ページングが進まない）→ 502。
    // 不完全な一覧を「アタッチなし」と誤認すると、使用中のボリュームを解放してしまう危険があるため。
    @Test
    void completeEmptyAttachmentListIsDifferentFromMissingOrPartialList() {
        response.set(JsonCodec.encode(Map.of("kind", "VolumeAttachmentList", "metadata", Map.of("resourceVersion", "8"), "items", List.of())));
        assertEquals(List.of(), client.listVolumeAttachments().toCompletableFuture().join());
        assertEquals("/apis/storage.k8s.io/v1/volumeattachments?limit=128&continue=", path.get());
        status.set(404);
        assertEquals(502, failure(client.listVolumeAttachments().toCompletableFuture()).getStatusCode());
        status.set(200);
        response.set(JsonCodec.encode(Map.of("kind", "VolumeAttachmentList", "metadata",
                Map.of("resourceVersion", "8", "continue", "same"), "items", List.of())));
        assertEquals(502, failure(client.listVolumeAttachments().toCompletableFuture()).getStatusCode());
    }

    // 【補足】同じ名前/UID の項目が重複した一覧や、resourceVersion のない一覧は、後片付け完了の証明に使えないため 502 で拒否する。
    @Test
    void duplicateListIdentitiesAndMissingListRevisionCannotProveCleanup() {
        var item = Map.of("metadata", Map.of("name", "pv", "uid", "pv-uid"));
        response.set(JsonCodec.encode(Map.of("kind", "PersistentVolumeList", "metadata", Map.of("resourceVersion", "8"),
                "items", List.of(item, item))));
        assertEquals(502, failure(client.listPersistentVolumes().toCompletableFuture()).getStatusCode());
        response.set(JsonCodec.encode(Map.of("kind", "PodList", "metadata", Map.of(), "items", List.of())));
        assertEquals(502, failure(client.listPods("runtime").toCompletableFuture()).getStatusCode());
    }

    // 【補足】1 MiB のデータを持つ成果物チャンクは JSON の包み（envelope）分の余裕込みで読めるが、
    // 1 MiB + 64 KiB まで膨らむと応答サイズ上限超過で 502 になることを検証する。
    @Test
    void readsFullSizeArtifactChunksWithBoundedJsonEnvelopeHeadroom() {
        var object = Map.of("kind", "ConfigMap", "binaryData", Map.of("chunk", "A".repeat(1024 * 1024)));
        response.set(JsonCodec.encode(object));
        assertEquals(object, client.get("configmaps", "runtimes", "worker-000").toCompletableFuture().join());
        response.set(JsonCodec.encode(Map.of("binaryData", Map.of("chunk", "A".repeat(1024 * 1024 + 64 * 1024)))));
        assertEquals(502, failure(client.get("configmaps", "runtimes", "worker-000").toCompletableFuture()).getStatusCode());
    }

    // 【補足】Kubernetes のサービスアカウントトークンは定期的にファイルが更新（ローテーション）されるため、
    // 呼び出しごとにファイルを読み直して Bearer ヘッダーに使うことを検証する（末尾の改行は除去される）。
    @Test
    void readsRotatedTokenForEachNamespacedCall() throws Exception {
        assertEquals(Map.of("kind", "Pod"), client.get("pods", "runtimes", "pod-one").toCompletableFuture().join());
        assertEquals("Bearer token-one", authorization.get());
        assertEquals("/api/v1/namespaces/runtimes/pods/pod-one", path.get());
        assertEquals("GET", method.get());
        Files.writeString(token, "token-two");
        status.set(201);
        client.create("secrets", "runtimes", Map.of("kind", "Secret")).toCompletableFuture().join();
        assertEquals("Bearer token-two", authorization.get());
        assertEquals("/api/v1/namespaces/runtimes/secrets", path.get());
        assertEquals("POST", method.get());
        assertEquals("{\"kind\":\"Secret\"}", requestBody.get());
    }

    // 【補足】ストレージ（PVC/PV）と保護用リソース（ValidatingAdmissionPolicy とその Binding）、namespace・node は
    // 読み取りだけ許可され、正しい API グループのパスで GET されることを検証する。404 は null（不在）。
    // 不正な名前（../、.、..、?、/、254 文字）、ドットを含む namespace 名、許可外リソース（clusterroles）、
    // PVC やポリシーの作成はすべて送信前に拒否され、サーバーへの呼び出し回数は増えない。
    @Test
    void readsOnlyExplicitStorageAndProtectionResourcesWithoutClusterWrites() {
        client.get("persistentvolumeclaims", "runtimes", "workspace.claim").toCompletableFuture().join();
        assertEquals("/api/v1/namespaces/runtimes/persistentvolumeclaims/workspace.claim", path.get());
        for (String resource : new String[] {"persistentvolumes", "namespaces", "nodes"}) {
            String name = resource.equals("namespaces") ? "runtimes" : "object.one";
            client.getCluster(resource, name).toCompletableFuture().join();
            assertEquals("/api/v1/" + resource + "/" + name, path.get());
            assertEquals("GET", method.get());
        }
        for (String resource : new String[] {"validatingadmissionpolicies", "validatingadmissionpolicybindings"}) {
            client.getCluster(resource, "workspace.one").toCompletableFuture().join();
            assertEquals("/apis/admissionregistration.k8s.io/v1/" + resource + "/workspace.one", path.get());
            assertEquals("GET", method.get());
        }
        status.set(404);
        assertNull(client.getCluster("persistentvolumes", "absent").toCompletableFuture().join());
        int original = calls.get();
        for (String name : new String[] {"../pv", ".", "pv..name", "pv?name", "pv/name", "x".repeat(254)}) {
            assertThrows(IllegalArgumentException.class, () -> client.getCluster("persistentvolumes", name));
        }
        assertThrows(IllegalArgumentException.class, () -> client.getCluster("namespaces", "namespace.with.dots"));
        assertThrows(IllegalArgumentException.class, () -> client.getCluster("clusterroles", "admin"));
        assertThrows(IllegalArgumentException.class,
                () -> client.create("persistentvolumeclaims", "runtimes", Map.of("kind", "PersistentVolumeClaim")));
        assertThrows(IllegalArgumentException.class,
                () -> client.create("validatingadmissionpolicies", "runtimes", Map.of("kind", "ValidatingAdmissionPolicy")));
        assertEquals(original, calls.get());
    }

    // 【補足】HTTP ステータスの分類: 404 は null（不在）、401/403/409 は再試行不可、429/500 は再試行可。
    // また、サーバーのエラー本文（機密情報を含みうる）を例外メッセージに含めないことを確認する。
    @Test
    void distinguishesAbsenceConflictDenialAndTransientFailuresWithoutServerBody() {
        status.set(404);
        response.set("sensitive-error-body".getBytes(StandardCharsets.UTF_8));
        assertNull(client.get("pods", "runtimes", "pod-one").toCompletableFuture().join());
        for (int code : new int[] {401, 403, 409, 429, 500}) {
            status.set(code);
            var failure = failure(client.create("pods", "runtimes", Map.of("kind", "Pod")).toCompletableFuture());
            assertEquals(code, failure.getStatusCode());
            assertEquals(code == 429 || code == 500, failure.isRetryable());
            assertFalse(failure.toString().contains("sensitive-error-body"));
        }
    }

    // 【補足】302 リダイレクトには追従せず再試行不可で失敗（呼び出しは 1 回のみ）。
    // 200 でも 1 MiB + 1 バイトの本文や JSON でない本文は 502 で拒否する。
    @Test
    void refusesRedirectAndOversizedOrMalformedSuccessBodies() {
        status.set(302);
        assertFalse(failure(client.get("pods", "runtimes", "pod-one").toCompletableFuture()).isRetryable());
        assertEquals(1, calls.get());
        status.set(200);
        response.set(new byte[1024 * 1024 + 1]);
        assertEquals(502, failure(client.get("pods", "runtimes", "pod-one").toCompletableFuture()).getStatusCode());
        response.set("not-json".getBytes(StandardCharsets.UTF_8));
        assertEquals(502, failure(client.get("pods", "runtimes", "pod-one").toCompletableFuture()).getStatusCode());
    }

    // 【補足】ヘッダー送信後に本文が止まった応答も、タイムアウト（1 秒）で再試行可能な失敗になることを検証する。
    @Test
    void boundsAResponseThatStallsAfterHeaders() throws Exception {
        stallBody = true;
        var pending = client.get("pods", "runtimes", "pod-one").toCompletableFuture();
        assertTrue(failure(pending).isRetryable());
        assertEquals(1, calls.get());
    }

    // 【補足】送信前の拒否: 不正な namespace/名前、null 名、namespace 付きで扱えない nodes。
    // トークンファイルに改行（HTTP ヘッダーインジェクションの危険）や 16 KiB 超の内容があれば送信せず失敗する。
    // サーバー呼び出し回数が 0 のままであることで「送信前」を確認している。
    @Test
    void rejectsUnsafeNamesResourcesAndTokenFilesBeforeSending() throws Exception {
        assertThrows(IllegalArgumentException.class, () -> client.get("pods", "../other", "pod"));
        assertThrows(IllegalArgumentException.class, () -> client.get("pods", "runtimes", "../pod"));
        assertThrows(IllegalArgumentException.class, () -> client.get("pods", "runtimes", null));
        assertThrows(IllegalArgumentException.class, () -> client.get("nodes", "runtimes", "node"));
        Files.writeString(token, "injected\r\nheader");
        assertTrue(failure(client.get("pods", "runtimes", "pod-one").toCompletableFuture()).isRetryable());
        Files.writeString(token, "x".repeat(16 * 1024 + 1));
        failure(client.get("pods", "runtimes", "pod-one").toCompletableFuture());
        assertEquals(0, calls.get());
    }

    // 【補足】本番用コンストラクタ（API サーバー URI・トークンファイル・CA 証明書ファイル）は https 必須で、
    // 有効な CA 証明書を明示しなければならない（ここではトークンファイルを CA として渡して拒否させている）。
    // テスト用コンストラクタでも、リダイレクトを追従する HttpClient は拒否される。
    @Test
    void productionConstructionRequiresHttpsAndAnExplicitCa() {
        assertThrows(IllegalArgumentException.class, () -> new KubernetesHttpRuntimeClient(origin, token, token));
        assertThrows(IllegalArgumentException.class,
                () -> new KubernetesHttpRuntimeClient(URI.create("https://kubernetes.default.svc"), token, token));
        assertThrows(IllegalArgumentException.class, () -> new KubernetesHttpRuntimeClient(origin, token,
                HttpClient.newBuilder().followRedirects(HttpClient.Redirect.ALWAYS).build(), Duration.ofSeconds(1)));
    }

    // 【補足】Pod 削除は指定 Pod のパスへ DELETE し、DeleteOptions（UID と resourceVersion の前提条件付き）を
    // バイト列のまま改変せず送ることを検証する。前提条件により「別の Pod に置き換わっていたら消さない」ことが保証される。
    // 削除でもトークンを毎回読み直す。
    @Test
    void deletesOnlyTheNamedPodWithExactOptionsAndRotatingCredentials() throws Exception {
        byte[] options = ("{ \"apiVersion\": \"v1\", \"kind\": \"DeleteOptions\","
                + "\"gracePeriodSeconds\":30,\"propagationPolicy\":\"Background\","
                + "\"preconditions\":{\"uid\":\"original-uid\",\"resourceVersion\":\"192\"}}\n")
                .getBytes(StandardCharsets.UTF_8);
        client.deletePod("runtimes", "resident.one", options).toCompletableFuture().join();
        assertEquals("DELETE", method.get());
        assertEquals("/api/v1/namespaces/runtimes/pods/resident.one", path.get());
        assertArrayEquals(options, requestBody.get().getBytes(StandardCharsets.UTF_8));
        assertEquals("application/json", contentType.get());
        assertEquals("application/json", accept.get());
        assertEquals("Bearer token-one", authorization.get());
        Files.writeString(token, "delete-token-two\n");
        client.deletePod("runtimes", "resident.one", options).toCompletableFuture().join();
        assertEquals("Bearer delete-token-two", authorization.get());
        assertEquals(2, calls.get());
    }

    // 【補足】@ParameterizedTest + @ValueSource で、列挙した各ステータスについて同じテストを繰り返す（JUnit 5 のパラメータ化テスト）。
    // 削除の応答はステータスに関わらず、実際のステータスとパースしていない生バイト列（不正な UTF-8 を含む）をそのまま返し、
    // 自動再試行やリダイレクト追従をしない（呼び出しは 1 回）。判断は呼び出し側（回収処理）が行う設計。
    @ParameterizedTest
    @ValueSource(ints = {200, 202, 302, 307, 308, 400, 401, 403, 404, 409, 429, 500, 503})
    void retainsActualDeleteStatusAndUnparsedBytesWithoutRetryOrRedirect(int code) {
        status.set(code);
        byte[] body = new byte[] {0, (byte) 0xff, 1};
        response.set(body);
        var result = client.deletePod("runtimes", "resident-one", new byte[] {'{', '}'})
                .toCompletableFuture().join();
        assertEquals(code, result.status());
        assertArrayEquals(body, result.body());
        assertTrue(result.complete());
        assertEquals(1, calls.get());
        assertEquals("/api/v1/namespaces/runtimes/pods/resident-one", path.get());
    }

    // 【補足】削除応答の本文は最大 64 KiB まで保持し、それを超えたら切り詰めて complete=false で「途中までしかない」ことを示す。
    // 64 KiB ちょうど（65536）までは complete=true。境界の前後 3 点で確認する。
    @ParameterizedTest
    @ValueSource(ints = {65535, 65536, 65537})
    void boundsDeleteReplyBytesAndIdentifiesTruncation(int size) {
        byte[] body = new byte[size];
        Arrays.fill(body, (byte) 'x');
        response.set(body);
        status.set(409);
        var result = client.deletePod("runtimes", "resident-one", new byte[] {'{', '}'})
                .toCompletableFuture().join();
        assertEquals(409, result.status());
        assertArrayEquals(Arrays.copyOf(body, Math.min(size, 64 * 1024)), result.body());
        assertEquals(size <= 64 * 1024, result.complete());
        assertEquals(1, calls.get());
    }

    // 【補足】削除の送信前チェック: 不正な namespace/Pod 名、null、空や 16 KiB 超の DeleteOptions は拒否（呼び出し 0 回）。
    // ちょうど 16 KiB の DeleteOptions は送信でき、バイト列がそのまま届く（境界値）。
    @Test
    void rejectsUnsafeDeleteNamesAndUnboundedOptionsBeforeSending() {
        byte[] options = new byte[] {'{', '}'};
        assertThrows(IllegalArgumentException.class, () -> client.deletePod("../runtimes", "resident", options));
        assertThrows(IllegalArgumentException.class, () -> client.deletePod("runtime.one", "resident", options));
        for (String name : new String[] {"../pod", "pod?name", "pod/name", "pod..name", "x".repeat(254)}) {
            assertThrows(IllegalArgumentException.class, () -> client.deletePod("runtimes", name, options));
        }
        assertThrows(IllegalArgumentException.class, () -> client.deletePod("runtimes", null, options));
        assertThrows(IllegalArgumentException.class, () -> client.deletePod("runtimes", "resident", null));
        assertThrows(IllegalArgumentException.class, () -> client.deletePod("runtimes", "resident", new byte[0]));
        assertThrows(IllegalArgumentException.class,
                () -> client.deletePod("runtimes", "resident", new byte[16 * 1024 + 1]));
        assertEquals(0, calls.get());
        byte[] maximumOptions = ("{}" + " ".repeat(16 * 1024 - 2)).getBytes(StandardCharsets.UTF_8);
        client.deletePod("runtimes", "resident", maximumOptions).toCompletableFuture().join();
        assertArrayEquals(maximumOptions, requestBody.get().getBytes(StandardCharsets.UTF_8));
        assertEquals(1, calls.get());
    }

    // 【補足】サーバーが応答せず接続を切った場合、架空の HTTP 応答（例: 500）を作らずに IOException で失敗する。
    // 削除が実際に行われたか不明な状態を「失敗した」と誤報しないため。
    @Test
    void failsDeleteWithoutInventingHttpResponseAfterLostReply() {
        dropResponse = true;
        var pending = client.deletePod("runtimes", "resident-one", new byte[] {'{', '}'}).toCompletableFuture();
        assertInstanceOf(IOException.class, assertThrows(CompletionException.class, pending::join).getCause());
        assertEquals(1, calls.get());
    }

    // 【補足】削除応答がヘッダー前・ヘッダー後のどちらで止まっても、2 秒以内にタイムアウト例外で終わることを検証する。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void boundsDeleteThatStallsBeforeOrAfterResponseHeaders(boolean beforeHeaders) throws Exception {
        stallHeaders = beforeHeaders;
        stallBody = !beforeHeaders;
        var pending = client.deletePod("runtimes", "resident-one", new byte[] {'{', '}'}).toCompletableFuture();
        var failure = assertThrows(java.util.concurrent.ExecutionException.class,
                () -> pending.get(2, TimeUnit.SECONDS));
        assertTrue(failure.getCause() instanceof HttpTimeoutException || failure.getCause() instanceof TimeoutException);
        assertEquals(1, calls.get());
    }

    // 【補足】トークンファイルが不正（改行入り・16 KiB 超）または存在しない場合、削除は送信せず IOException で失敗する。
    @Test
    void failsDeleteBeforeSendingWhenTheTokenIsMissingOrMalformed() throws Exception {
        for (String value : new String[] {"injected\r\nheader", "x".repeat(16 * 1024 + 1)}) {
            Files.writeString(token, value);
            var pending = client.deletePod("runtimes", "resident-one", new byte[] {'{', '}'}).toCompletableFuture();
            assertInstanceOf(IOException.class, assertThrows(CompletionException.class, pending::join).getCause());
        }
        Files.delete(token);
        var pending = client.deletePod("runtimes", "resident-one", new byte[] {'{', '}'}).toCompletableFuture();
        assertInstanceOf(IOException.class, assertThrows(CompletionException.class, pending::join).getCause());
        assertEquals(0, calls.get());
    }

    // 【補足】非同期結果を join し、CompletionException の原因を RuntimeBrokerException として取り出すヘルパー。
    private static RuntimeBrokerException failure(CompletableFuture<?> pending) {
        var error = assertThrows(CompletionException.class, pending::join);
        return (RuntimeBrokerException) error.getCause();
    }
}
