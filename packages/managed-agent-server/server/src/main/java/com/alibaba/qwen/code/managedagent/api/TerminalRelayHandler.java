package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import org.springframework.web.socket.BinaryMessage;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.SubProtocolCapable;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.AbstractWebSocketHandler;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;

/**
 * Relays a Managed Web Terminal between the browser and the Runtime worker.
 * The handshake has already admitted the caller and resolved a
 * terminal-capable READY binding; this handler opens the worker's terminal
 * upgrade with the binding's bearer/lease identity and forwards frames
 * verbatim in both directions. Terminal I/O is live, keystroke-volume data:
 * it is never journaled, exported or retained. Closing either side closes
 * the other.
 *
 * 日本語
 * ブラウザーと Runtime ワーカーの間で Managed Web Terminal を中継する。ハンドシェイクで
 * 呼び出し元を受理し、端末に対応する READY 状態の紐付けを解決済みである。このハンドラーは紐付けのベアラー認証情報と
 * リース識別情報でワーカー側の接続を端末にアップグレードし、双方向のフレームをそのまま転送する。端末の入出力は
 * 打鍵単位のライブデータであり、ジャーナルへの記録、エクスポート、保存は行わない。片側が閉じればもう片側も閉じる。
 */
public final class TerminalRelayHandler extends AbstractWebSocketHandler
        implements SubProtocolCapable {
    /** The non-secret marker the handshake selects; never the bearer ticket. （ハンドシェイクで選ぶ機密性のないマーカー。ベアラーチケットは使わない。） */
    private static final String WS_SUBPROTOCOL = "qwen-ws";
    private static final String WORKER_TERMINAL_PATH =
            "/internal/managed-runtime/v3/terminal";
    private static final String RELAY_ATTRIBUTE =
            TerminalRelayHandler.class.getName() + ".relay";
    private static final Duration CONNECT_TIMEOUT = Duration.ofSeconds(10);
    /**
     * The relay-owned non-retryable close code for irretrievable worker loss.
     * Kept in sync with NON_RETRYABLE_CLOSE_CODES in the Web Shell's
     * terminal-protocol.ts; the daemon's own terminal never sends 4003, so the
     * shared local panel is unaffected. Reserved wire codes (1005/1006/1015),
     * transport errors, attach failures and post-attach send failures map here
     * so the panel renders the terminal-lost notice instead of reconnecting
     * forever into a replacement worker's empty PTY. Note: Live Voice also uses
     * 4003 on its own disjoint routes (/live/web, /live/host); the terminal
     * panels never connect to those, so the overlap is benign.
     *
     * 日本語
     * 復旧不能なワーカー喪失を示す、中継側が定めた再試行不可の切断コード。Web Shell の
     * terminal-protocol.ts にある NON_RETRYABLE_CLOSE_CODES とそろえる。
     * デーモン自身の端末が 4003 を送ることはなく、共通のローカルパネルには影響しない。
     * 予約済みコード（1005/1006/1015）、転送エラー、接続開始時の失敗、接続後の送信失敗をここに対応付ける。
     * パネルは端末が失われたと表示し、代替ワーカーの空の PTY に繰り返し接続せずに済む。Live Voice も
     * 別経路（/live/web、/live/host）で 4003 を使うが、端末パネルはそこに接続しないため競合しない。
     */
    private static final int TERMINAL_LOST_CLOSE_CODE = 4003;

    /** The terminal's whole-message ceiling (8 MiB), shared by the container
     * buffer configuration and the relay's pending-byte accounting so the
     *
     * 日本語
     * 端末で扱うメッセージ全体の上限（8 MiB）。コンテナのバッファー設定と中継側の待機バイト数の集計が同じ値を使い、両者のずれを防ぐ。
     * two cannot drift apart. */
    public static final int MAX_TERMINAL_MESSAGE_BYTES = 8 * 1024 * 1024;

    private final HttpClient client;
    private final RuntimeBrokerOperations broker;

    public TerminalRelayHandler(RuntimeBrokerOperations broker) {
        this(broker, HttpClient.newBuilder().connectTimeout(CONNECT_TIMEOUT).build());
    }

    TerminalRelayHandler(RuntimeBrokerOperations broker, HttpClient client) {
        this.broker = broker;
        this.client = client;
    }

    @Override
    public List<String> getSubProtocols() {
        return List.of(WS_SUBPROTOCOL);
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) {
        RuntimeBindingRecord binding = (RuntimeBindingRecord) session.getAttributes()
                .get(TerminalRelayHandshakeInterceptor.BINDING_ATTRIBUTE);
        String sessionId = (String) session.getAttributes()
                .get(TerminalRelayHandshakeInterceptor.SESSION_ATTRIBUTE);
        String terminalId = (String) session.getAttributes()
                .get(TerminalRelayHandshakeInterceptor.TERMINAL_ATTRIBUTE);
        if (binding == null || sessionId == null || terminalId == null) {
            closeQuietly(session, CloseStatus.SERVER_ERROR);
            return;
        }
        RuntimeLease lease = binding.getLease();
        Relay relay = new Relay(session);
        session.getAttributes().put(RELAY_ATTRIBUTE, relay);
        URI workerUri = workerUri(lease.getEndpoint(), sessionId, terminalId);
        // Admit the durable hold before the worker terminal exists, so a close
        // racing the attach can never release the Runtime out from under it.
        //
        // 日本語
        // ワーカー側の端末を作る前に永続的な保持を確保する。接続開始と切断が競合しても、
        // 使用中の Runtime が解放されないようにするためである。
        try {
            broker.admitTerminalHold(sessionId, terminalId).whenComplete((admission, holdError) -> {
                if (holdError != null) {
                    relay.fail();
                    closeQuietly(session, CloseStatus.SERVER_ERROR);
                    return;
                }
                // The browser may have closed while admission was in flight; do
                // not open a worker terminal for a gone client, and discharge the
                // hold this attempt created so it never wedges. A reconnect's
                // reused hold (created=false) belongs to the live PTY and stays.
                //
                // 日本語
                // 受け付け中にブラウザーが閉じた可能性がある。
                // クライアントがいなくなったら端末を開かず、この試行で作った保持を
                // 解放して残さない。再接続時に再利用した保持（created=false）は
                // 稼働中の PTY のものなので維持する。
                if (!session.isOpen()) {
                    relay.fail();
                    if (admission.created()) {
                        broker.abandonTerminalHold(sessionId, terminalId,
                                admission.hold().getExecutionCallId());
                    }
                    closeQuietly(session, CloseStatus.SERVER_ERROR);
                    return;
                }
                openWorker(session, relay, lease, workerUri, sessionId, terminalId,
                        admission.created(), admission.hold().getExecutionCallId());
            });
        } catch (RuntimeException error) {
            // admit validates synchronously (requireOpen / requirePathSafe); a
            // throw here would otherwise escape the container callback after the
            // 101, leaving the browser leg an abrupt 1006 with no server close.
            //
            // 日本語
            // admit は requireOpen / requirePathSafe で
            // 同期的に検証する。ここで例外を処理しないと、101 の後にコンテナのコールバックから例外が漏れ、
            // サーバーからの切断通知なしにブラウザー側で突然 1006 になる。
            relay.fail();
            closeQuietly(session, CloseStatus.SERVER_ERROR);
        }
    }

    private void openWorker(WebSocketSession session, Relay relay,
            RuntimeLease lease, URI workerUri, String sessionId, String terminalId,
            boolean createdHold, String holdCallId) {
        try {
            client.newWebSocketBuilder()
                    .header("Authorization", "Bearer " + lease.getToken())
                    .header("Cache-Control", "no-store")
                    .header("X-Qwen-Managed-Lease-Id", lease.getLeaseId())
                    .header("X-Qwen-Managed-Lease-Epoch", Long.toString(lease.getEpoch()))
                    .connectTimeout(CONNECT_TIMEOUT)
                    .buildAsync(workerUri, relay)
                    .whenComplete((worker, error) -> {
                        if (error != null) {
                            relay.fail();
                            abandonHold(sessionId, terminalId, createdHold, holdCallId);
                            closeQuietly(session, new CloseStatus(TERMINAL_LOST_CLOSE_CODE));
                            return;
                        }
                        // A reused hold only protects a live PTY once this
                        // attach's worker terminal actually connected. Record
                        // that so a failed concurrent attach spares the hold;
                        // a reuse that never connects must leave it
                        // dischargeable (D9-1). Best-effort: the drain backstops.
                        //
                        // 日本語
                        // 再利用した保持が稼働中の PTY を保護するのは、
                        // 今回の接続でワーカー側の端末に実際につながった後である。
                        // その時点を記録し、並行する接続試行が失敗しても保持を解放しない。
                        // 一度も接続できなかった場合は解放できる状態を保つ（D9-1）。
                        // この記録が失敗した場合はドレイン処理で回収する。
                        if (!createdHold) {
                            try {
                                broker.markTerminalPtyEstablished(sessionId, terminalId);
                            } catch (RuntimeException ignored) {
                                // The drain remains the backstop.
                                //
                                // 日本語
                                // 最終的な回収はドレイン処理が引き受ける。
                            }
                        }
                    });
        } catch (RuntimeException error) {
            relay.fail();
            abandonHold(sessionId, terminalId, createdHold, holdCallId);
            closeQuietly(session, new CloseStatus(TERMINAL_LOST_CLOSE_CODE));
        }
    }

    /** A failed attach may only discharge the hold this attempt newly admitted.
     * A reconnect reuses a live PTY's hold, so a transient failed reconnect must
     * retain it; the broker additionally settles only the named hold. Best-effort:
     *
     * 日本語
     * 接続開始に失敗した試行が解放できるのは、その試行で新規に確保した保持だけである。再接続は稼働中の
     * PTY の保持を再利用するため、一時的に接続に失敗しても保持を残す。Broker も指定した保持だけを
     * 確定する。ここでの解放に失敗したらドレイン処理に委ね、アップグレードが拒否された元のエラーを隠さない。
     * a failure here leaves the hold to the drain, never masks the refused upgrade. */
    private void abandonHold(String sessionId, String terminalId,
            boolean createdHold, String holdCallId) {
        if (!createdHold) {
            return;
        }
        try {
            broker.abandonTerminalHold(sessionId, terminalId, holdCallId)
                    .whenComplete((ignored, error) -> {
                        // The drain remains the backstop if this cannot settle.
                        //
                        // 日本語
                        // ここで確定できなければ、最終的な回収をドレイン処理に委ねる。
                    });
        } catch (RuntimeException ignored) {
            // The drain remains the backstop.
            //
            // 日本語
            // 最終的な回収はドレイン処理が引き受ける。
        }
    }

    private static URI workerUri(URI endpoint, String sessionId, String terminalId) {
        String scheme = "https".equalsIgnoreCase(endpoint.getScheme()) ? "wss" : "ws";
        String query = "terminalId=" + encode(terminalId)
                + "&cwd=" + encode(sessionId) + "&replay=1";
        return URI.create(scheme + "://" + endpoint.getRawAuthority()
                + WORKER_TERMINAL_PATH + "?" + query);
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }

    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message) {
        Relay relay = relay(session);
        if (relay != null) {
            relay.toWorkerText(message.getPayload());
        }
    }

    @Override
    protected void handleBinaryMessage(WebSocketSession session, BinaryMessage message) {
        Relay relay = relay(session);
        if (relay != null) {
            relay.toWorkerBinary(message.getPayload());
        }
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
        Relay relay = relay(session);
        if (relay != null) {
            relay.fail();
            relay.closeWorker();
        }
    }

    @Override
    public void handleTransportError(WebSocketSession session, Throwable exception) {
        Relay relay = relay(session);
        if (relay != null) {
            relay.fail();
        }
        closeQuietly(session, CloseStatus.SERVER_ERROR);
    }

    private static Relay relay(WebSocketSession session) {
        return (Relay) session.getAttributes().get(RELAY_ATTRIBUTE);
    }

    /** Maps a worker close code to the browser leg. Reserved codes that RFC
     * 6455 forbids on the wire (the JDK client reports them when the worker dies
     * without a Close frame) become the relay-owned terminal-lost code; genuine
     *
     * 日本語
     * ワーカーの切断コードをブラウザー側のコードに変換する。RFC 6455 が通信上の送信を
     * 禁じる予約済みコード（Close フレームなしにワーカーが停止すると JDK クライアントが
     * 報告する）は、中継側の端末喪失コードに変換する。接続相手が実際に送ったコードはそのまま転送する。
     * peer codes pass through verbatim. */
    private static CloseStatus browserCloseFor(int workerCode) {
        if (workerCode == 1005 || workerCode == 1006 || workerCode == 1015) {
            return new CloseStatus(TERMINAL_LOST_CLOSE_CODE);
        }
        return new CloseStatus(workerCode);
    }

    private static void closeQuietly(WebSocketSession session, CloseStatus status) {
        try {
            if (session.isOpen()) {
                session.close(status);
            }
        } catch (Exception ignored) {
            // The browser side is already gone.
            //
            // 日本語
            // ブラウザー側はすでに切断されている。
        }
    }

    /** One browser connection's pipe to its worker terminal. （ブラウザーの 1 接続と対応するワーカー端末をつなぐ経路。） */
    private static final class Relay implements WebSocket.Listener {
        /** Mirrors the worker's 8 MiB socket backpressure ceiling. （ワーカーのソケットでバックプレッシャーをかける 8 MiB の上限とそろえる。） */
        private static final long MAX_PENDING_BYTES = MAX_TERMINAL_MESSAGE_BYTES;
        /** The byte ceiling alone lets tiny frames amplify heap ~124x per
         * queued entry; bound the entry count too so the pre-attach queue
         *
         * 日本語
         * 小さいフレームでは、待機エントリのヒープ使用量がデータの約 124 倍になり得る。接続前のキューは
         * バイト数だけでなく件数も制限し、1 バイトのフレームが多数届いてもメモリを使い切らないようにする。
         * cannot exhaust memory under a flood of 1-byte frames. */
        private static final int MAX_PENDING_ENTRIES = 8192;
        private final WebSocketSession browser;
        private final AtomicReference<WebSocket> worker = new AtomicReference<>();
        private final AtomicLong pendingBytes =
                new AtomicLong();
        // The byte ceiling alone lets a flood of 1-byte frames pile up ~124x
        // their bytes in chained-send entries once the worker is attached;
        // bound the live chain's entry count too, not just the pre-attach list.
        //
        // 日本語
        // ワーカー接続後も、1 バイトのフレームの送信が多数連なると、
        // 待機エントリのメモリ使用量はデータの約 124 倍になり得る。
        // 接続前のリストと同様に、接続中の送信チェーンにもバイト数と件数の両方の上限を設ける。
        private final AtomicInteger chainedEntries =
                new AtomicInteger();
        // The JDK listener may deliver one worker message across several
        // callbacks; reassemble to the message boundary before the browser
        // decodes it, or a multibyte character split across callbacks corrupts.
        //
        // 日本語
        // JDK のリスナーはワーカーのメッセージ 1 件を複数回のコールバックで
        // 渡すことがある。途中で分割されたマルチバイト文字を壊さないよう、
        // ブラウザーがデコードする前にメッセージの境界まで組み立て直す。
        private final ByteArrayOutputStream binaryBuffer =
                new ByteArrayOutputStream();
        private final StringBuilder textBuffer = new StringBuilder();
        // JDK sends are asynchronous and reject a second send while one is
        // pending; chain them so backpressured input queues instead of closing.
        //
        // 日本語
        // JDK の送信は非同期で、前の送信が完了するまで次の送信は受け付けない。
        // 送信を順につなぎ、バックプレッシャーがかかった入力は接続を閉じずに順番を待つ。
        private final Object sendLock = new Object();
        private CompletionStage<WebSocket> sendTail =
                CompletableFuture.completedFuture(null);
        // The browser socket is open on 101 before the worker upgrade completes
        // (hold admission + handshake). Frames sent in that window — the initial
        // resize and early keystrokes — must queue, not be silently dropped.
        //
        // 日本語
        // ブラウザー側のソケットは 101 で開くが、この時点ではワーカー側の
        // アップグレード（保持の確保とハンドシェイク）はまだ終わっていない。
        // この間に送られた最初のリサイズや打鍵のフレームも失わないよう、キューに入れる。
        private final List<PendingSend> preAttach = new ArrayList<>();
        private volatile boolean failed;

        private record PendingSend(
                Function<WebSocket, CompletionStage<WebSocket>> op,
                int bytes) {
        }

        Relay(WebSocketSession browser) {
            this.browser = browser;
        }

        @Override
        public void onOpen(WebSocket webSocket) {
            // The liveness test and the registration must share one critical
            // section with closeWorker(): a browser close landing between the
            // test and the store would otherwise pin a worker socket that
            // nothing ever closes.
            //
            // 日本語
            // 生存確認と登録は closeWorker() と
            // 同じクリティカルセクションで行う。
            // 確認と格納の間にブラウザーが閉じると、
            // 誰も閉じられないワーカーソケットが保持されるためである。
            synchronized (sendLock) {
                // The browser may have closed while the worker upgrade was in
                // flight; do not pin a worker terminal to a dead browser.
                //
                // 日本語
                // ワーカー側のアップグレード中にブラウザーが閉じた可能性がある。
                // 切断済みのブラウザーにワーカー端末を紐付けない。
                if (failed || !browser.isOpen()) {
                    // The worker just opened, so it is alive: drain the frames
                    // the browser already delivered — notably a release sent
                    // just before its close — before closing the worker leg,
                    // or the PTY and its durable hold leak. chainSend skips
                    // when failed, so chain the accepted ops directly here.
                    //
                    // 日本語
                    // ワーカーは開いた直後で、まだ動作している。ワーカー側を閉じる前に、
                    // ブラウザーから受理済みのフレーム、特に切断直前の
                    // 解放フレームを処理する。これを省くと PTY とその
                    // 永続的な保持が残る。chainSend は失敗状態では
                    // 送信を省略するため、ここでは受理済みの操作を直接つなぐ。
                    long flushedBytes = 0;
                    CompletionStage<WebSocket> tail =
                            CompletableFuture.completedFuture(webSocket);
                    for (PendingSend pending : preAttach) {
                        flushedBytes += pending.bytes();
                        tail = tail.thenCompose(pending.op());
                    }
                    preAttach.clear();
                    final long accounted = flushedBytes;
                    tail.whenComplete((ignored, error) -> {
                        pendingBytes.addAndGet(-accounted);
                        try {
                            webSocket.sendClose(WebSocket.NORMAL_CLOSURE, "");
                        } catch (RuntimeException ignoredClose) {
                            // The worker leg is already gone.
                            //
                            // 日本語
                            // ワーカー側はすでに切断されている。
                        }
                    });
                    return;
                }
                worker.set(webSocket);
                for (PendingSend pending : preAttach) {
                    chainSend(webSocket, pending.op(), pending.bytes());
                }
                preAttach.clear();
            }
            webSocket.request(1);
        }

        @Override
        public CompletionStage<?> onText(WebSocket webSocket, CharSequence data,
                boolean last) {
            textBuffer.append(data);
            if (textBuffer.length() > MAX_PENDING_BYTES) {
                fail();
                closeWorker();
                closeQuietly(browser, CloseStatus.TOO_BIG_TO_PROCESS);
                return null;
            }
            if (last) {
                String message = textBuffer.toString();
                textBuffer.setLength(0);
                sendToBrowser(new TextMessage(message));
            }
            webSocket.request(1);
            return null;
        }

        @Override
        public CompletionStage<?> onBinary(WebSocket webSocket, ByteBuffer data,
                boolean last) {
            byte[] chunk = new byte[data.remaining()];
            data.get(chunk);
            binaryBuffer.writeBytes(chunk);
            if (binaryBuffer.size() > MAX_PENDING_BYTES) {
                fail();
                closeWorker();
                closeQuietly(browser, CloseStatus.TOO_BIG_TO_PROCESS);
                return null;
            }
            if (last) {
                byte[] message = binaryBuffer.toByteArray();
                binaryBuffer.reset();
                sendToBrowser(new BinaryMessage(message));
            }
            webSocket.request(1);
            return null;
        }

        @Override
        public CompletionStage<?> onClose(WebSocket webSocket, int statusCode,
                String reason) {
            // Forward genuine peer close codes: the panel's non-retryable policy
            // keys on them (e.g. 4001 fatal failure). Rewriting every close to
            // 1000 would make a fatally failed terminal reconnect forever. But
            // the reserved codes the JDK client reports when the worker dies
            // without a Close frame (1005/1006/1015) must map to the relay-owned
            // terminal-lost code, or the panel would retry forever.
            //
            // 日本語
            // 相手が送った正規の切断コードは転送する。パネルはこの値から再試行で
            // きないエラー（例：致命的な障害を示す 4001）を判定する。
            // すべてを 1000 に書き換えると復旧不能な端末にも再接続を繰り返す。
            // 一方、Close フレームなしにワーカーが終了したときに JDK
            // クライアントが報告する予約済みコード（1005/1006/1015）は、
            // 無限に再試行しないよう、中継側の端末喪失コードに変換する。
            fail();
            closeQuietly(browser, browserCloseFor(statusCode));
            return null;
        }

        @Override
        public void onError(WebSocket webSocket, Throwable error) {
            fail();
            closeQuietly(browser, new CloseStatus(TERMINAL_LOST_CLOSE_CODE));
        }

        void toWorkerText(String payload) {
            send(webSocket -> webSocket.sendText(payload, true),
                    payload.getBytes(StandardCharsets.UTF_8).length);
        }

        void toWorkerBinary(ByteBuffer payload) {
            int bytes = payload.remaining();
            // The container owns the incoming buffer and may reuse it once
            // handleBinaryMessage returns; a queued (pre-attach or chained)
            // send runs later, so snapshot the bytes now.
            //
            // 日本語
            // 受信バッファーはコンテナが所有し、handleBinaryMessage
            // から戻ると再利用され得る。接続前に待機する送信も、
            // 先行送信に続く送信も実行は後になるため、ここでバイト列をコピーしておく。
            byte[] copy = new byte[bytes];
            payload.get(copy);
            ByteBuffer owned = ByteBuffer.wrap(copy);
            send(webSocket -> webSocket.sendBinary(owned, true), bytes);
        }

        /** Bounds the browser-to-worker queue at the worker's ceiling and
         * serializes the asynchronous JDK sends, which reject a second send
         * while one is pending; queued input waits its turn instead of closing
         *
         * 日本語
         * ブラウザーからワーカーへのキューをワーカーの上限内に抑え、JDK の非同期送信を直列化する。
         * 先行する送信が未完了だと JDK は次の送信を拒否するため、待機中の入力は接続を切らずに順番を待つ。
         * the connection. */
        private void send(Function<WebSocket,
                CompletionStage<WebSocket>> op, int bytes) {
            synchronized (sendLock) {
                if (failed) {
                    return;
                }
                if (pendingBytes.addAndGet(bytes) > MAX_PENDING_BYTES) {
                    pendingBytes.addAndGet(-bytes);
                    fail();
                    closeWorker();
                    closeQuietly(browser, CloseStatus.TOO_BIG_TO_PROCESS);
                    return;
                }
                WebSocket webSocket = worker.get();
                if (webSocket == null) {
                    // The worker upgrade is still in flight; hold the frame
                    // (already accounted) until onOpen flushes the queue.
                    //
                    // 日本語
                    // ワーカー側のアップグレードが進行中である。
                    // 計上済みのフレームを保持し、onOpen でキューを送信する。
                    if (preAttach.size() >= MAX_PENDING_ENTRIES) {
                        pendingBytes.addAndGet(-bytes);
                        fail();
                        closeWorker();
                        closeQuietly(browser, CloseStatus.TOO_BIG_TO_PROCESS);
                        return;
                    }
                    preAttach.add(new PendingSend(op, bytes));
                    return;
                }
                chainSend(webSocket, op, bytes);
            }
        }

        /** Chains one already-accounted send onto the pending tail; the caller
         *
         * 日本語
         * 計上済みの送信 1 件を待機中のチェーンの末尾につなぐ。呼び出し側は {@code sendLock} を保持している。
         * holds {@code sendLock}. */
        private void chainSend(WebSocket webSocket,
                Function<WebSocket, CompletionStage<WebSocket>> op,
                int bytes) {
            if (failed) {
                return;
            }
            if (chainedEntries.incrementAndGet() > MAX_PENDING_ENTRIES) {
                chainedEntries.decrementAndGet();
                pendingBytes.addAndGet(-bytes);
                fail();
                closeWorker();
                closeQuietly(browser, CloseStatus.TOO_BIG_TO_PROCESS);
                return;
            }
            sendTail = sendTail.thenCompose(ignored -> {
                if (failed) {
                    return CompletableFuture.completedFuture(webSocket);
                }
                return op.apply(webSocket);
            }).whenComplete((ignored, error) -> {
                chainedEntries.decrementAndGet();
                pendingBytes.addAndGet(-bytes);
                if (error != null) {
                    fail();
                    // The worker is already attached and a send to it failed:
                    // the worker is gone. Close with the terminal-lost code so
                    // the panel ends instead of reconnecting into a replacement
                    // worker's empty PTY.
                    //
                    // 日本語
                    // すでに接続していたワーカーへの送信に失敗したため、
                    // ワーカーは失われたと判断する。
                    // 代替ワーカーの空の PTY に再接続しないよう、
                    // 端末喪失コードで閉じてパネルを終了させる。
                    closeQuietly(browser, new CloseStatus(TERMINAL_LOST_CLOSE_CODE));
                }
            });
        }

        private void sendToBrowser(WebSocketMessage<?> message) {
            try {
                synchronized (browser) {
                    if (browser.isOpen()) {
                        browser.sendMessage(message);
                    }
                }
            } catch (Exception error) {
                fail();
                closeWorker();
            }
        }

        void fail() {
            failed = true;
        }

        void closeWorker() {
            // Same monitor as onOpen's registration so a close can never slip
            // between the liveness test and the store (reentrant: send() already
            // holds sendLock when it calls this).
            //
            // 日本語
            // onOpen での登録と同じモニターを使い、生存確認と格納の
            // 間に切断が入らないようにする。send() は
            // sendLock を保持してここを呼ぶため、ロックは再入可能である。
            synchronized (sendLock) {
                WebSocket webSocket = worker.get();
                if (webSocket != null) {
                    webSocket.sendClose(WebSocket.NORMAL_CLOSURE, "");
                }
            }
        }
    }
}
