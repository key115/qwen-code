package com.alibaba.qwen.code.managedagent.adapter.memory;

import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Item;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Query;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Result;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryProvider;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

// 【補足】このファイルの役割: エージェントの「個人メモリ（personal memory）」機能の実体として、
// 外部サービス Mem0 の HTTP API を呼び出す MemoryProvider 実装。
// - 生成元: server/.../config/ManagedMemoryConfiguration.java（メモリ機能が有効なときだけ Bean 化。
//   無効時は常に "unavailable" を返すラムダが代わりに使われる）
// - 呼び出し元: control-plane/.../memory/ManagedMemoryService.query()。DB 側（ManagedMemoryStore）で
//   冪等性レシートを記録した後に execute() が呼ばれ、その結果が complete() で DB に保存される。
// 設計上の特徴:
//   - 1 回の操作全体を 5 秒の締め切り（deadline）で打ち切る（複数回の HTTP 呼び出しの合計時間）。
//   - 応答は最大 64KiB まで（BoundedBody）。巨大な応答でメモリを食い潰されないようにする。
//   - リダイレクトを追わない（認証トークンを別ホストへ送らないため）。
//   - 書き込み系（remember/forget）は、送信後に失敗すると結果が確定できないため "unknown" を返す。
public final class Mem0MemoryProvider implements MemoryProvider {
    // 【補足】Mem0 応答ボディの上限バイト数（64KiB）。超えたら読み込みを中断してエラーにする。
    private static final int MAX_RESPONSE_BYTES = 64 * 1024;
    private final URI endpoint;
    private final String apiKey;
    private final ObjectMapper json;
    private final HttpClient client;

    // 【補足】endpoint は Mem0 API のベース URL。末尾に "/" を補って URI.resolve() で相対パスを
    // 正しく連結できるようにする。次のいずれかなら設定ミスとして起動時に例外を投げる:
    //   - ホストがない / user-info（user:pass@）・クエリ・フラグメントを含む
    //   - https でない（ただし 127.0.0.1 / localhost / [::1] のループバックだけは http を許可。ローカル開発用）
    //   - apiKey が空、または改行（CR/LF）を含む（HTTP ヘッダーインジェクション対策）
    public Mem0MemoryProvider(String endpoint, String apiKey, ObjectMapper json) {
        this.endpoint = URI.create(endpoint.endsWith("/") ? endpoint : endpoint + "/");
        if (this.endpoint.getHost() == null || this.endpoint.getUserInfo() != null
                || this.endpoint.getQuery() != null || this.endpoint.getFragment() != null
                || !("https".equals(this.endpoint.getScheme()) || "http".equals(this.endpoint.getScheme())
                    && List.of("127.0.0.1", "localhost", "[::1]").contains(this.endpoint.getHost()))
                || apiKey == null || apiKey.isBlank() || apiKey.contains("\r") || apiKey.contains("\n")) {
            throw new IllegalArgumentException("Memory requires an HTTPS endpoint and a service credential.");
        }
        this.apiKey = apiKey;
        this.json = json;
        this.client = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER)
                .connectTimeout(Duration.ofSeconds(5)).build();
    }

    // 【補足】メモリ操作 1 件を Mem0 に対して実行する。namespace は Mem0 側の user_id として使い、
    // メモリストアごとにデータを分離する（他ストアのメモリを読まない・消さないための境界）。
    // operation ごとの動作:
    //   - recall / search: 検索 API で最大 5 件、合計 4000 文字（1 件 1000 文字まで）に切り詰めて返す
    //   - get: ID 指定で 1 件取得
    //   - remember: 1 件追加（infer=false で Mem0 側の LLM 要約をさせず原文のまま保存）し、
    //     読み戻して内容が一致すれば "stored"
    //   - forget: 現在の内容が expectedContent と一致するときだけ削除し、消えたことを確認して "deleted"
    // 戻り値の status: ok / found / stored / deleted / unavailable / unknown / not_deleted。
    @Override
    public Result execute(String namespace, Query query) {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        // 【補足】書き込みリクエストを送信したかどうか。送信後の失敗は「書き込まれたか不明」なので
        // "unknown" を返し、送信前の失敗なら安全に "unavailable"（forget は "not_deleted"）と言える。
        boolean submitted = false;
        try {
            switch (query.operation()) {
                case "recall", "search": {
                    var response = request("POST", "v2/memories/search/", Map.of("query", query.query(),
                            "filters", Map.of("user_id", namespace), "limit", 5), deadline);
                    requireSuccess(response);
                    JsonNode records = response.body().path("results");
                    if (!records.isArray()) {
                        return Result.status("unavailable");
                    }
                    List<Item> result = new ArrayList<>();
                    int remaining = 4000;
                    for (JsonNode item : records) {
                        String id = item.path("id").textValue();
                        String content = item.path("memory").textValue();
                        // 【補足】ID や本文が不正なもの、別 namespace（user_id）のものは読み飛ばす
                        // （Mem0 側のフィルタを信用し切らず、こちらでも境界を再確認する多重防御）。
                        if (!MemoryModels.identifier(id) || !MemoryModels.text(content, 4000)
                                || item.has("user_id") && !namespace.equals(item.path("user_id").textValue())) {
                            continue;
                        }
                        content = truncate(content, Math.min(1000, remaining));
                        result.add(new Item(id, content));
                        remaining -= content.length();
                        if (result.size() == 5 || remaining == 0) {
                            break;
                        }
                    }
                    return Result.items(result);
                }
                case "get": {
                    Target target = get(namespace, query.memoryId(), deadline);
                    return target.content() == null ? Result.status("unavailable")
                            : Result.entry("found", query.memoryId(), target.content());
                }
                case "remember": {
                    submitted = true;
                    var response = request("POST", "v1/memories/", Map.of("user_id", namespace,
                            "infer", false, "messages", List.of(Map.of("role", "user", "content", query.content()))), deadline);
                    requireSuccess(response);
                    JsonNode records = response.body().path("results");
                    if (!records.isArray() || records.size() != 1 || !completedAdd(response.body())
                            || !completedAdd(records.get(0))) {
                        return Result.status("unknown");
                    }
                    String id = records.get(0).path("id").textValue();
                    if (!MemoryModels.identifier(id)) {
                        return Result.status("unknown");
                    }
                    // 【補足】追加 API の応答だけでは保存内容を確定できないため、読み戻して一致を確認する。
                    Target target = get(namespace, id, deadline);
                    return query.content().equals(target.content())
                            ? Result.entry("stored", id, null) : Result.status("unknown");
                }
                case "forget": {
                    // 【補足】削除前に現在の内容を確認する楽観的チェック。モデルが見た内容と違う
                    // （別の操作で更新済み、または存在しない）なら削除しない。
                    Target target = get(namespace, query.memoryId(), deadline);
                    if (!query.expectedContent().equals(target.content())) {
                        return Result.status("not_deleted");
                    }
                    submitted = true;
                    requireSuccess(request("DELETE", path(query.memoryId()), null, deadline));
                    return get(namespace, query.memoryId(), deadline).absent()
                            ? Result.entry("deleted", query.memoryId(), null) : Result.status("unknown");
                }
                default: return Result.status("unavailable");
            }
        } catch (InterruptedException interrupted) {
            // 【補足】割り込みフラグを立て直してから結果を返す（Java の割り込み処理の定石）。
            Thread.currentThread().interrupt();
            return Result.status(submitted ? "unknown" : "forget".equals(query.operation()) ? "not_deleted" : "unavailable");
        } catch (Exception failure) {
            return Result.status(submitted ? "unknown" : "forget".equals(query.operation()) ? "not_deleted" : "unavailable");
        }
    }

    // 【補足】ID 指定で 1 件取得する。404 なら absent=true（存在しない）。ID・namespace の不一致や
    // 本文不正なら content=null・absent=false（存在するかもしれないが使えない）として返す。
    private Target get(String namespace, String id, long deadline) throws Exception {
        var response = request("GET", path(id), null, deadline);
        if (response.status() == 404) {
            return new Target(null, true);
        }
        requireSuccess(response);
        var value = response.body();
        if (!id.equals(value.path("id").textValue()) || !namespace.equals(value.path("user_id").textValue())
                || !MemoryModels.text(value.path("memory").textValue(), 4000)) {
            return new Target(null, false);
        }
        return new Target(value.path("memory").textValue(), false);
    }

    // 【補足】HTTP リクエストを 1 回送る共通処理。残り時間（deadline までの差）をタイムアウトに使い、
    // すでに締め切りを過ぎていれば送らずに TimeoutException。認証は "Authorization: Token <apiKey>"。
    // sendAsync + future.get(タイムアウト) で待ち、finally で cancel して、タイムアウト時も
    // 通信を確実に打ち切る。404 はボディを解析せず nullNode として扱う。
    private Response request(String method, String path, Object body, long deadline) throws Exception {
        long remaining = deadline - System.nanoTime();
        if (remaining <= 0) {
            throw new TimeoutException();
        }
        var request = HttpRequest.newBuilder(endpoint.resolve(path)).timeout(Duration.ofNanos(remaining))
                .header("Accept", "application/json").header("Authorization", "Token " + apiKey)
                .header("Content-Type", "application/json").method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(body))).build();
        var future = client.sendAsync(request, ignored -> new BoundedBody());
        try {
            var response = future.get(remaining, TimeUnit.NANOSECONDS);
            JsonNode value = response.statusCode() == 404 ? json.nullNode() : json.readTree(response.body());
            return new Response(response.statusCode(), value == null ? json.nullNode() : value);
        } finally {
            future.cancel(true);
        }
    }

    // 【補足】メモリ ID から "v1/memories/<ID>/" のパスを作る。ID の形式を検証し、URL エンコードする
    // （URLEncoder は空白を "+" にするので、パス用に "%20" へ置き換える）。パス・トラバーサル対策も兼ねる。
    private static String path(String id) {
        if (!MemoryModels.identifier(id)) {
            throw new IllegalArgumentException("Invalid memory entry identity.");
        }
        return "v1/memories/" + URLEncoder.encode(id, StandardCharsets.UTF_8).replace("+", "%20") + "/";
    }
    // 【補足】追加 API の応答（全体または各レコード）がエラーなしで完了し、
    // status があれば SUCCEEDED、event があれば ADD であることを確認する。
    private static boolean completedAdd(JsonNode value) {
        return value.isObject() && !value.hasNonNull("error") && !value.hasNonNull("errors")
                && (!value.has("status") || "SUCCEEDED".equals(value.path("status").textValue()))
                && (!value.has("event") || "ADD".equals(value.path("event").textValue()));
    }
    private static void requireSuccess(Response response) {
        if (response.status() < 200 || response.status() >= 300
                || response.body().hasNonNull("error") || response.body().hasNonNull("errors")) {
            throw new IllegalStateException("Memory provider request failed.");
        }
    }
    // 【補足】limit 文字で切り詰める。切れ目がサロゲートペア（絵文字など 2 つの char で 1 文字）の
    // 前半で終わると壊れた文字になるので、その場合は 1 文字手前で切る。
    private static String truncate(String text, int limit) {
        int end = Math.min(text.length(), limit);
        if (end > 0 && Character.isHighSurrogate(text.charAt(end - 1))) {
            end--;
        }
        return text.substring(0, end);
    }
    private record Response(int status, JsonNode body) { }
    private record Target(String content, boolean absent) { }

    // 【補足】HttpClient の応答ボディを受け取る購読者（Reactive Streams の Flow.Subscriber）。
    // 1 チャンクずつ request(1) で受け取り、累計が MAX_RESPONSE_BYTES を超えそうになったら
    // 購読をキャンセルして例外で完了させる。標準の BodyHandlers.ofByteArray() には上限がないため自作している。
    private static final class BoundedBody implements HttpResponse.BodySubscriber<byte[]> {
        private final CompletableFuture<byte[]> body = new CompletableFuture<>();
        private final ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        private Flow.Subscription subscription;

        @Override public CompletionStage<byte[]> getBody() { return body; }
        @Override public void onSubscribe(Flow.Subscription value) {
            subscription = value;
            value.request(1);
        }
        @Override public void onNext(List<ByteBuffer> buffers) {
            for (var buffer : buffers) {
                if (buffer.remaining() > MAX_RESPONSE_BYTES - bytes.size()) {
                    subscription.cancel();
                    body.completeExceptionally(new IllegalStateException("Memory response exceeds its limit."));
                    return;
                }
                byte[] value = new byte[buffer.remaining()];
                buffer.get(value);
                bytes.writeBytes(value);
            }
            subscription.request(1);
        }
        @Override public void onError(Throwable error) { body.completeExceptionally(error); }
        @Override public void onComplete() { body.complete(bytes.toByteArray()); }
    }
}
