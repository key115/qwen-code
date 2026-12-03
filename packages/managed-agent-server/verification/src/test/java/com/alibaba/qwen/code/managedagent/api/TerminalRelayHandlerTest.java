package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.TerminalHoldAdmission;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.web.socket.BinaryMessage;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.WebSocketMessage;
import org.springframework.web.socket.WebSocketSession;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: api/TerminalRelayHandler（Web ターミナルの WebSocket 中継ハンドラー）のテスト。
// TerminalRelayHandler はブラウザー側 WebSocket（Spring の WebSocketSession）と、Runtime ワーカー側 WebSocket
// （JDK の java.net.http.WebSocket）の間でフレームを双方向にそのまま中継する。接続時の流れは:
//   1. ハンドシェイク（TerminalRelayHandshakeInterceptor）がセッション属性に紐付け・セッション ID・端末 ID を格納
//   2. afterConnectionEstablished() で broker.admitTerminalHold() により端末の「保持（hold）」を確保
//      （Runtime が端末使用中に解放されないようにする永続的な記録）
//   3. HttpClient でワーカーの /internal/managed-runtime/v3/terminal に WebSocket 接続し、以後フレームを中継
// テストでは broker（RuntimeBrokerOperations）・HttpClient・WebSocket をすべて Mockito の mock にし、
// 順序、失敗時の hold の扱い、クローズコードの変換、フレームの分割/キューイング/上限、並行クローズの競合を検証する。
/**
 * The relay admits the terminal's durable hold before it opens the worker
 * terminal, and refuses the browser connection when the hold cannot be
 * admitted — a close racing the attach can never release the Runtime out
 * from under a terminal that is about to exist.
 *
 * リレーはワーカー端末を開く前に端末の永続的な保持を確保し、確保できなければブラウザーとの接続を
 * 拒否する。接続処理とクローズが競合しても、作成直前の端末が必要とする Runtime を解放してはいけ
 * ない。
 */
class TerminalRelayHandlerTest {
    // 【補足】READY 状態の Runtime 紐付け（binding）を作る。リースにはワーカーの URL・Bearer トークン・リース ID・エポック 7 を持たせる。
    private static RuntimeBindingRecord binding() {
        RuntimeScope scope = new RuntimeScope("tenant", "workspace", "1",
                "/workspace", "capability", "session");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope,
                "iso", "static", null);
        RuntimeLease lease = new RuntimeLease("runtime-1",
                URI.create("http://127.0.0.1:43190"), "token", "lease-1", 7);
        // 【補足】上の行の "http://..." はコメントではなく文字列リテラル（ワーカーのエンドポイント URL）。
        return new RuntimeBindingRecord("binding-1", request, 1,
                RuntimeBindingRecord.State.READY, lease, false, null, null, 0, 1,
                Instant.now(), Instant.now());
    }

    // 【補足】ハンドシェイク済みのブラウザー側セッションを mock で作る。属性に紐付け・セッション ID・端末 ID を入れ、isOpen() は true。
    private static WebSocketSession session() {
        WebSocketSession session = mock(WebSocketSession.class);
        Map<String, Object> attributes = new HashMap<>();
        attributes.put(TerminalRelayHandshakeInterceptor.BINDING_ATTRIBUTE, binding());
        attributes.put(TerminalRelayHandshakeInterceptor.SESSION_ATTRIBUTE, "session-a");
        attributes.put(TerminalRelayHandshakeInterceptor.TERMINAL_ATTRIBUTE, "term-1");
        when(session.getAttributes()).thenReturn(attributes);
        when(session.isOpen()).thenReturn(true);
        return session;
    }

    // 【補足】hold の確保（admitTerminalHold）が、ワーカーへの WebSocket 生成（newWebSocketBuilder）より先に行われることを
    // Mockito の InOrder で検証する。WebSocket.Builder はメソッドチェーンなので、header()/connectTimeout() は自分自身を返すようスタブする。
    @Test
    void admitsTheHoldBeforeOpeningTheWorkerTerminal() {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        HttpClient client = mock(HttpClient.class);
        WebSocket.Builder builder = mock(WebSocket.Builder.class);
        when(client.newWebSocketBuilder()).thenReturn(builder);
        when(builder.header(anyString(), anyString())).thenReturn(builder);
        when(builder.connectTimeout(any())).thenReturn(builder);
        when(builder.buildAsync(any(URI.class), any(WebSocket.Listener.class)))
                .thenReturn(CompletableFuture.completedFuture(mock(WebSocket.class)));
        when(broker.admitTerminalHold("session-a", "term-1"))
                .thenReturn(CompletableFuture.completedFuture(
                        new TerminalHoldAdmission(hold("terminal-attach:term-1:process"), true)));
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);

        handler.afterConnectionEstablished(session());

        // The hold must be admitted BEFORE the worker upgrade opens: a close
        // racing the attach must never release the Runtime under a terminal
        // that is about to exist. InOrder is what catches a reorder.
        // ワーカーのアップグレードを開くより先に保持を確保する。接続とクローズが並行しても、作成直前の
        // 端末が必要とする Runtime を解放しないようにするためである。順序の入れ替わりを検出するのは
        // InOrder である。
        org.mockito.InOrder order = org.mockito.Mockito.inOrder(broker, client);
        order.verify(broker).admitTerminalHold("session-a", "term-1");
        order.verify(client).newWebSocketBuilder();
    }

    // 【補足】hold 確保の非同期処理（未完了の CompletableFuture）中にブラウザーが閉じた場合、完了後に
    // 今回作成した hold を abandonTerminalHold() で解放し、ワーカーには接続しないことを検証する。
    @Test
    void browserGoneDuringAdmissionAbandonsTheCreatedHoldWithoutOpeningAWorker() {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        HttpClient client = mock(HttpClient.class);
        CompletableFuture<TerminalHoldAdmission> admission = new CompletableFuture<>();
        when(broker.admitTerminalHold("session-a", "term-1")).thenReturn(admission);
        when(broker.abandonTerminalHold(eq("session-a"), eq("term-1"), anyString()))
                .thenReturn(CompletableFuture.completedFuture(null));
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);
        WebSocketSession session = session();
        // The browser closes while admission is still in flight.
        // 受け入れ処理の完了前にブラウザーが閉じる。
        when(session.isOpen()).thenReturn(false);

        handler.afterConnectionEstablished(session);
        admission.complete(new TerminalHoldAdmission(
                hold("terminal-attach:term-1:process"), true));

        // The hold this attempt created must be discharged, and no worker
        // terminal may be opened for a client that no longer exists.
        // この試行が作成した保持は解放し、すでにいなくなったクライアントのためにワーカー端末を開かない。
        verify(broker).abandonTerminalHold(eq("session-a"), eq("term-1"),
                eq("terminal-attach:term-1:process"));
        verify(client, never()).newWebSocketBuilder();
    }

    // 【補足】ワーカー接続時に Authorization・リース ID・リースエポックのヘッダーが付き、接続先のパスとクエリ
    // （terminalId、cwd、replay=1）が正しいことを、ArgumentCaptor で URI を捕まえて検証する。
    @Test
    void presentsTheLeaseIdentityAndTerminalTargetOnTheWorkerUpgrade() throws Exception {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        HttpClient client = mock(HttpClient.class);
        WebSocket.Builder builder = mock(WebSocket.Builder.class);
        when(client.newWebSocketBuilder()).thenReturn(builder);
        when(builder.header(anyString(), anyString())).thenReturn(builder);
        when(builder.connectTimeout(any())).thenReturn(builder);
        when(builder.buildAsync(any(URI.class), any(WebSocket.Listener.class)))
                .thenReturn(CompletableFuture.completedFuture(mock(WebSocket.class)));
        when(broker.admitTerminalHold("session-a", "term-1"))
                .thenReturn(CompletableFuture.completedFuture(
                        new TerminalHoldAdmission(hold("terminal-attach:term-1:process"), true)));
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);

        handler.afterConnectionEstablished(session());

        // The worker upgrade must carry the binding's bearer and lease identity
        // and name this terminal and Session, or the worker refuses the attach
        // (or wires a superseded lease epoch's PTY).
        // ワーカーのアップグレードには、バインディングの Bearer トークンとリースの識別情報を付け、
        // この端末と Session を特定する。これらが正しくないとワーカーが接続を拒否するか、古いリースの
        // エポックに属する PTY を接続してしまう。
        verify(builder).header("Authorization", "Bearer token");
        verify(builder).header("X-Qwen-Managed-Lease-Id", "lease-1");
        verify(builder).header("X-Qwen-Managed-Lease-Epoch", "7");
        ArgumentCaptor<URI> uri = ArgumentCaptor.forClass(URI.class);
        verify(builder).buildAsync(uri.capture(), any(WebSocket.Listener.class));
        assertThat(uri.getValue().getPath())
                .isEqualTo("/internal/managed-runtime/v3/terminal");
        assertThat(uri.getValue().getQuery())
                .isEqualTo("terminalId=term-1&cwd=session-a&replay=1");
    }

    // 【補足】新規作成した hold（created=true）でワーカー接続が失敗した場合、その hold を解放し、
    // ブラウザーを 4003（端末喪失・再試行不可）で閉じることを検証する。
    @Test
    void failedFreshAttachAbandonsOnlyTheHoldItCreated() throws Exception {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        HttpClient client = mock(HttpClient.class);
        WebSocket.Builder builder = mock(WebSocket.Builder.class);
        when(client.newWebSocketBuilder()).thenReturn(builder);
        when(builder.header(anyString(), anyString())).thenReturn(builder);
        when(builder.connectTimeout(any())).thenReturn(builder);
        when(builder.buildAsync(any(URI.class), any(WebSocket.Listener.class)))
                .thenReturn(CompletableFuture.failedFuture(
                        new IllegalStateException("worker refused")));
        when(broker.admitTerminalHold("session-a", "term-1"))
                .thenReturn(CompletableFuture.completedFuture(
                        new TerminalHoldAdmission(hold("terminal-attach:term-1:process"), true)));
        when(broker.abandonTerminalHold(anyString(), anyString(), anyString()))
                .thenReturn(CompletableFuture.completedFuture(null));
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);
        WebSocketSession session = session();

        handler.afterConnectionEstablished(session);

        verify(broker).abandonTerminalHold(
                "session-a", "term-1", "terminal-attach:term-1:process");
        // Worker loss is terminal: the relay maps it to the non-retryable
        // terminal-lost code (4003, in the Web Shell NON_RETRYABLE_CLOSE_CODES)
        // so the panel renders the lost notice instead of reconnecting forever.
        // ワーカーの喪失は終端状態である。リレーは再試行不可の端末喪失コード 4003（Web Shell の
        // NON_RETRYABLE_CLOSE_CODES に含まれる）へ変換する。これでパネルは再接続を繰り返さず、端末の喪失
        // を表示する。
        verify(session).close(new CloseStatus(4003));
    }

    // 【補足】既存 hold の再利用（created=false）で接続が失敗した場合は hold を解放しない（稼働中の PTY を守る）ことを検証する。
    @Test
    void failedReconnectRetainsTheReusedLiveHold() throws Exception {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        HttpClient client = mock(HttpClient.class);
        WebSocket.Builder builder = mock(WebSocket.Builder.class);
        when(client.newWebSocketBuilder()).thenReturn(builder);
        when(builder.header(anyString(), anyString())).thenReturn(builder);
        when(builder.connectTimeout(any())).thenReturn(builder);
        when(builder.buildAsync(any(URI.class), any(WebSocket.Listener.class)))
                .thenReturn(CompletableFuture.failedFuture(
                        new IllegalStateException("transient reconnect failure")));
        // A reconnect reuses a live PTY's hold (created=false): the failed
        // attempt must not discharge the hold that still protects that PTY.
        // 再接続では稼働中の PTY の保持を再利用する（created=false）。再接続の失敗で、その PTY
        // を保護し続けている保持を解放してはいけない。
        when(broker.admitTerminalHold("session-a", "term-1"))
                .thenReturn(CompletableFuture.completedFuture(
                        new TerminalHoldAdmission(hold("terminal-attach:term-1:process"), false)));
        when(broker.abandonTerminalHold(anyString(), anyString(), anyString()))
                .thenReturn(CompletableFuture.completedFuture(null));
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);
        WebSocketSession session = session();

        handler.afterConnectionEstablished(session);

        verify(broker, never()).abandonTerminalHold(anyString(), anyString(), anyString());
        verify(session).close(new CloseStatus(4003));
    }

    // 【補足】再利用した hold で接続が成功したら markTerminalPtyEstablished() で PTY 確立を記録することを検証する。
    @Test
    void successfulReconnectMarksTheReusedHoldPtyEstablished() throws Exception {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        HttpClient client = mock(HttpClient.class);
        WebSocket.Builder builder = mock(WebSocket.Builder.class);
        when(client.newWebSocketBuilder()).thenReturn(builder);
        when(builder.header(anyString(), anyString())).thenReturn(builder);
        when(builder.connectTimeout(any())).thenReturn(builder);
        WebSocket worker = mock(WebSocket.class);
        when(builder.buildAsync(any(URI.class), any(WebSocket.Listener.class)))
                .thenReturn(CompletableFuture.completedFuture(worker));
        // A reconnect reuses the hold (created=false) and its worker terminal
        // connects: the relay must record the established PTY so a failed
        // concurrent attach spares the hold. A reuse that never connects must
        // NOT mark it, or a double failed attach wedges the hold (D9-1).
        // 再接続が保持を再利用し（created=false）、ワーカー端末との接続が成功したら、リレーは PTY
        // の確立を記録する。同時に別の接続が失敗しても保持を残すためである。実際には一度も接続できなかっ
        // た再利用には印を付けない。そうしないと、二つとも失敗した場合に保持を解除できない（D9-1）。
        when(broker.admitTerminalHold("session-a", "term-1"))
                .thenReturn(CompletableFuture.completedFuture(
                        new TerminalHoldAdmission(hold("terminal-attach:term-1:process"), false)));
        when(broker.markTerminalPtyEstablished("session-a", "term-1"))
                .thenReturn(CompletableFuture.completedFuture(null));
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);
        WebSocketSession session = session();

        handler.afterConnectionEstablished(session);

        verify(broker).markTerminalPtyEstablished("session-a", "term-1");
        verify(broker, never()).abandonTerminalHold(anyString(), anyString(), anyString());
    }

    // 【補足】hold の実体はツール実行記録（ToolExecutionRecord、状態 PREPARED）として表現される。そのテスト用インスタンスを作る。
    private static ToolExecutionRecord hold(String executionCallId) {
        // A real record: getExecutionCallId is final and cannot be stubbed.
        // 実際のレコードを使う。getExecutionCallId は final でスタブに置き換えられない。
        return new ToolExecutionRecord(executionCallId, "idem-1", "binding-1", 1,
                "session-a", "terminal-term-1", "turn-1", "tool-1", "digest-1",
                Map.of("sessionId", "terminal-term-1", "promptId", "turn-1",
                        "callId", "tool-1", "argsDigest", "digest-1"),
                ToolExecutionRecord.State.PREPARED, null, null, 0, false,
                null, null, 0, 1, null);
    }

    // 【補足】hold の確保が非同期に失敗したら、ワーカーに接続せずブラウザーを SERVER_ERROR で閉じることを検証する。
    @Test
    void holdAdmissionFailureClosesTheBrowserWithoutOpeningTheWorker() throws Exception {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        HttpClient client = mock(HttpClient.class);
        when(broker.admitTerminalHold("session-a", "term-1"))
                .thenReturn(CompletableFuture.failedFuture(
                        new IllegalStateException("runtime unavailable")));
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);
        WebSocketSession session = session();

        handler.afterConnectionEstablished(session);

        verify(broker).admitTerminalHold("session-a", "term-1");
        verify(client, never()).newWebSocketBuilder();
        verify(session).close(CloseStatus.SERVER_ERROR);
    }

    // 【補足】hold の確保が（Future を返す前に）同期的に例外を投げても、例外を外へ漏らさずブラウザーを SERVER_ERROR で閉じることを検証する。
    @Test
    void synchronousAdmissionThrowIsContainedAndClosesTheBrowser() throws Exception {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        HttpClient client = mock(HttpClient.class);
        // admit validates synchronously (requireOpen / requirePathSafe); a
        // throw here must not escape the container callback after the 101,
        // which would leave the browser leg an abrupt 1006 with no close.
        // admit は requireOpen と requirePathSafe を同期的に検証する。ここで発生した例外を 101
        // の後でコンテナのコールバックの外に漏らしてはいけない。そうするとブラウザー側にはクローズ処理の
        // ない異常切断 1006 が見える。
        when(broker.admitTerminalHold("session-a", "term-1"))
                .thenThrow(new IllegalStateException("runtime unavailable"));
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);
        WebSocketSession session = session();

        handler.afterConnectionEstablished(session);

        verify(client, never()).newWebSocketBuilder();
        verify(session).close(CloseStatus.SERVER_ERROR);
    }

    // 【補足】ワーカーから分割（fragment）されて届いたバイナリメッセージを、1 つに結合してからブラウザーへ送ることを検証する。
    // 具体例: "终端€" の UTF-8 バイト列を 4 バイト目で分割すると、マルチバイト文字の途中で切れる。
    @Test
    void reassemblesWorkerFragmentsBeforeTheBrowserDecodesThem() throws Exception {
        WebSocket worker = mock(WebSocket.class);
        Attached attached = attach(worker);
        // One worker message delivered across two JDK callbacks, split inside a
        // multibyte character: the browser must receive a single complete
        // message, not two halves its per-message UTF-8 decoder would corrupt.
        // ワーカーの 1 メッセージが、マルチバイト文字の途中で分割されて二つの JDK コールバックで届く場合
        // を確認する。ブラウザーには一つの完全なメッセージを届け、メッセージごとに働く UTF-8 デコーダー
        // が分割部分を壊さないようにする。
        byte[] full = "终端€".getBytes(StandardCharsets.UTF_8);
        byte[] first = Arrays.copyOfRange(full, 0, 4);
        byte[] second = Arrays.copyOfRange(full, 4, full.length);
        attached.relay.onBinary(worker, ByteBuffer.wrap(first), false);
        attached.relay.onBinary(worker, ByteBuffer.wrap(second), true);
        assertThat(attached.sent).hasSize(1);
        BinaryMessage message = (BinaryMessage) attached.sent.get(0);
        byte[] received = new byte[message.getPayload().remaining()];
        message.getPayload().get(received);
        assertThat(received).isEqualTo(full);
        // The listener must re-grant demand after every callback (onOpen plus
        // the two fragments); a dropped request(1) would silence the terminal
        // after the first frame while every other assertion stays green.
        // リスナーは各コールバック（onOpen と二つのフラグメント）の後に受信要求を再発行する必要がある。
        // request(1) が一回抜けると最初のフレーム以降に端末が何も受信できなくなるが、他のアサーションは
        // それを検出しない。
        verify(worker, org.mockito.Mockito.times(3)).request(1);
    }

    // 【補足】ブラウザー→ワーカー方向で、前の送信が完了するまで次のフレームを待たせ、送信順を保つことを検証する。
    // JDK の WebSocket は送信中に次の送信を呼ぶと例外になるため、リレー側で直列化する必要がある。
    @Test
    void queuesASecondFrameWhileTheFirstSendIsPending() throws Exception {
        WebSocket worker = mock(WebSocket.class);
        List<byte[]> delivered = new CopyOnWriteArrayList<>();
        List<CompletableFuture<WebSocket>> sends = new CopyOnWriteArrayList<>();
        AtomicReference<CompletableFuture<WebSocket>> lastSend = new AtomicReference<>();
        // Mimic the JDK client: a second send while the previous one is still
        // pending is rejected. Read the previous future's completion state
        // rather than a flag cleared in a callback, so the check does not race
        // the relay's chained dependent.
        // JDK クライアントと同様、前の送信が未完了の間は二度目の送信を拒否する。コールバックで解除する
        // フラグではなく、前の Future 自体の完了状態を確認し、リレーが連結した後続処理との競合を避ける。
        when(worker.sendBinary(any(ByteBuffer.class), eq(true))).thenAnswer(invocation -> {
            CompletableFuture<WebSocket> previous = lastSend.get();
            if (previous != null && !previous.isDone()) {
                throw new IllegalStateException("Send pending");
            }
            ByteBuffer buffer = invocation.getArgument(0);
            byte[] bytes = new byte[buffer.remaining()];
            buffer.get(bytes);
            CompletableFuture<WebSocket> future = new CompletableFuture<>();
            lastSend.set(future);
            sends.add(future);
            future.whenComplete((ignored, error) -> delivered.add(bytes));
            return future;
        });
        Attached attached = attach(worker);
        byte[] first = new byte[4096];
        byte[] second = new byte[] {7};

        attached.handler.handleBinaryMessage(attached.browser, new BinaryMessage(first));
        attached.handler.handleBinaryMessage(attached.browser, new BinaryMessage(second));

        // The second frame queues behind the pending first send instead of
        // hitting "Send pending" and closing the browser.
        // 二番目のフレームは、未完了の最初の送信の後ろに並ぶ。Send pending で失敗してブラウザーを閉じ
        // ない。
        assertThat(sends).hasSize(1);
        sends.get(0).complete(worker);
        assertThat(sends).hasSize(2);
        sends.get(1).complete(worker);
        assertThat(delivered).containsExactly(first, second);
        verify(attached.browser, never()).close(any(CloseStatus.class));
    }

    // 【補足】ワーカー接続後の送信待ちが、バイト数だけでなく件数でも上限（8192 件）を持つことを検証する。
    // 8192 件までは閉じず、8193 件目で TOO_BIG_TO_PROCESS（1009）で閉じる。
    @Test
    void boundsThePostAttachChainByEntryCountNotOnlyBytes() throws Exception {
        WebSocket worker = mock(WebSocket.class);
        // A send that never completes keeps every chained entry pending, so a
        // flood of 1-byte frames piles up entries far below the 8 MiB byte
        // ceiling — the attached path must bound the entry count too.
        // 完了しない送信があると、連結されたすべての待ち項目が保留のままになる。
        // 1 バイトのフレームを大量に送られると、8 MiB のバイト上限よりはるかに手前で項目が積み上がるため、
        // 接続後の経路でも項目数に上限を設ける必要がある。
        when(worker.sendBinary(any(ByteBuffer.class), eq(true)))
                .thenReturn(new CompletableFuture<>());
        Attached attached = attach(worker);
        for (int i = 0; i < 8192; i++) {
            attached.handler.handleBinaryMessage(attached.browser,
                    new BinaryMessage(new byte[] {1}));
        }
        verify(attached.browser, never()).close(any(CloseStatus.class));
        attached.handler.handleBinaryMessage(attached.browser,
                new BinaryMessage(new byte[] {1}));
        verify(attached.browser).close(argThat(status ->
                status.getCode() == CloseStatus.TOO_BIG_TO_PROCESS.getCode()));
    }

    // 【補足】ワーカー側のクローズコード（アプリケーション定義の 4001）をそのままブラウザーに転送することを検証する。
    @Test
    void forwardsTheWorkerCloseCodeToTheBrowser() throws Exception {
        WebSocket worker = mock(WebSocket.class);
        Attached attached = attach(worker);
        // A fatal worker failure closes 4001; the browser must see 4001 so the
        // panel's non-retryable policy stops reconnecting (not a rewritten 1000).
        // ワーカーの致命的な失敗では 4001 で閉じる。ブラウザーにもそのまま 4001 を届け、パネルが再試行
        // 不可と判断して再接続を止められるようにする。1000 に置き換えない。
        attached.relay.onClose(worker, 4001, "fatal");
        verify(attached.browser).close(argThat(status -> status.getCode() == 4001));
    }

    // 【補足】WebSocket の予約コード（1005 = コードなし、1006 = 異常切断、1015 = TLS 失敗）や転送エラーは、
    // 4003（端末喪失）に変換してブラウザーへ伝えることを検証する。
    @Test
    void mapsIrretrievableWorkerLossToTheNonRetryableTerminalLostCode() throws Exception {
        // The JDK client reports reserved codes when the worker dies without a
        // Close frame; forwarding them verbatim would make the panel reconnect
        // forever into a replacement worker's empty PTY. Each must map to the
        // relay-owned terminal-lost code (4003, in NON_RETRYABLE_CLOSE_CODES).
        // ワーカーが Close フレームなしで停止すると JDK クライアントは予約済みコードを報告する。
        // それをそのまま転送すると、パネルが後継ワーカーの空の PTY へ繰り返し再接続してしまう。
        // いずれもリレーが定めた端末喪失コード 4003（NON_RETRYABLE_CLOSE_CODES に含まれる）に変換する。
        for (int reserved : new int[] {1005, 1006, 1015}) {
            WebSocket worker = mock(WebSocket.class);
            Attached attached = attach(worker);
            attached.relay.onClose(worker, reserved, "");
            verify(attached.browser).close(argThat(status -> status.getCode() == 4003));
        }
        // A transport error is likewise terminal, not a retryable SERVER_ERROR.
        // 転送エラーも終端状態であり、再試行可能な SERVER_ERROR として扱わない。
        WebSocket worker = mock(WebSocket.class);
        Attached attached = attach(worker);
        attached.relay.onError(worker, new IllegalStateException("worker gone"));
        verify(attached.browser).close(argThat(status -> status.getCode() == 4003));
    }

    // 【補足】接続済みワーカーへの送信失敗でブラウザーを 4003 で閉じることを検証する。
    // 失敗処理は非同期に走るため、Mockito の timeout(2000) で最大 2 秒待って検証している。
    @Test
    void aFailedSendToTheAttachedWorkerClosesTheBrowserWithTheTerminalLostCode() throws Exception {
        // The worker is already attached; a send to it failing means the worker
        // is gone. The browser must see the terminal-lost code, not a retryable
        // SERVER_ERROR that would reconnect into a replacement worker's empty
        // PTY (the post-attach half of the worker-loss surface).
        // すでに接続済みのワーカーへの送信失敗は、ワーカーの喪失を示す。ブラウザーには端末喪失コードを
        // 返す。再試行可能な SERVER_ERROR を返すと後継ワーカーの空の PTY に再接続してしまう。
        // これはワーカー喪失のうち接続後のケースである。
        WebSocket worker = mock(WebSocket.class);
        when(worker.sendBinary(any(ByteBuffer.class), eq(true)))
                .thenReturn(CompletableFuture.failedFuture(
                        new IllegalStateException("worker send failed")));
        Attached attached = attach(worker);
        attached.handler.handleBinaryMessage(attached.browser,
                new BinaryMessage(new byte[] {1, 2, 3}));
        verify(attached.browser, org.mockito.Mockito.timeout(2000))
                .close(argThat(status -> status.getCode() == 4003));
    }

    // 【補足】並行処理の競合（race condition）テスト。ワーカーの onOpen（ワーカーソケットの登録）と、ブラウザーのクローズが
    // 同時に起きても、ワーカーソケットが閉じられずに取り残される（orphan）ことがないことを検証する。
    // 手順:
    //   1. isOpen() の 2 回目の呼び出し（onOpen 内の生存確認）で CountDownLatch により一時停止させ、競合の窓を広げる
    //   2. 別スレッド opener で onOpen を実行し、生存確認で停止したことを probeEntered で待つ
    //   3. 別スレッド closer でブラウザーのクローズ処理を開始する
    //   4. 生存確認を再開させ、両スレッドの終了を待つ
    //   5. 最終的にワーカーへ sendClose(NORMAL_CLOSURE) が送られていれば、取り残しはない
    @Test
    void browserCloseRacingWorkerRegistrationNeverOrphansTheWorkerSocket() throws Exception {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        when(broker.admitTerminalHold("session-a", "term-1"))
                .thenReturn(CompletableFuture.completedFuture(
                        new TerminalHoldAdmission(
                                hold("terminal-attach:term-1:process"), true)));
        HttpClient client = mock(HttpClient.class);
        WebSocket.Builder builder = mock(WebSocket.Builder.class);
        when(client.newWebSocketBuilder()).thenReturn(builder);
        when(builder.header(anyString(), anyString())).thenReturn(builder);
        when(builder.connectTimeout(any())).thenReturn(builder);
        WebSocket worker = mock(WebSocket.class);
        AtomicReference<WebSocket.Listener> relayRef = new AtomicReference<>();
        when(builder.buildAsync(any(URI.class), any(WebSocket.Listener.class)))
                .thenAnswer(invocation -> {
                    relayRef.set(invocation.getArgument(1));
                    return CompletableFuture.completedFuture(worker);
                });
        // Park the browser liveness probe to widen the window between the probe
        // and the worker registration, so a concurrent browser close can land
        // inside it.
        // ブラウザーの生存確認を一時停止させ、確認とワーカー登録の間の時間を広げる。
        // こうすることで、並行するブラウザーのクローズがその間に入り込めるようにする。
        CountDownLatch probeEntered = new CountDownLatch(1);
        CountDownLatch releaseProbe = new CountDownLatch(1);
        WebSocketSession browser = session();
        // The admission's browser-gone check calls isOpen() first and must not
        // block; only the onOpen liveness probe (the second call) parks.
        // 受け入れ処理のブラウザー切断確認が最初に呼ぶ isOpen() はブロックしない。待機させるのは、
        // 二回目に呼ぶ onOpen の生存確認だけである。
        java.util.concurrent.atomic.AtomicInteger openCalls =
                new java.util.concurrent.atomic.AtomicInteger();
        when(browser.isOpen()).thenAnswer(invocation -> {
            if (openCalls.incrementAndGet() == 1) {
                return true;
            }
            probeEntered.countDown();
            assertThat(releaseProbe.await(10, TimeUnit.SECONDS)).isTrue();
            return true;
        });
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);
        handler.afterConnectionEstablished(browser);
        WebSocket.Listener relay = relayRef.get();

        Thread opener = new Thread(() -> relay.onOpen(worker), "relay-onopen");
        opener.start();
        assertThat(probeEntered.await(10, TimeUnit.SECONDS)).isTrue();
        // The browser closes while the probe is parked. With the probe and the
        // registration sharing one monitor, closeWorker waits and then closes the
        // registered worker; with the probe outside the monitor it would see no
        // worker yet and orphan the socket the registration is about to store.
        // 生存確認が停止している間にブラウザーが閉じる。生存確認と登録が同じモニター
        // （synchronized のロック）を共有していれば、closeWorker は待機した後、登録済みのワーカーを閉じる。
        // 生存確認がモニターの外にあると、まだワーカーが見えず、直後に登録されるソケットを取り残してしまう。
        Thread closer = new Thread(
                () -> handler.afterConnectionClosed(browser, CloseStatus.NORMAL),
                "relay-close");
        closer.start();
        // Let the closer reach closeWorker (it parks on the monitor when the
        // probe and registration are atomic) before the probe is released.
        // 生存確認を再開させる前に、closer を closeWorker まで進ませる
        // （生存確認と登録が不可分なら、closer はモニターで待機する）。join(500) で最大 0.5 秒だけ待つ。
        closer.join(500);
        releaseProbe.countDown();
        opener.join(10_000);
        closer.join(10_000);

        verify(worker).sendClose(eq(WebSocket.NORMAL_CLOSURE), anyString());
    }

    // 【補足】ワーカーの接続完了（onOpen）前にブラウザーから届いたフレーム（例: 端末サイズ変更）を破棄せずキューに溜め、
    // onOpen 後にワーカーへ送ることを検証する。ここでは buildAsync のスタブで onOpen を呼ばず、テストから手動で呼ぶ。
    @Test
    void queuesBrowserFramesUntilTheWorkerAttaches() throws Exception {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        when(broker.admitTerminalHold("session-a", "term-1"))
                .thenReturn(CompletableFuture.completedFuture(
                        new TerminalHoldAdmission(
                                hold("terminal-attach:term-1:process"), true)));
        HttpClient client = mock(HttpClient.class);
        WebSocket.Builder builder = mock(WebSocket.Builder.class);
        when(client.newWebSocketBuilder()).thenReturn(builder);
        when(builder.header(anyString(), anyString())).thenReturn(builder);
        when(builder.connectTimeout(any())).thenReturn(builder);
        WebSocket worker = mock(WebSocket.class);
        when(worker.sendBinary(any(ByteBuffer.class), eq(true)))
                .thenReturn(CompletableFuture.completedFuture(worker));
        AtomicReference<WebSocket.Listener> relayRef = new AtomicReference<>();
        when(builder.buildAsync(any(URI.class), any(WebSocket.Listener.class)))
                .thenAnswer(invocation -> {
                    relayRef.set(invocation.getArgument(1));
                    // The worker upgrade is still in flight: onOpen has not run.
                    // ワーカーのアップグレードは未完了で、onOpen はまだ実行されていない。
                    return CompletableFuture.completedFuture(worker);
                });
        WebSocketSession browser = session();
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);
        handler.afterConnectionEstablished(browser);

        byte[] frame = "early-resize".getBytes(StandardCharsets.UTF_8);
        handler.handleBinaryMessage(browser, new BinaryMessage(frame));
        // Queued, not dropped and not yet sent.
        // フレームはキューにあり、破棄も送信もされていない。
        verify(worker, never()).sendBinary(any(ByteBuffer.class), eq(true));

        relayRef.get().onOpen(worker);
        ArgumentCaptor<ByteBuffer> captor = ArgumentCaptor.forClass(ByteBuffer.class);
        verify(worker).sendBinary(captor.capture(), eq(true));
        ByteBuffer delivered = captor.getValue();
        byte[] bytes = new byte[delivered.remaining()];
        delivered.get(bytes);
        assertThat(bytes).isEqualTo(frame);
    }

    // 【補足】キューに溜めたフレームは受け付け時点でコピーされ、元のバイト配列が後から書き換えられても影響しないことを検証する。
    @Test
    void snapshotsQueuedBinaryFramesAgainstContainerBufferReuse() throws Exception {
        // The container may reuse the incoming ByteBuffer once the handler
        // callback returns; a pre-attach send runs later, so the relay must
        // snapshot the bytes at acceptance, not read the buffer at send time.
        // ハンドラーのコールバックが戻ると、コンテナは受信した ByteBuffer を再利用できる。
        // 接続前に受け付けた送信は後で実行されるため、リレーは送信時にバッファを読むのではなく、
        // 受け付けた時点のバイト列を保存する。
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        when(broker.admitTerminalHold("session-a", "term-1"))
                .thenReturn(CompletableFuture.completedFuture(
                        new TerminalHoldAdmission(
                                hold("terminal-attach:term-1:process"), true)));
        HttpClient client = mock(HttpClient.class);
        WebSocket.Builder builder = mock(WebSocket.Builder.class);
        when(client.newWebSocketBuilder()).thenReturn(builder);
        when(builder.header(anyString(), anyString())).thenReturn(builder);
        when(builder.connectTimeout(any())).thenReturn(builder);
        WebSocket worker = mock(WebSocket.class);
        when(worker.sendBinary(any(ByteBuffer.class), eq(true)))
                .thenReturn(CompletableFuture.completedFuture(worker));
        AtomicReference<WebSocket.Listener> relayRef = new AtomicReference<>();
        when(builder.buildAsync(any(URI.class), any(WebSocket.Listener.class)))
                .thenAnswer(invocation -> {
                    relayRef.set(invocation.getArgument(1));
                    return CompletableFuture.completedFuture(worker);
                });
        WebSocketSession browser = session();
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);
        handler.afterConnectionEstablished(browser);

        byte[] frame = "original".getBytes(StandardCharsets.UTF_8);
        handler.handleBinaryMessage(browser, new BinaryMessage(frame));
        // The container reuses the buffer for the next frame before the worker
        // attaches; the queued send must still deliver the original bytes.
        // ワーカーが接続する前にコンテナが次のフレームのためにバッファを再利用しても、キューに入れた送信
        // は元のバイト列を届ける。
        Arrays.fill(frame, (byte) 'X');
        relayRef.get().onOpen(worker);
        ArgumentCaptor<ByteBuffer> captor = ArgumentCaptor.forClass(ByteBuffer.class);
        verify(worker).sendBinary(captor.capture(), eq(true));
        ByteBuffer delivered = captor.getValue();
        byte[] bytes = new byte[delivered.remaining()];
        delivered.get(bytes);
        assertThat(bytes).isEqualTo("original".getBytes(StandardCharsets.UTF_8));
    }

    // 【補足】接続前キューも件数上限（8192 件）を持ち、8193 件目で TOO_BIG_TO_PROCESS で閉じることを検証する。
    @Test
    void boundsThePreAttachQueueByEntryCountNotOnlyBytes() throws Exception {
        // A flood of 1-byte frames stays under the 8 MiB byte ceiling but each
        // queued entry costs ~124 bytes of heap; the entry cap must close the
        // browser before the queue exhausts memory.
        // 1 バイトのフレームを大量に送っても 8 MiB のバイト上限には届かないが、
        // キューの各項目はヒープを約 124 バイト消費する。メモリを使い果たす前に、項目数の上限でブラウザーを閉じる必要がある。
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        when(broker.admitTerminalHold("session-a", "term-1"))
                .thenReturn(CompletableFuture.completedFuture(
                        new TerminalHoldAdmission(
                                hold("terminal-attach:term-1:process"), true)));
        HttpClient client = mock(HttpClient.class);
        WebSocket.Builder builder = mock(WebSocket.Builder.class);
        when(client.newWebSocketBuilder()).thenReturn(builder);
        when(builder.header(anyString(), anyString())).thenReturn(builder);
        when(builder.connectTimeout(any())).thenReturn(builder);
        WebSocket worker = mock(WebSocket.class);
        AtomicReference<WebSocket.Listener> relayRef = new AtomicReference<>();
        when(builder.buildAsync(any(URI.class), any(WebSocket.Listener.class)))
                .thenAnswer(invocation -> {
                    relayRef.set(invocation.getArgument(1));
                    return CompletableFuture.completedFuture(worker);
                });
        WebSocketSession browser = session();
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);
        handler.afterConnectionEstablished(browser);

        for (int i = 0; i < 8192; i++) {
            handler.handleBinaryMessage(browser, new BinaryMessage(new byte[] {1}));
        }
        verify(browser, never()).close(any(CloseStatus.class));
        // The 8193rd entry crosses the cap.
        // 8193 件目で上限を超える。
        handler.handleBinaryMessage(browser, new BinaryMessage(new byte[] {1}));
        verify(browser).close(argThat(status ->
                status.getCode() == CloseStatus.TOO_BIG_TO_PROCESS.getCode()));
    }

    // 【補足】ワーカー接続中にブラウザーが送った release（端末解放）テキストフレームは、ブラウザーが閉じた後でも
    // ワーカー接続完了時に送り届けてからワーカーを閉じることを検証する。文字列先頭の NUL 文字（文字コード 0）は制御メッセージの目印【推測】。
    @Test
    void flushesAnAcceptedReleaseToTheWorkerWhenTheBrowserClosedDuringAttach() throws Exception {
        // The browser sent a release just before closing while the worker
        // upgrade was in flight. The abort path must deliver that accepted
        // frame to the live worker before closing it, or the PTY and its
        // durable hold leak.
        // ワーカーのアップグレード中にブラウザーが解放フレームを送信し、その直後に閉じる。中断処理は、
        // 受け入れ済みのフレームを稼働中のワーカーへ届けてから閉じる必要がある。そうしないと PTY
        // とその永続的な保持が残る。
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        when(broker.admitTerminalHold("session-a", "term-1"))
                .thenReturn(CompletableFuture.completedFuture(
                        new TerminalHoldAdmission(
                                hold("terminal-attach:term-1:process"), true)));
        HttpClient client = mock(HttpClient.class);
        WebSocket.Builder builder = mock(WebSocket.Builder.class);
        when(client.newWebSocketBuilder()).thenReturn(builder);
        when(builder.header(anyString(), anyString())).thenReturn(builder);
        when(builder.connectTimeout(any())).thenReturn(builder);
        WebSocket worker = mock(WebSocket.class);
        when(worker.sendText(anyString(), eq(true)))
                .thenReturn(CompletableFuture.completedFuture(worker));
        AtomicReference<WebSocket.Listener> relayRef = new AtomicReference<>();
        when(builder.buildAsync(any(URI.class), any(WebSocket.Listener.class)))
                .thenAnswer(invocation -> {
                    relayRef.set(invocation.getArgument(1));
                    return CompletableFuture.completedFuture(worker);
                });
        WebSocketSession browser = session();
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);
        handler.afterConnectionEstablished(browser);

        String release = "\u0000{\"type\":\"release\"}";
        handler.handleTextMessage(browser, new org.springframework.web.socket.TextMessage(release));
        // The browser closes before the worker attaches.
        // ワーカーが接続する前にブラウザーが閉じる。
        handler.afterConnectionClosed(browser, CloseStatus.NORMAL);
        relayRef.get().onOpen(worker);

        verify(worker, org.mockito.Mockito.timeout(2000)).sendText(eq(release), eq(true));
        verify(worker, org.mockito.Mockito.timeout(2000))
                .sendClose(eq(WebSocket.NORMAL_CLOSURE), anyString());
    }

    // 【補足】リースのエンドポイントが "HTTPS://..."（大文字）でも、ワーカー接続には wss（TLS 付き WebSocket）を選ぶことを検証する。
    @Test
    void picksTheWssSchemeForAnHttpsLeaseEndpointCaseInsensitively() throws Exception {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        when(broker.admitTerminalHold("session-a", "term-1"))
                .thenReturn(CompletableFuture.completedFuture(
                        new TerminalHoldAdmission(
                                hold("terminal-attach:term-1:process"), true)));
        HttpClient client = mock(HttpClient.class);
        WebSocket.Builder builder = mock(WebSocket.Builder.class);
        when(client.newWebSocketBuilder()).thenReturn(builder);
        when(builder.header(anyString(), anyString())).thenReturn(builder);
        when(builder.connectTimeout(any())).thenReturn(builder);
        AtomicReference<URI> uriRef = new AtomicReference<>();
        when(builder.buildAsync(any(URI.class), any(WebSocket.Listener.class)))
                .thenAnswer(invocation -> {
                    uriRef.set(invocation.getArgument(0));
                    return CompletableFuture.completedFuture(mock(WebSocket.class));
                });
        RuntimeScope scope = new RuntimeScope("tenant", "workspace", "1",
                "/workspace", "capability", "session");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope,
                "iso", "static", null);
        // java.net.URI preserves the scheme's case, so a case-sensitive equals
        // would pick ws for an HTTPS endpoint; the relay must map it to wss.
        // java.net.URI はスキームの大文字小文字を保持する。大文字小文字を区別する equals だと HTTPS に
        // ws を選んでしまうため、リレーは wss に対応付ける必要がある。
        RuntimeLease lease = new RuntimeLease("runtime-1",
                URI.create("HTTPS://secure.example:443"), "token", "lease-1", 7);
        // 【補足】上の行の "HTTPS://..." はコメントではなく文字列リテラル（大文字スキームのエンドポイント URL）。
        RuntimeBindingRecord httpsBinding = new RuntimeBindingRecord("binding-1",
                request, 1, RuntimeBindingRecord.State.READY, lease, false, null,
                null, 0, 1, Instant.now(), Instant.now());
        WebSocketSession browser = mock(WebSocketSession.class);
        Map<String, Object> attributes = new HashMap<>();
        attributes.put(TerminalRelayHandshakeInterceptor.BINDING_ATTRIBUTE, httpsBinding);
        attributes.put(TerminalRelayHandshakeInterceptor.SESSION_ATTRIBUTE, "session-a");
        attributes.put(TerminalRelayHandshakeInterceptor.TERMINAL_ATTRIBUTE, "term-1");
        when(browser.getAttributes()).thenReturn(attributes);
        when(browser.isOpen()).thenReturn(true);
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);

        handler.afterConnectionEstablished(browser);

        assertThat(uriRef.get().getScheme()).isEqualTo("wss");
        assertThat(uriRef.get().getRawAuthority()).isEqualTo("secure.example:443");
    }

    /** A relay attached to a mock worker, exposing the JDK listener the relay
     * registers so fragment and backpressure behavior can be driven directly.
     *
     * 模擬ワーカーに接続したリレー。リレーが登録する JDK リスナーを公開し、フラグメント処理と
     * バックプレッシャーを直接検証できるようにする。 */
    private static final class Attached {
        private final TerminalRelayHandler handler;
        private final WebSocketSession browser;
        private final WebSocket.Listener relay;
        private final List<WebSocketMessage<?>> sent;

        private Attached(TerminalRelayHandler handler, WebSocketSession browser,
                WebSocket.Listener relay, List<WebSocketMessage<?>> sent) {
            this.handler = handler;
            this.browser = browser;
            this.relay = relay;
            this.sent = sent;
        }
    }

    // 【補足】ワーカー接続済み（buildAsync 内で即 onOpen を呼ぶ）の状態を作る補助メソッド。
    // ブラウザーへ送られたメッセージは sent リストに記録され、テストから中継内容を確認できる。
    private static Attached attach(WebSocket worker) throws Exception {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        when(broker.admitTerminalHold("session-a", "term-1"))
                .thenReturn(CompletableFuture.completedFuture(
                        new TerminalHoldAdmission(
                                hold("terminal-attach:term-1:process"), true)));
        HttpClient client = mock(HttpClient.class);
        WebSocket.Builder builder = mock(WebSocket.Builder.class);
        when(client.newWebSocketBuilder()).thenReturn(builder);
        when(builder.header(anyString(), anyString())).thenReturn(builder);
        when(builder.connectTimeout(any())).thenReturn(builder);
        AtomicReference<WebSocket.Listener> relayRef = new AtomicReference<>();
        when(builder.buildAsync(any(URI.class), any(WebSocket.Listener.class)))
                .thenAnswer(invocation -> {
                    WebSocket.Listener listener = invocation.getArgument(1);
                    relayRef.set(listener);
                    listener.onOpen(worker);
                    return CompletableFuture.completedFuture(worker);
                });
        WebSocketSession browser = session();
        List<WebSocketMessage<?>> sent = new CopyOnWriteArrayList<>();
        doAnswer(invocation -> {
            sent.add(invocation.getArgument(0));
            return null;
        }).when(browser).sendMessage(any(WebSocketMessage.class));
        TerminalRelayHandler handler = new TerminalRelayHandler(broker, client);
        handler.afterConnectionEstablished(browser);
        return new Attached(handler, browser, relayRef.get(), sent);
    }
}
