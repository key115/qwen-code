/**
 * Copyright 2026 Alibaba Group
 * SPDX-License-Identifier: Apache-2.0
 */

package com.alibaba.qwen.code.managedagent;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Predicate;

/**
 * The FG9 lose-once/hold reverse proxy. One instance fronts one HTTP
 * boundary (the Session Store, or the public API for one client's own
 * request) and passes every request through unless an armed rule
 * matches its method+path+body; a
 * matched rule then drops the reply after the upstream already committed
 * (the lose-once shape fault rounds live on), or holds it until the IT
 * releases the named latch (the controlled-ambiguity shape), or swallows
 * the request without ever forwarding it (a writer that dies before its
 * commit leaves the wire). The armed occurrence N means a DROP rule fires
 * on the first N matching requests while a HOLD or SWALLOW rule fires
 * only on the Nth matching one; everything else
 * passes through and is logged. Every observation lands in the per-case
 * proxy log; those lines are the fault-fired witness the gate asserts on.
 *
 * FG9 の一度の消失や保留を起こすリバースプロキシ。一つのインスタンスが Session ストア、
 * または特定クライアント自身の要求に対する公開 API のどちらか一つの HTTP 境界を担当し、
 * 設定済みのメソッド・パス・本体の条件に一致しない要求はそのまま通す。一致した場合は、
 * 上流コミット後の応答を破棄するか、統合テストが指定したラッチを解放するまで応答を保留するか、
 * 要求自体を転送せず破棄する。最後は書き込み側がコミットの送信前に停止するケースに相当する。
 * 発生回数 N を指定した場合、DROP は最初の N 件すべて、HOLD と SWALLOW は N 件目だけで発動する。
 * それ以外は転送して記録する。各観測をケースごとのプロキシログに残し、検査はその行で障害の発生を
 * 確認する。
 */
// 【補足】このファイルの役割: 障害注入（fault injection）用のリバースプロキシ。テスト対象の 2 プロセス間
// （例: Harness → Session Store、クライアント → 公開 API）に挟み、「処理は成功したのに応答が届かない」
// 「応答が遅れて届く」「要求が届かない」といった曖昧な状況を意図的に作る。
// 主な利用元: HostedSessionRelayFaultGatesIT、HostedWorkflowRelayFaultGatesIT、
// HostedHookCancelFaultGatesIT、HostedHookReplyLossFaultGatesIT。
// 使い方: start() で起動 → forwardTo() で転送先を設定 → arm() で規則を仕込む →
// 必要なら release() で保留を解く → operations()（またはログファイル）で「障害が実際に発動したか」を確認する。
// 似た部品に HostedLifecycleRelay があるが、こちらは宣言的な規則（Rule）とログ行での検証に特化している。
final class HostedSessionRelayForwardingProxy implements AutoCloseable {
    private static final Duration FORWARD_TIMEOUT = Duration.ofSeconds(60);

    /** A request matcher over method, path and body text. （メソッド、パス、本体のテキストで要求を照合する。） */
    // 【補足】@FunctionalInterface なのでラムダ式 (m, p, b) -> ... で実装できる（Java の Predicate の 3 引数版のようなもの）。
    @FunctionalInterface
    interface Matcher {
        boolean test(String method, String path, String body);
    }

    // 【補足】規則に一致した要求をどう扱うか（処置）の種類。
    enum Disposition {
        /** Forward, consume the upstream response, destroy the reply. （上流へ転送し応答を受信してから、クライアントへの応答を破棄する。） */
        DROP,
        /** Forward, consume, then answer only once released by name. （上流へ転送し応答を受信してから、指定した名前の保留が解放されたときに返す。） */
        HOLD,
        /** Never forward; once released by name, answer 503. （上流には転送せず、指定した名前の保留が解放されたら 503 を返す。） */
        SWALLOW,
    }

    /** One arming rule with its firing counter. （発生回数カウンターを持つ一つの障害設定規則。） */
    static final class Rule {
        private final Matcher matcher;
        private final Disposition disposition;
        private final String name;
        private final int occurrences;
        private final Predicate<String> responseMatcher;
        private final AtomicInteger seen = new AtomicInteger();

        private Rule(Matcher matcher, Disposition disposition, String name,
                int occurrences, Predicate<String> responseMatcher) {
            this.matcher = matcher;
            this.disposition = disposition;
            this.name = name;
            this.occurrences = occurrences;
            this.responseMatcher = responseMatcher;
        }

        static Rule drop(Matcher matcher, String name) {
            return new Rule(matcher, Disposition.DROP, name, 1, null);
        }

        /** Drops the first reply whose body satisfies {@code responseMatcher}.
         * A reply that does not match passes through without consuming the
         * occurrence, so a running receipt cannot spend the settled drop.
         *
         * 本体が responseMatcher に一致した最初の応答を破棄する。不一致の応答は発生回数を消費せず通す
         * ため、実行中（running）の受領記録で確定（settled）応答用の破棄条件を使い切ることはない。
         * 【補足】要求の条件だけでは「実行中」と「確定」の応答を区別できない場合に使う。応答本文を見て
         * 初めて破棄するかを決めるので、handle() では上流の応答を受け取った後に判定している。 */
        static Rule dropResponse(Matcher matcher,
                Predicate<String> responseMatcher, String name) {
            return new Rule(matcher, Disposition.DROP, name, 1,
                    responseMatcher);
        }

        static Rule hold(Matcher matcher, String name, int occurrence) {
            return new Rule(matcher, Disposition.HOLD, name, occurrence, null);
        }

        static Rule swallow(Matcher matcher, String name) {
            return new Rule(matcher, Disposition.SWALLOW, name, 1, null);
        }

        /** Whether this request takes the armed disposition. （この要求に設定済みの動作を適用するかどうか。） */
        boolean fires(String method, String path, String body) {
            if (!matcher.test(method, path, body)) {
                return false;
            }
            int index = seen.incrementAndGet();
            if (disposition != Disposition.DROP) {
                return index == occurrences;
            }
            return index <= occurrences;
        }

        // 【補足】以下 3 つは応答本文で判定する規則（dropResponse）用。matchesRequest は回数を消費せず要求だけを照合し、
        // matchesResponse で応答本文を確認し、consume で初めて発生回数を消費する。
        boolean matchesRequest(String method, String path, String body) {
            return matcher.test(method, path, body);
        }

        boolean matchesResponse(String reply) {
            return responseMatcher != null && responseMatcher.test(reply);
        }

        boolean consume() {
            return seen.incrementAndGet() <= occurrences;
        }
    }

    // 【補足】リダイレクトは追わない（上流の応答をそのまま返すため）。
    // upstream は forwardTo() で後から設定され、HttpServer のスレッドから読むので volatile。
    // rules / latches / operations も複数スレッドから触るためスレッド安全なコレクションを使う。
    // latches は保留名 → 「解放されたら完了する Future」。CompletableFuture をラッチ代わりにしている。
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient client =
            HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER)
                    .connectTimeout(Duration.ofSeconds(10)).build();
    private final HttpServer server;
    private final Path logFile;
    private volatile URI upstream;
    private final List<Rule> rules = new CopyOnWriteArrayList<>();
    private final Map<String, CompletableFuture<Void>> latches =
            new ConcurrentHashMap<>();
    private final List<String> operations = new CopyOnWriteArrayList<>();

    private HostedSessionRelayForwardingProxy(Path logFile,
            HttpServer server) {
        this.logFile = logFile;
        this.server = server;
    }

    /** Binds an ephemeral port now; {@link #forwardTo} names the upstream
     * once it is listening, so the upstream's own port need not be picked
     * ahead of its boot.
     *
     * 先に動的ポートをバインドし、上流が待ち受けを始めたところで forwardTo に接続先を指定する。
     * 上流自身のポートを起動前に決めておく必要はない。
     * 【補足】label はログに出す識別名、logFile はケースごとのプロキシログの出力先（null ならメモリのみ）。 */
    static HostedSessionRelayForwardingProxy start(String label,
            Path logFile) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress(
                "127.0.0.1", 0), 0);
        HostedSessionRelayForwardingProxy proxy =
                new HostedSessionRelayForwardingProxy(logFile, server);
        server.createContext("/", proxy::handle);
        server.start();
        proxy.record("PROXY up " + label);
        return proxy;
    }

    void forwardTo(URI target) {
        upstream = target;
        record("PROXY upstream=" + target);
    }

    // 【補足】クライアント側に教えるプロキシ自身の URL（上流の代わりにこちらへ接続させる）。
    String baseUrl() {
        return "http://127.0.0.1:" + server.getAddress().getPort(); // 【補足】ポートは start() で OS が割り当てた動的ポート
    }

    void arm(Rule rule) {
        rules.add(rule);
        record("PROXY armed " + rule.disposition + " " + rule.name);
    }

    /** Release every reply currently held under `name`. （現在 name のもとで保留している応答をすべて解放する。） */
    void release(String name) {
        CompletableFuture<Void> latch = latches.remove(name);
        record("PROXY release " + name
                + (latch == null ? " (nothing held)" : ""));
        if (latch != null) {
            latch.complete(null);
        }
    }

    List<String> operations() {
        return operations;
    }

    // 【補足】保留中の要求をすべて解放してからサーバーを止める（ハンドラースレッドが 90 秒待ち続けないように）。
    @Override
    public void close() {
        for (CompletableFuture<Void> latch : latches.values()) {
            latch.complete(null);
        }
        server.stop(0);
        record("PROXY down");
    }

    // 【補足】全要求の入口。処理の流れ:
    //   1. GET のストリーム系パスは規則を適用せず streamThrough() でそのまま中継する。
    //   2. 規則を順に調べ、要求だけで判定する規則が発動したら armed に、応答本文で判定する規則なら responseRule に控える。
    //   3. HOLD / SWALLOW なら保留用 Future を名前で登録する（テストが release(name) で解く）。
    //   4. SWALLOW は上流へ送らず swallow() へ。それ以外は上流へ転送して応答を受け取る（＝上流ではコミット済み）。
    //   5. 応答本文で responseRule が一致すれば、それを発動させる。
    //   6. 発動なし → そのまま返す / DROP → 何も返さず接続を閉じる（応答消失）/ HOLD → 解放を待ってから返す。
    //   上流に繋がらなければ 502 を返す。どの場合もログに 1 行残し、テストはその行で障害の発動を確認する。
    private void handle(HttpExchange exchange) throws IOException {
        String method = exchange.getRequestMethod();
        String path = exchange.getRequestURI().getPath();
        byte[] body = exchange.getRequestBody().readAllBytes();
        if ("GET".equals(method) && isStreamPath(path)) {
            streamThrough(exchange, method, path, body);
            return;
        }
        String text = new String(body, StandardCharsets.UTF_8);
        String kind = tagOf(text);
        Rule armed = null;
        Rule responseRule = null;
        for (Rule rule : rules) {
            if (rule.responseMatcher == null) {
                if (rule.fires(method, path, text)) {
                    armed = rule;
                    break;
                }
            } else if (responseRule == null
                    && rule.matchesRequest(method, path, text)) {
                responseRule = rule;
            }
        }
        CompletableFuture<Void> holdLatch = null;
        if (armed != null && armed.disposition != Disposition.DROP) {
            holdLatch = new CompletableFuture<>();
            latches.put(armed.name, holdLatch);
        }
        String tag = method + " " + path + kind;
        if (armed != null && armed.disposition == Disposition.SWALLOW) {
            swallow(exchange, armed.name, tag, holdLatch);
            return;
        }
        try {
            HttpRequest.Builder forward = HttpRequest.newBuilder(upstream
                            .resolve(exchange.getRequestURI().toString()))
                    .timeout(FORWARD_TIMEOUT);
            copyHeaders(exchange, forward);
            forward.method(method,
                    body.length == 0 ? HttpRequest.BodyPublishers.noBody()
                            : HttpRequest.BodyPublishers.ofByteArray(body));
            HttpResponse<byte[]> response = client.send(forward.build(),
                    HttpResponse.BodyHandlers.ofByteArray());
            if (armed == null && responseRule != null
                    && responseRule.matchesResponse(
                            new String(response.body(), StandardCharsets.UTF_8))
                    && responseRule.consume()) {
                armed = responseRule;
            }
            String status = " status=" + response.statusCode();
            if (armed == null) {
                record("PROXY passthru " + tag + status);
            } else if (armed.disposition == Disposition.DROP) {
                record("PROXY dropped " + armed.name + " " + tag + status);
                return;
            } else {
                record("PROXY holding " + armed.name + " " + tag + status);
                try {
                    holdLatch.get(90, TimeUnit.SECONDS);
                } catch (Exception interrupted) {
                    Thread.currentThread().interrupt();
                }
                record("PROXY released " + armed.name + " " + tag);
            }
            byte[] reply = response.body();
            for (Map.Entry<String, java.util.List<String>> header
                    : response.headers().map().entrySet()) {
                if (hopByHop(header.getKey())) {
                    continue;
                }
                exchange.getResponseHeaders().put(header.getKey(),
                        header.getValue());
            }
            exchange.sendResponseHeaders(response.statusCode(),
                    reply.length == 0 ? -1 : reply.length);
            if (reply.length > 0) {
                exchange.getResponseBody().write(reply);
            }
        } catch (IOException | InterruptedException failure) {
            if (failure instanceof InterruptedException) {
                Thread.currentThread().interrupt();
            }
            record("PROXY upstream-error " + tag + " " + failure);
            byte[] message = failure.toString()
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/plain");
            exchange.sendResponseHeaders(502, message.length);
            exchange.getResponseBody().write(message);
        } finally {
            exchange.close();
        }
    }

    /** The SWALLOW disposition: the request never reaches the upstream.
     * Its sender is meant to die while it waits, so the 503 it gets on
     * release normally meets a closed connection.
     *
     * SWALLOW では要求を上流に送らない。送信側は待機中に停止する想定なので、解放時の 503
     * は通常すでに閉じた接続に対して送られる。 */
    private void swallow(HttpExchange exchange, String name, String tag,
            CompletableFuture<Void> latch) throws IOException {
        record("PROXY swallowing " + name + " " + tag);
        try {
            latch.get(90, TimeUnit.SECONDS);
        } catch (Exception interrupted) {
            Thread.currentThread().interrupt();
        }
        record("PROXY swallowed " + name + " " + tag);
        try {
            byte[] message = "swallowed".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(503, message.length);
            exchange.getResponseBody().write(message);
        } catch (IOException gone) {
            // the sender is gone, as intended
            // 想定どおり、送信元はすでに終了している。
        } finally {
            exchange.close();
        }
    }

    /** The relay verb (`kind`), journal commit (`operation`) and its
     * command id a body names, so the log tells one commit from another
     * and a replay from a new step.
     *
     * 本体にあるリレー操作の kind、ジャーナルコミットの operation、コマンド ID。これらをログに残し、
     * 各コミットを識別して、再生（replay）と新しい処理ステップを区別する。
     * 【補足】例: " kind=append op=commit cmd=abc"。JSON でない本文なら空文字を返す。 */
    private String tagOf(String text) {
        try {
            JsonNode parsed = json.readTree(text);
            JsonNode kind = parsed.path("kind");
            JsonNode operation = parsed.path("operation");
            JsonNode command = parsed.path("commandId");
            return (kind.isTextual() ? " kind=" + kind.asText() : "")
                    + (operation.isTextual() ? " op=" + operation.asText()
                            : "")
                    + (operation.isTextual() && command.isTextual()
                            ? " cmd=" + command.asText() : "");
        } catch (IOException ignored) {
            return "";
        }
    }

    /** The harness event/auxiliary streams live for minutes and cannot
     * be buffered by the ordinary commit path; they relay byte for byte.
     *
     * Harness のイベント・補助ストリームは数分続くため、通常のコミット経路でバッファリングできない。
     * バイト列をそのまま中継する。 */
    private static boolean isStreamPath(String path) {
        return path.endsWith("/events") || path.endsWith("/stream")
                || path.endsWith("/events/stream");
    }

    // 【補足】ストリーム応答（SSE など）を 8KB ずつ読み、届いた分をすぐ flush してクライアントへ流す。
    // バッファリングするとイベントが届くのが遅れ、テストがタイムアウトする。
    private void streamThrough(HttpExchange exchange, String method,
            String path, byte[] body) throws IOException {
        String tag = method + " " + path + " (stream)";
        try {
            HttpRequest.Builder forward = HttpRequest.newBuilder(upstream
                            .resolve(exchange.getRequestURI().toString()))
                    .timeout(Duration.ofSeconds(10));
            copyHeaders(exchange, forward);
            forward.method(method,
                    body.length == 0 ? HttpRequest.BodyPublishers.noBody()
                            : HttpRequest.BodyPublishers.ofByteArray(body));
            HttpResponse<java.io.InputStream> response = client.send(
                    forward.build(),
                    HttpResponse.BodyHandlers.ofInputStream());
            for (Map.Entry<String, java.util.List<String>> header
                    : response.headers().map().entrySet()) {
                if (hopByHop(header.getKey())
                        || "content-type".equalsIgnoreCase(header.getKey())) {
                    continue;
                }
                exchange.getResponseHeaders().put(header.getKey(),
                        header.getValue());
            }
            exchange.getResponseHeaders().set("Content-Type",
                    response.headers().firstValue("content-type")
                            .orElse("application/octet-stream"));
            // 0, not -1: HttpServer reads -1 as header-only (immediate
            // EOF), which starves the harness event stream of every
            // turn-settlement event.
            // ここは 0 を指定する。HttpServer の -1 はヘッダーだけ（直ちに EOF）を意味するため、Harness
            // のイベントストリームにターン確定イベントが一切届かなくなる。
            exchange.sendResponseHeaders(response.statusCode(), 0);
            byte[] chunk = new byte[8192];
            try (java.io.InputStream upstream = response.body()) {
                for (int read = upstream.read(chunk); read >= 0;
                        read = upstream.read(chunk)) {
                    if (read == 0) {
                        continue;
                    }
                    exchange.getResponseBody().write(chunk, 0, read);
                    exchange.getResponseBody().flush();
                }
            }
            record("PROXY passthru " + tag);
        } catch (IOException | InterruptedException failure) {
            if (failure instanceof InterruptedException) {
                Thread.currentThread().interrupt();
            }
            record("PROXY upstream-error " + tag + " " + failure);
        } finally {
            exchange.close();
        }
    }

    private static void copyHeaders(HttpExchange exchange,
            HttpRequest.Builder forward) {
        for (Map.Entry<String, List<String>> header
                : exchange.getRequestHeaders().entrySet()) {
            if (hopByHop(header.getKey())) {
                continue;
            }
            for (String value : header.getValue()) {
                forward.header(header.getKey(), value);
            }
        }
    }

    // 【補足】ホップバイホップ（hop-by-hop）ヘッダー: その接続区間だけで意味を持ち、中継してはいけない
    // （または HttpClient/HttpServer が自分で付け直す）ヘッダー。コピーすると重複や不整合でエラーになる。
    private static boolean hopByHop(String headerName) {
        String name = headerName.toLowerCase();
        return name.equals("connection") || name.equals("host")
                || name.equals("content-length")
                || name.equals("transfer-encoding") || name.equals("expect")
                || name.equals("keep-alive") || name.equals("upgrade");
    }

    // 【補足】観測ログを 1 行記録する。synchronized で複数ハンドラースレッドからの書き込みが混ざらないようにする。
    private synchronized void record(String line) {
        operations.add(line);
        try {
            if (logFile != null) {
                Files.createDirectories(logFile.getParent());
                Files.write(logFile, List.of(line), StandardCharsets.UTF_8,
                        StandardOpenOption.CREATE, StandardOpenOption.APPEND);
            }
        } catch (IOException ignored) {
            // The in-memory log is still the assertion source.
            // アサーションの根拠として引き続きメモリ内のログを使う。
        }
    }
}
