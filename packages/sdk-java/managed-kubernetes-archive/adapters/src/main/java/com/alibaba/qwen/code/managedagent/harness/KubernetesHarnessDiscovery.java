package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

// 【補足】このファイルの役割: Kubernetes の EndpointSlice を監視（list/watch）して、
// Hosted Harness（qwen エージェントを動かすワーカー Pod 群）のエンドポイント一覧を常に最新に保つ HarnessDiscovery 実装。
// managed-agent-server の HarnessPoolConnector が snapshot() を参照し、新しいセッションをどの Pod に割り当てるかを決める。
// なお、このディレクトリ（managed-kubernetes-archive）はビルド対象外の「保管用」ソース（README.md 参照）。
// 安全設計の要点:
// - 指定した Service（名前・UID を固定）配下の EndpointSlice だけを信用する（なりすまし防止）
// - 応答サイズ・件数に上限を設け、少しでも不確かな情報があれば snapshot を current=false にして割り当てを止める
/** A bounded namespace-scoped list/watch; uncertainty never creates placement candidates. （名前空間を限定し、上限を設けて一覧取得と変更監視を行う。状態を確定できないものを配置候補に加えることはない。） */
public final class KubernetesHarnessDiscovery implements HarnessDiscovery {
    // 【補足】Kubernetes API 応答の最大サイズ（2 MiB）。これを超える応答はエラー扱いにする。
    private static final int RESPONSE_LIMIT = 2 * 1024 * 1024;
    private final ManagedAgentSettings.HarnessPool properties;
    private final ObjectMapper json;
    private final URI origin;
    private final HttpClient client;
    private final Path tokenFile;
    // 【補足】watch ループ専用のスレッド。デーモンスレッドなので JVM 終了を妨げない。
    private final ExecutorService watcher = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "managed-harness-discovery");
        thread.setDaemon(true);
        return thread;
    });
    // 【補足】実行中の HTTP リクエスト。close() 時にキャンセルできるよう保持する。
    // snapshot は watch スレッドが書き、他スレッドが読むので volatile にしている。初期値は「空・未確定（current=false）」。
    private final AtomicReference<CompletableFuture<?>> request = new AtomicReference<>();
    private volatile Snapshot snapshot = new Snapshot(List.of(), false);
    private volatile boolean closed;

    public KubernetesHarnessDiscovery(ManagedAgentSettings.HarnessPool properties, ObjectMapper json) {
        this(properties, json, secureOrigin(properties.getKubernetesApiUrl()),
                HttpClient.newBuilder().sslContext(HarnessTls.kubernetesContext(Path.of(properties.getKubernetesCaFile())))
                        .connectTimeout(Duration.ofSeconds(5)).followRedirects(HttpClient.Redirect.NEVER).build());
    }

    // 【補足】テスト用にも使うパッケージプライベートなコンストラクタ。
    // 名前（namespace / Service 名 / ポート名）を DNS ラベル形式で検証し、Service UID の指定と
    // リダイレクト無効の HttpClient を必須にしてから、watch スレッドを開始する。
    KubernetesHarnessDiscovery(ManagedAgentSettings.HarnessPool properties, ObjectMapper json, URI origin, HttpClient client) {
        label(properties.getNamespace());
        label(properties.getServiceName());
        label(properties.getPortName());
        if (properties.getServiceUid().isBlank() || properties.getServiceUid().length() > 256
                || client.followRedirects() != HttpClient.Redirect.NEVER) {
            throw new IllegalArgumentException("Kubernetes Harness discovery requires pinned Service UID and non-redirecting TLS");
        }
        this.properties = properties;
        this.json = json;
        this.origin = origin;
        this.client = client;
        this.tokenFile = Path.of(properties.getKubernetesTokenFile());
        watcher.execute(this::watch);
    }

    // 【補足】Kubernetes API の URL を検証する。https で、ホストがあり、ユーザー情報・クエリ・フラグメント・
    // パス（"/" 以外）を含まないことを要求する。トークン送信先の取り違えを防ぐため。
    private static URI secureOrigin(String value) {
        URI uri = URI.create(value);
        if (!"https".equals(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null
                || uri.getQuery() != null || uri.getFragment() != null
                || uri.getPath() != null && !uri.getPath().isEmpty() && !"/".equals(uri.getPath())) {
            throw new IllegalArgumentException("Kubernetes discovery requires an HTTPS origin");
        }
        return uri;
    }

    private static void label(String value) {
        if (value == null || !value.matches("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")) {
            throw new IllegalArgumentException("Invalid Kubernetes discovery name");
        }
    }

    @Override
    public Snapshot snapshot() {
        return snapshot;
    }

    // 【補足】watch スレッドの本体。closed になるまで次を繰り返す:
    // 1. version が無い（初回 or エラー後）なら、Service を取得して UID 等が設定と一致するか確認し、
    //    EndpointSlice を一覧取得（list）して slices を作り直し、snapshot を current=true で更新
    // 2. resourceVersion を指定して watch（最大 5 秒）し、届いたイベントを 1 行ずつ処理
    //    - BOOKMARK: version だけ進める / ADDED・MODIFIED: 追加・置換 / DELETED: 削除 / ERROR: 例外で再 list
    // 3. 例外時は snapshot を current=false（エンドポイントは保持）にし、version を捨てて
    //    指数バックオフ（500ms から倍々、最大 10 秒）で待ってから 1 に戻る
    private void watch() {
        String version = null;
        Map<String, JsonNode> slices = new HashMap<>();
        long backoff = 500;
        while (!closed) {
            try {
                String path = "/apis/discovery.k8s.io/v1/namespaces/" + properties.getNamespace() + "/endpointslices";
                String selector = "labelSelector=" + encode("kubernetes.io/service-name=" + properties.getServiceName());
                if (version == null) {
                    JsonNode service = exchange("/api/v1/namespaces/" + properties.getNamespace()
                            + "/services/" + properties.getServiceName());
                    if (!"Service".equals(service.path("kind").asText())
                            || !properties.getServiceUid().equals(service.path("metadata").path("uid").asText())
                            || !properties.getNamespace().equals(service.path("metadata").path("namespace").asText())
                            || !properties.getServiceName().equals(service.path("metadata").path("name").asText())) {
                        throw new IOException("Kubernetes Service identity differs");
                    }
                    JsonNode listed = exchange(path + "?" + selector);
                    if (!"EndpointSliceList".equals(listed.path("kind").asText()) || !listed.path("items").isArray()
                            || listed.path("items").size() > 256 || !listed.path("metadata").path("continue").asText().isEmpty()) {
                        throw new IOException("Invalid or oversized EndpointSlice list");
                    }
                    Map<String, JsonNode> replacement = new HashMap<>();
                    for (JsonNode slice : listed.path("items")) {
                        replacement.put(identity(slice.path("metadata").path("uid")), slice);
                    }
                    version = identity(listed.path("metadata").path("resourceVersion"));
                    slices = replacement;
                    snapshot = new Snapshot(endpoints(properties, slices.values()), true);
                }
                String body = exchangeBytes(path + "?" + selector + "&watch=true&allowWatchBookmarks=true&timeoutSeconds=5&resourceVersion="
                        + encode(version));
                for (String line : body.split("\\n")) {
                    if (line.isBlank()) {
                        continue;
                    }
                    JsonNode event = json.readTree(line);
                    JsonNode object = event.path("object");
                    String type = event.path("type").asText();
                    if ("ERROR".equals(type)) {
                        throw new IOException("Kubernetes watch requires a new list");
                    }
                    String nextVersion = identity(object.path("metadata").path("resourceVersion"));
                    if ("BOOKMARK".equals(type)) {
                        version = nextVersion;
                        continue;
                    }
                    String uid = identity(object.path("metadata").path("uid"));
                    switch (type) {
                        case "ADDED", "MODIFIED" -> slices.put(uid, object);
                        case "DELETED" -> slices.remove(uid);
                        default -> throw new IOException("Unknown Kubernetes watch event");
                    }
                    if (slices.size() > 256) {
                        throw new IOException("Too many EndpointSlices");
                    }
                    version = nextVersion;
                    snapshot = new Snapshot(endpoints(properties, slices.values()), true);
                }
                backoff = 500;
            } catch (Exception unavailable) {
                if (unavailable instanceof InterruptedException) {
                    Thread.currentThread().interrupt();
                    return;
                }
                snapshot = new Snapshot(snapshot.endpoints(), false);
                version = null;
                try {
                    Thread.sleep(backoff);
                } catch (InterruptedException stopped) {
                    Thread.currentThread().interrupt();
                    return;
                }
                backoff = Math.min(10_000, backoff * 2);
            }
        }
    }

    private JsonNode exchange(String path) throws Exception {
        return json.readTree(exchangeBytes(path));
    }

    // 【補足】Kubernetes API へ GET を送り、応答本文を文字列で返す。
    // サービスアカウントのトークンはローテーションされるため毎回ファイルから読み直す。
    // ファイルサイズ・改行の有無を検証し（ヘッダーインジェクション防止）、応答は BoundedBodySubscriber で上限付きで受け取る。
    // 200 以外、または上限超過は IOException。finally で request をクリアし、未完了なら確実にキャンセルする。
    private String exchangeBytes(String path) throws Exception {
        if (Files.size(tokenFile) > 64 * 1024) {
            throw new IOException("Invalid discovery token file");
        }
        String token = Files.readString(tokenFile).strip();
        if (token.isEmpty() || token.indexOf('\n') >= 0 || token.indexOf('\r') >= 0) {
            throw new IOException("Invalid discovery token");
        }
        HttpRequest sent = HttpRequest.newBuilder(origin.resolve(path)).timeout(Duration.ofSeconds(15))
                .header("Authorization", "Bearer " + token).header("Accept", "application/json").GET().build();
        var pending = client.sendAsync(sent, ignored -> new HttpRuntimeTransport.BoundedBodySubscriber(RESPONSE_LIMIT));
        request.set(pending);
        try {
            var response = pending.get(20, TimeUnit.SECONDS);
            if (response.statusCode() != 200 || response.body().overflow()) {
                throw new IOException("Kubernetes discovery failed or exceeded its bound");
            }
            return new String(response.body().bytes(), StandardCharsets.UTF_8);
        } finally {
            request.compareAndSet(pending, null);
            pending.cancel(true);
        }
    }

    // 【補足】EndpointSlice の集合から Endpoint（Pod 単位）の一覧を作る。どれか 1 つでも不整合があれば例外にする。
    // 検証内容:
    // 1. EndpointSlice の namespace と service-name ラベルが設定と一致し、所有者（ownerReferences）が
    //    設定の Service（名前・UID 一致、controller=true）であること
    // 2. 設定のポート名を持つ TCP ポートがちょうど 1 つあること
    // 3. 各エンドポイントの targetRef が同じ namespace の Pod であること、アドレスが IP リテラルであること
    // accepting は ready かつ terminating でないとき true。同じ Pod（uid）に複数アドレスがある場合は
    // 文字列順で小さい URI を採用し、accepting は両方 true のときだけ true にする（保守的な判定）。
    // 結果は instanceId（Pod UID）順に並べた不変リスト。
    static List<Endpoint> endpoints(ManagedAgentSettings.HarnessPool properties, Iterable<JsonNode> slices) throws IOException {
        Map<String, Endpoint> result = new LinkedHashMap<>();
        for (JsonNode slice : slices) {
            JsonNode metadata = slice.path("metadata");
            if (slice.has("kind") && !"EndpointSlice".equals(slice.path("kind").asText())
                    || !properties.getNamespace().equals(metadata.path("namespace").asText())
                    || !properties.getServiceName().equals(metadata.path("labels").path("kubernetes.io/service-name").asText())) {
                throw new IOException("EndpointSlice scope differs");
            }
            boolean owned = false;
            for (JsonNode owner : metadata.path("ownerReferences")) {
                owned |= "Service".equals(owner.path("kind").asText()) && "v1".equals(owner.path("apiVersion").asText())
                        && properties.getServiceName().equals(owner.path("name").asText())
                        && properties.getServiceUid().equals(owner.path("uid").asText())
                        && owner.path("controller").asBoolean();
            }
            if (!owned) {
                throw new IOException("EndpointSlice owner differs");
            }
            int port = 0;
            for (JsonNode candidate : slice.path("ports")) {
                if (properties.getPortName().equals(candidate.path("name").asText())
                        && "TCP".equals(candidate.path("protocol").asText("TCP"))) {
                    if (port != 0 || !candidate.path("port").canConvertToInt()) {
                        throw new IOException("Ambiguous Harness port");
                    }
                    port = candidate.path("port").intValue();
                }
            }
            if (port < 1 || port > 65535) {
                throw new IOException("Harness port is absent");
            }
            for (JsonNode endpoint : slice.path("endpoints")) {
                JsonNode target = endpoint.path("targetRef");
                String targetVersion = target.path("apiVersion").asText();
                if (!"Pod".equals(target.path("kind").asText()) || !targetVersion.isEmpty() && !"v1".equals(targetVersion)
                        || !properties.getNamespace().equals(target.path("namespace").asText())
                        || target.path("name").asText().isEmpty()) {
                    throw new IOException("Harness Pod target identity is absent");
                }
                String uid = identity(target.path("uid"));
                boolean accepting = endpoint.path("conditions").path("ready").asBoolean(false)
                        && !endpoint.path("conditions").path("terminating").asBoolean(false);
                for (JsonNode address : endpoint.path("addresses")) {
                    String host = address.asText();
                    String addressType = slice.path("addressType").asText();
                    if (!("IPv4".equals(addressType) && host.matches("[0-9.]{7,15}")
                            || "IPv6".equals(addressType) && host.matches("[0-9a-fA-F:]{2,39}"))) {
                        throw new IOException("Harness endpoint address is not a literal IP");
                    }
                    URI uri = URI.create("https://" + (host.contains(":") ? "[" + host + "]" : host) + ":" + port); // 【補足】IPv6 アドレス（":" を含む）は URI 中で [ ] で囲む必要がある。
                    Endpoint candidate = new Endpoint(uid, uri, accepting);
                    Endpoint previous = result.get(uid);
                    if (previous == null) {
                        result.put(uid, candidate);
                    } else {
                        if (previous.baseUri().getPort() != port) {
                            throw new IOException("Conflicting Harness port for one Pod");
                        }
                        URI preferred = candidate.baseUri().toString().compareTo(previous.baseUri().toString()) < 0
                                ? candidate.baseUri() : previous.baseUri();
                        result.put(uid, new Endpoint(uid, preferred, previous.accepting() && accepting));
                    }
                }
                if (result.size() > 256) {
                    throw new IOException("Too many Harness endpoints");
                }
            }
        }
        List<Endpoint> ordered = new ArrayList<>(result.values());
        ordered.sort(Comparator.comparing(Endpoint::instanceId));
        return List.copyOf(ordered);
    }

    // 【補足】uid・resourceVersion などの識別子を取り出す。文字列でない・空・256 文字超なら例外。
    private static String identity(JsonNode node) throws IOException {
        if (!node.isTextual() || node.textValue().isEmpty() || node.textValue().length() > 256) {
            throw new IOException("Kubernetes identity is missing or oversized");
        }
        return node.textValue();
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }

    // 【補足】監視を停止する。closed を立て、実行中の HTTP リクエストをキャンセルし、watch スレッドに割り込む。
    @Override
    public void close() {
        closed = true;
        var pending = request.getAndSet(null);
        if (pending != null) {
            pending.cancel(true);
        }
        watcher.shutdownNow();
    }
}
