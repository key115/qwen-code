package com.alibaba.qwen.code.managedagent;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.function.BooleanSupplier;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: テスト用 TCP リレー HostedEventStreamRelay（同じディレクトリ）の単体テスト。
// このリレーは Spring（制御プレーン）と Hosted Harness（Node.js 側の実行プロセス）の間に挟まり、
// HostedEventStreamLivenessIT などのイベントストリーム生存確認ゲートで使われる。
// ここでは実際の Spring/Harness を起動せず、ServerSocket を「偽の Harness（harness）」、
// 素の Socket を「Spring 側クライアント（client）」として、リレーが次のことを正しく行うかを確かめる:
//   1. HTTP リクエストの境界を、TCP の読み取りの区切り方に関係なく正しく判定する
//   2. Host ヘッダーを Harness 側のポートに書き換える
//   3. SSE（Server-Sent Events）のキープアライブ行 ": keepalive" を数える
//   4. 境界を判定できないリクエスト（chunked 転送）を faults に記録して接続をリセットする
// リレーが誤ると、上位の IT（統合テスト）が「生存確認の失敗」を誤検知・見逃しするため、土台として検証している。

// TCP may split a request or a keepalive at any byte, or join pieces into
// one read. Each send below goes out on its own, so the relay mostly reads
// the pieces apart, and every assertion holds however the reads fall.
// TCP はリクエストやキープアライブをどのバイトでも分割したり、複数の断片を一度の読み取りにまとめたり
// する。以下では各送信を別々に行うため、通常リレーの読み取りも分かれるが、どの区切り方でも
// アサーションは成り立つ。
class HostedEventStreamRelayTest {
    // 【補足】リクエストやキープアライブが TCP の読み取りをまたいで分割されても、リレーが正しく扱えるかを検証する。
    // 前半: POST の本体（body）に "GET /session/.../events" という文字列が入っていても、
    //       Content-Length で本体と判定し、イベントストリームとして数えない（eventStreams() == 0）こと。
    // 後半: 本物の events リクエストをトークン途中で 3 分割して送り、
    //       (a) 上流に届いたリクエストの Host ヘッダーが Harness のポートに書き換わっている
    //       (b) イベント接続として 1 件数えられる
    //       (c) ": keep" + "alive\n\n" のように分割されたキープアライブも 1 件として数えられる
    // ことを確かめる。@Timeout(15) は、リレーがハングしたときにテストを 15 秒で失敗させる安全装置。
    @Test
    @Timeout(15)
    void framesRequestsAndKeepalivesSplitAcrossReads() throws Exception {
        // 【補足】ポート 0 を指定すると OS が空きポートを割り当てる。これが偽の Harness になる。
        // try-with-resources（Java の try (...) 構文）で、テスト終了時にソケットとリレーを確実に閉じる。
        try (ServerSocket harness = new ServerSocket(0, 50,
                InetAddress.getLoopbackAddress());
                HostedEventStreamRelay relay =
                        new HostedEventStreamRelay(harness.getLocalPort())) {
            String relayPort = Integer.toString(relay.port());
            String harnessHost = "Host: 127.0.0.1:" + harness.getLocalPort();

            // A body that names the events route is a body, not a stream.
            // 本体の中にイベントルートの名前があっても、それは本体であり、イベントストリームではない。
            String body = "GET /session/decoy/events HTTP/1.1\r\n";
            try (Socket client = connect(relay);
                    Socket upstream = harness.accept()) {
                send(client, "POST /session/demo/prompt HTTP/1.1\r\n"
                        + "Host: 127.0.0.1:" + relayPort + "\r\n"
                        + "Content-Length: " + body.length() + "\r\n\r\n");
                send(client, body);
                assertThat(receive(upstream, "\r\n\r\n" + body))
                        .contains(harnessHost + "\r\n");
                assertThat(relay.eventStreams()).isZero();
            }

            // The request line and the Host port each split mid-token.
            // リクエスト行と Host のポート番号の両方を、トークンの途中で区切る。
            try (Socket client = connect(relay);
                    Socket upstream = harness.accept()) {
                send(client, "GET /session/demo/");
                send(client, "events HTTP/1.1\r\nHost: 127.0.0.1:"
                        + relayPort.substring(0, 2));
                send(client, relayPort.substring(2) + "\r\n\r\n");
                assertThat(receive(upstream, "\r\n\r\n"))
                        .startsWith("GET /session/demo/events HTTP/1.1\r\n"
                                + harnessHost + "\r\n");
                assertThat(relay.eventStreams()).isEqualTo(1);

                // 【補足】Harness 側から SSE 応答を返す。1 個目のキープアライブを ": keep" と "alive\n\n" の
                // 2 回に分けて送り、読み取りをまたいでも 1 件として認識されるかを確かめる。
                send(upstream, "HTTP/1.1 200 OK\r\n\r\n: keep");
                send(upstream, "alive\n\n");
                send(upstream, ": keepalive\n\n");
                receive(client, ": keepalive\n\n: keepalive\n\n");
                await(() -> relay.keepalives().size() == 2);
                assertThat(relay.keepalives()).hasSize(2);
            }
            // 【補足】どちらのケースでも「境界を判定できないリクエスト」は発生していないはず。
            assertThat(relay.faults()).isEmpty();
        }
    }

    // 【補足】前のテストの逆パターン: 2 つのキープアライブが 1 回の読み取りにまとめて届いても、
    // 1 件ではなく 2 件として数えることを検証する（間隔の測定で取りこぼさないため）。
    @Test
    @Timeout(15)
    void countsEachKeepaliveOneReadCarries() throws Exception {
        try (ServerSocket harness = new ServerSocket(0, 50,
                InetAddress.getLoopbackAddress());
                HostedEventStreamRelay relay =
                        new HostedEventStreamRelay(harness.getLocalPort());
                Socket client = connect(relay);
                Socket upstream = harness.accept()) {
            send(client, "GET /session/demo/events HTTP/1.1\r\n"
                    + "Host: 127.0.0.1:" + relay.port() + "\r\n\r\n");
            receive(upstream, "\r\n\r\n");
            // One write, so both keepalives reach the relay in one read.
            // キープアライブを二つまとめて一度に書き、リレーにも一度の読み取りで届くようにする。
            send(upstream, "HTTP/1.1 200 OK\r\n\r\n"
                    + ": keepalive\n\n: keepalive\n\n");
            receive(client, ": keepalive\n\n: keepalive\n\n");
            await(() -> relay.keepalives().size() == 2);
            assertThat(relay.keepalives()).hasSize(2);
        }
    }

    // 【補足】Transfer-Encoding: chunked のリクエストは Content-Length が無く、リレーは本体の終わりを判定できない。
    // その場合リレーは faults() に理由を記録し、上流（Harness）へは 1 バイトも渡さずに接続をリセットすることを検証する。
    // 中途半端に転送すると、Harness 側で壊れたリクエストとして別の不具合に見えてしまうため。
    @Test
    @Timeout(15)
    void resetsARequestItCannotFrame() throws Exception {
        try (ServerSocket harness = new ServerSocket(0, 50,
                InetAddress.getLoopbackAddress());
                HostedEventStreamRelay relay =
                        new HostedEventStreamRelay(harness.getLocalPort());
                Socket client = connect(relay);
                Socket upstream = harness.accept()) {
            send(client, "POST /session/demo/prompt HTTP/1.1\r\n"
                    + "Transfer-Encoding: chunked\r\n\r\n4\r\nbody\r\n0\r\n\r\n");
            await(() -> !relay.faults().isEmpty());
            assertThat(relay.faults()).singleElement().asString()
                    .contains("Transfer-Encoding");
            // 【補足】上流から 1 バイト読む。-1（EOF）または IOException（接続リセット）なら、何も届いていない。
            int first;
            try {
                first = upstream.getInputStream().read();
            } catch (IOException reset) {
                first = -1;
            }
            assertThat(first).as("bytes that reached the Harness").isEqualTo(-1);
        }
    }

    // 【補足】以下はテスト用の小さなヘルパー。
    // connect: リレーのポートへ接続する Spring 側クライアントを作る（読み取りは 5 秒でタイムアウト）。
    private static Socket connect(HostedEventStreamRelay relay)
            throws IOException {
        Socket socket = new Socket(InetAddress.getLoopbackAddress(),
                relay.port());
        socket.setSoTimeout(5000);
        return socket;
    }

    // 【補足】send: 文字列を 1 回の書き込みで送る。setTcpNoDelay(true) で Nagle アルゴリズム
    // （小さなパケットをまとめて送る TCP の最適化）を無効にし、各送信が別々に相手へ届きやすくする。
    // ISO_8859_1 は 1 文字 = 1 バイトでそのまま変換されるため、HTTP の生バイトを扱うのに使っている。
    private static void send(Socket socket, String text) throws Exception {
        socket.setTcpNoDelay(true);
        OutputStream output = socket.getOutputStream();
        output.write(text.getBytes(StandardCharsets.ISO_8859_1));
        output.flush();
        // Long enough for the relay to read this piece on its own.
        // リレーがこの断片を単独で読み取れるだけの時間を置く。
        Thread.sleep(100);
    }

    // 【補足】receive: 受信データが end で終わるまで 1 バイトずつ読み、受け取った全体を返す。
    // 相手が接続を閉じた（read() が -1）場合はその時点までの内容を返す。
    private static String receive(Socket socket, String end)
            throws IOException {
        socket.setSoTimeout(5000);
        InputStream input = socket.getInputStream();
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        while (!bytes.toString(StandardCharsets.ISO_8859_1).endsWith(end)) {
            int value = input.read();
            if (value < 0) {
                break;
            }
            bytes.write(value);
        }
        return bytes.toString(StandardCharsets.ISO_8859_1);
    }

    // 【補足】await: 条件が true になるまで最大 5 秒、20ms 間隔でポーリングする。
    // リレーは別スレッドで動くため、カウンター更新を待ってからアサーションする必要がある。
    // タイムアウトしても例外は投げず、直後の assertThat が失敗内容を報告する。
    private static void await(BooleanSupplier condition)
            throws InterruptedException {
        long deadline = System.nanoTime() + 5_000_000_000L;
        while (!condition.getAsBoolean() && System.nanoTime() < deadline) {
            Thread.sleep(20);
        }
    }
}
