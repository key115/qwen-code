package com.alibaba.qwen.code.managedagent;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;

// 【補足】このファイルの役割: 統合テスト（*IT）用の「故障注入できる HTTP 中継（リレー）」。
// テスト対象のプロセス（Harness・Spring の制御プレーン・Runtime Broker など）同士の間に挟み、
// 受けた HTTP リクエストをそのまま本来の宛先（backend）へ転送しつつ、テストが差し込んだ Fault で
// 「転送前に止める」「上流が処理した後で応答だけ捨てる（応答消失）」といった障害を再現する。
// 主な利用元: HostedShellLifecycleRecoveryIT（store/broker/control の 3 経路に挟む）、
// HostedAutomationFaultGatesIT、HostedProcessCrashIT、HostedPublicWorkspaceIT。
// 単体の動作確認は HostedLifecycleRelayTest。
// backend は途中で差し替えられるので、プロセスを再起動して別ポートになった相手にも同じ URI のまま繋げられる。
final class HostedLifecycleRelay implements AutoCloseable {
    // 【補足】Fault に渡す受信リクエストのスナップショット。record は Java 16+ の不変データクラス
    // （フィールド・コンストラクター・getter 相当の method() などが自動生成される）。
    // path はクエリ文字列を含むリクエスト URI、body は読み切った本文のバイト列。
    record Request(String method, String path, Map<String, List<String>> headers, byte[] body) { }

    // 【補足】テストが差し込む故障注入フック。どちらも false を返すとその時点で処理を打ち切り、
    // 呼び出し元には応答を返さずに接続だけ閉じる（finally の exchange.close()）。
    //   - before: 上流へ転送する前に呼ばれる。false なら上流は何も処理しない（要求の消失）。
    //   - after : 上流が応答した後（ステータスだけ分かった段階）で呼ばれる。false なら上流では
    //             処理が適用済みなのに呼び出し元には応答が届かない（応答の消失）。冪等な再試行の検証に使う。
    // ラッチで待つ・例外を投げる・状態を記録するなど、任意の副作用を書いてよい（例外は failure に記録される）。
    // default メソッドなので、匿名クラスで必要な方だけ上書きできる（Java 8+ のインターフェース既定実装）。

    interface Fault {
        default boolean before(Request request) throws Exception { return true; }
        default boolean after(Request request, int status) throws Exception { return true; }
    }

    // 【補足】ホップバイホップ（hop-by-hop）ヘッダー: 1 区間の接続にだけ意味があり、中継時に
    // 転送してはいけないヘッダー（RFC 9110 / RFC 7230）。host と content-length は HttpClient /
    // HttpServer 側が自分で付け直すので、ここで除外しないと重複や不整合でエラーになる。
    private static final Set<String> HOP = Set.of("host", "content-length", "connection", "keep-alive",
            "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade");
    private final HttpServer server;
    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();
    // 【補足】転送先。テストスレッドが差し替え、HttpServer のワーカースレッドが読むので AtomicReference。
    private final AtomicReference<URI> backend = new AtomicReference<>();
    // 【補足】中継自体（または Fault 内の assert）で起きた最初の想定外エラー。テストは最後に
    // failure() が null であることを確認し、中継側の失敗を見逃さないようにする。
    private final AtomicReference<Throwable> failure = new AtomicReference<>();
    // 【補足】既定は何もしない Fault（全メソッドが true を返す＝素通し）。volatile で別スレッドからの差し替えを即座に見せる。
    private volatile Fault fault = new Fault() { };

    // 【補足】127.0.0.1 の空きポート（0 指定で OS が割り当て）で JDK 内蔵の HttpServer を起動し、
    // すべてのパスを forward() で処理する。キャッシュ型スレッドプールなので、SSE のような長時間の
    // ストリーミング応答があっても他のリクエストを並行して中継できる。
    HostedLifecycleRelay() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.setExecutor(executor);
        server.createContext("/", this::forward);
        server.start();
    }

    URI uri() { return URI.create("http://127.0.0.1:" + server.getAddress().getPort()); } // 【補足】中継の受付 URI。テスト対象にはこの URI を宛先として設定する
    void backend(URI uri) { backend.set(uri); }
    void fault(Fault value) { fault = value; }
    Throwable failure() { return failure.get(); }

    // 【補足】1 リクエスト分の中継処理。手順:
    //   1. 受信リクエストを本文まで読み切って Request にする
    //   2. Fault.before() が false なら転送せずに打ち切る
    //   3. 現在の backend へ同じメソッド・パス・本文・（hop-by-hop 以外の）ヘッダーで転送する
    //   4. Fault.after() が false なら、上流の応答を捨てて打ち切る（上流は処理済み）
    //   5. 応答ヘッダーをコピーし、本文を 8KB ずつ読んでは flush して逐次返す
    //      （SSE などのストリーミングを、上流が閉じるのを待たずに途中経過ごと流すため）
    private void forward(HttpExchange exchange) throws IOException {
        try {
            var request = new Request(exchange.getRequestMethod(), exchange.getRequestURI().toString(),
                    Map.copyOf(exchange.getRequestHeaders()), exchange.getRequestBody().readAllBytes());
            Fault selected = fault;
            if (!selected.before(request)) {
                return;
            }
            var outgoing = HttpRequest.newBuilder(backend.get().resolve(request.path()))
                    .method(request.method(), HttpRequest.BodyPublishers.ofByteArray(request.body()));
            copyHeaders(request.headers(), outgoing::header);
            var response = client.send(outgoing.build(), HttpResponse.BodyHandlers.ofInputStream());
            try (var input = response.body()) {
                if (!selected.after(request, response.statusCode())) {
                    return;
                }
                copyHeaders(response.headers().map(), (name, value) -> exchange.getResponseHeaders().add(name, value));
                // 【補足】sendResponseHeaders の第 2 引数: -1 は「本文なし」、0 は「長さ不明（chunked で送る）」。
                // HEAD・204・304 は仕様上本文を持てないので -1 にする。
                boolean noBody = request.method().equals("HEAD") || response.statusCode() == 204 || response.statusCode() == 304;
                exchange.sendResponseHeaders(response.statusCode(), noBody ? -1 : 0);
                byte[] bytes = new byte[8192];
                for (int count; (count = input.read(bytes)) != -1;) {
                    exchange.getResponseBody().write(bytes, 0, count);
                    exchange.getResponseBody().flush();
                }
            }
        } catch (IOException disconnected) {
            // Killed owners and deliberately discarded ACKs close their sockets.
            // 所有者の強制終了や意図的な ACK の破棄によってソケットが閉じる。
        } catch (Exception | AssertionError error) {
            // 【補足】Fault 内の assertThat 失敗（AssertionError）も含めて最初の 1 件だけ記録し、
            // 呼び出し元には 500 を返す。サーバースレッド内の失敗はテストスレッドに伝わらないため、
            // failure() 経由でテスト側が検出できるようにしている。
            failure.compareAndSet(null, error);
            byte[] bytes = "fixture relay failed".getBytes(java.nio.charset.StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(500, bytes.length);
            exchange.getResponseBody().write(bytes);
        } finally {
            exchange.close();
        }
    }

    // 【補足】ヘッダーをコピーする。HOP に加えて、Connection ヘッダーに列挙された名前
    // （例: "Connection: close, X-Request-Hop" の X-Request-Hop）も hop-by-hop として除外する。
    // 1 回目のループで除外集合を作り、2 回目で残りを copy に渡す。
    private static void copyHeaders(Map<String, List<String>> headers,
            java.util.function.BiConsumer<String, String> copy) {
        var excluded = new HashSet<>(HOP);
        headers.forEach((name, values) -> {
            if (name.equalsIgnoreCase("connection")) {
                for (String value : values) {
                    for (String field : value.split(",")) {
                        excluded.add(field.strip().toLowerCase(Locale.ROOT));
                    }
                }
            }
        });
        headers.forEach((name, values) -> {
            if (!excluded.contains(name.toLowerCase(Locale.ROOT))) {
                values.forEach(value -> copy.accept(name, value));
            }
        });
    }

    @Override
    public void close() {
        server.stop(0);
        executor.shutdownNow();
        client.shutdownNow();
    }
}
