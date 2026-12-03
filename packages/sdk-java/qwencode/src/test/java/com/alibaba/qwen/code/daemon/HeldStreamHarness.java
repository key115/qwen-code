package com.alibaba.qwen.code.daemon;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

// A fake Hosted Harness whose event stream answers its headers and then
// holds the body open with no events until released: the shape of a held
// model stream, and from the client the shape of a half-open connection.
// Shared by the stream tests so the capability handshake they speak lives
// in one place.
// イベントストリームのヘッダーに応答した後、解放されるまでイベントを
// 送らず本文を開いたままにする Hosted Harness の模擬実装。モデルのストリームが
// 滞留している状態を表し、クライアントからは半開きの接続に見える。機能の
// ネゴシエーションを一か所にまとめるため、各ストリームテストで共有する。
//
// 【補足】このファイルの役割: JDK 標準の簡易 HTTP サーバー（com.sun.net.httpserver.HttpServer）で
// 立てるテスト用の偽 Hosted Harness。HarnessEventStreamCloseTest / HarnessEventStreamPinningTest から使われる。
// 用意するエンドポイント:
//   1. /capabilities  … 機能一覧（features, protocolVersions, bootId, capabilityDigest）を返す
//   2. /session       … セッション作成・接続に成功した応答を返す
//   3. /session/{id}/events … SSE ヘッダーだけ返し、releaseBodies() まで本文を送らずに待つ
// 3 によって「イベントが来ないまま読み取りスレッドがブロックし続ける」状況を再現し、
// close() でブロック中の読み取りを確実に解除できるか、などを検証できる。
final class HeldStreamHarness {
    // 【補足】偽サーバーとクライアントで一致させる必要のある固定値（起動 ID・セッション ID・機能 digest 等）。
    static final String BOOT_ID = "11111111-1111-4111-8111-111111111111";
    static final String SESSION_ID = "33333333-3333-4333-8333-333333333333";
    static final String CLIENT_ID = "client-1";
    static final String DIGEST = "sha256:"
            + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    static final String EVENT_EPOCH = "epoch-1";

    // 【補足】events ハンドラーはこのラッチを await() して本文を開いたまま待つ。countDown() で全員が解放される。
    private final CountDownLatch holdStream = new CountDownLatch(1);
    private final HttpServer server;
    private final ExecutorService serverExecutor;

    private HeldStreamHarness(HttpServer server,
            ExecutorService serverExecutor) {
        this.server = server;
        this.serverExecutor = serverExecutor;
    }

    // 【補足】ポート 0（OS が空きポートを割り当てる）で 127.0.0.1 にサーバーを起動する。
    // ハンドラーはキャッシュ型スレッドプールで動くため、複数ストリームを同時に保持してもサーバー側は詰まらない。
    static HeldStreamHarness start() throws IOException {
        HttpServer server = HttpServer.create(
                new InetSocketAddress("127.0.0.1", 0), 0);
        ExecutorService serverExecutor = Executors.newCachedThreadPool();
        server.setExecutor(serverExecutor);
        HeldStreamHarness harness = new HeldStreamHarness(server,
                serverExecutor);
        server.createContext("/capabilities", exchange -> {
            byte[] bytes = ("{\"v\":1,\"mode\":\"http-bridge\","
                    + "\"features\":[\"hosted_harness_private_v1\","
                    + "\"managed_session_journal_delta_v1\"],"
                    + "\"transports\":[\"rest\"],\"hostedHarness\":{"
                    + "\"features\":[\"event-keepalive/1\"],"
                    + "\"protocolVersions\":{\"current\":1,"
                    + "\"supported\":[1]},\"bootId\":\"" + BOOT_ID
                    + "\",\"capabilityDigest\":\"" + DIGEST + "\"}}")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.createContext("/session", exchange -> {
            byte[] bytes = ("{\"sessionId\":\"" + SESSION_ID
                    + "\",\"workspaceCwd\":\"/control\","
                    + "\"attached\":true,\"clientId\":\"" + CLIENT_ID
                    + "\"}").getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.getResponseHeaders().set(
                    HostedHarnessClient.BOOT_ID_HEADER, BOOT_ID);
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.createContext("/session/" + SESSION_ID + "/events",
                exchange -> {
                    exchange.getResponseHeaders().set("Content-Type",
                            "text/event-stream");
                    exchange.getResponseHeaders().set("Content-Encoding",
                            "identity");
                    exchange.getResponseHeaders().set(
                            HostedHarnessClient.EVENT_EPOCH_HEADER,
                            EVENT_EPOCH);
                    exchange.getResponseHeaders().set(
                            HostedHarnessClient.BOOT_ID_HEADER, BOOT_ID);
                    exchange.sendResponseHeaders(200, 0);
                    exchange.getResponseBody().flush();
                    try {
                        harness.holdStream.await();
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                    exchange.close();
                });
        server.start();
        return harness;
    }

    URI baseUri() {
        return URI.create("http://127.0.0.1:"
                + server.getAddress().getPort());
    }

    // 【補足】この偽サーバーに接続する HostedHarnessClient を作る。capabilityDigest を一致させないと
    // クライアントは機能ネゴシエーションで失敗するため、サーバーと同じ DIGEST を渡す。
    HostedHarnessClient client() {
        return HostedHarnessClient.builder()
                .baseUri(baseUri())
                .bearerToken("harness-token")
                .capabilityDigest(DIGEST)
                .build();
    }

    // Ends every held body; a reader blocked on one then sees its end.
    // 保持中の本文をすべて終了する。そのいずれかで
    // 待機中の読み取り側は本文の終端を受け取る。
    void releaseBodies() {
        holdStream.countDown();
    }

    // Releases the bodies before stopping the server, which waits for
    // open exchanges.
    // サーバーは進行中の通信の終了を待つため、停止する前に本文を解放する。
    void stop() {
        releaseBodies();
        server.stop(0);
        serverExecutor.shutdownNow();
    }
}
