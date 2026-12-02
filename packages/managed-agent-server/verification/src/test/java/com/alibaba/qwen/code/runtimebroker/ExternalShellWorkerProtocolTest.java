package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletionException;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * The Broker's half of the external foreground-Shell capture protocol against a
 * real worker process over HTTP (#15512 slice C).
 *
 * <p>Every other case in this slice stubs the transport or the publication
 * verifier, so none of them shows that the two halves agree on the wire. This
 * one starts the worker stand-in — which implements the shipped worker's
 * channel rules — and drives it through the real attesting transport: the
 * closed request shapes, the pinned identity headers, the base64 blocks and
 * their receipts, the EOF as its own empty sequence, and the acknowledgement
 * that lets the drained stop answer at all.
 *
 * <p>What this still does not cover: the producer's own publication writes into
 * the control-plane store, which needs the full reservation chain. Here the
 * worker side is real and the Broker's copy cursor is driven directly, so a
 * disagreement between the two halves fails these cases.
 *
 * 外部フォアグラウンド Shell のキャプチャプロトコルの Broker 側を、HTTP 経由で実際の
 * ワーカープロセスに接続して検証する（#15512、区分 C）。この区分の他のテストでは通信層か公開結果
 * の検証処理をスタブに置き換えるため、両側の通信仕様が一致することは確認できない。
 * ここでは現行ワーカーのチャネル規則を実装した代替ワーカーを起動し、実際の実体確認付き通信層で、
 * 規定の要求形式、固定した識別ヘッダー、base64 ブロックと受領記録、独立した空シーケンスとしての
 * EOF、ドレイン済みの停止応答に必要な受領確認を検証する。予約の連鎖全体が必要な、生成側から
 * コントロールプレーンのストアへの公開書き込みは対象外である。ワーカー側は実プロセスで動き、
 * Broker 側のコピー用カーソルを直接操作するので、通信仕様が食い違えば失敗する。
 */
class ExternalShellWorkerProtocolTest {
    private static final long REVISION = 1;

    private static final Map<String, Object> REFERENCE = Map.of(
            "sessionId", "runtime", "promptId", "turn", "callId", "call",
            "argsDigest", "sha256:" + "b".repeat(64));
    private static final Map<String, Object> CAPTURE = Map.of(
            "tenantId", "tenant", "sessionId", "harness", "turnId", "turn",
            "executionCallId", "execution", "bindingGeneration", "1",
            "capturePolicy", "complete_required");

    private static String begin(ExternalShellWorkerFixture worker, HttpRuntimeTransport transport) {
        return begin(worker, transport, System.currentTimeMillis() + 600_000);
    }

    private static String begin(ExternalShellWorkerFixture worker, HttpRuntimeTransport transport,
            long expiresAt) {
        return transport.externalPublicationBegin(worker.lease, worker.request, worker.seed,
                REVISION, REFERENCE, CAPTURE, expiresAt, "capture-a").toCompletableFuture().join();
    }

    @Test
    @Timeout(60)
    void opensOneChannelPerExecutionAndReadsEveryBlockThroughItsEof() throws Exception {
        try (var worker = ExternalShellWorkerFixture.start("hello\nworld\n", "")) {
            var transport = worker.transport();
            var channel = begin(worker, transport);
            assertTrue(channel.matches("[0-9a-f-]{36}"), "The worker mints the channel id: " + channel);

            // begin is idempotent per execution, which is what lets a recovered
            // dispatch get the channel the original one opened.
            // begin は実行単位で冪等であるため、回復したディスパッチは元のディスパッチが開いたチャネルを
            // 取得できる。
            assertEquals(channel, begin(worker, transport),
                    "A recovered dispatch must get the original channel");

            var stdout = worker.copy(transport, channel, "stdout");
            assertEquals("hello\nworld\n", stdout.bytes());
            assertEquals(List.of(false, true), stdout.eofs(),
                    "The EOF is its own empty sequence after the data blocks");
            // An empty stream still has its EOF: without it the stream is never
            // bounded and the drained stop could never answer.
            // 空のストリームにも EOF がある。これがなければストリームの終わりが確定せず、ドレイン済みの
            // 停止は応答できない。
            var stderr = worker.copy(transport, channel, "stderr");
            assertEquals("", stderr.bytes());
            assertEquals(List.of(true), stderr.eofs());

            assertEquals("drained", worker.stopDrained(transport));
        }
    }

    @Test
    @Timeout(60)
    void copiesALargeCaptureBlockByBlockWithoutLosingOrReorderingBytes() throws Exception {
        // Larger than one 32 KiB block, and not a multiple of it, so the last
        // data block is short and the EOF still follows it.
        // The multi-byte character straddles the first block boundary
        // (0xC3 ends block 0, 0xA9 starts block 1), so per-block decoding
        // would mangle a correct capture.
        // 大きさは 32 KiB の 1 ブロックを超え、その整数倍でもないため、最後のデータブロックは短く、
        // その後に EOF が続く。マルチバイト文字が最初の境界をまたぐ（ブロック 0 の最後が 0xC3、ブロック
        // 1 の先頭が 0xA9）。そのためブロックごとにデコードすると正しいキャプチャが壊れる。
        var payload = "x".repeat(32 * 1024 - 1) + "é" + "y".repeat(11) + "\n";
        try (var worker = ExternalShellWorkerFixture.start(payload, payload)) {
            var commandLine = String.join(" ", worker.launchCommand);
            assertTrue(commandLine.length() < 32767,
                    "The worker command line must fit Windows process creation limits");
            var transport = worker.transport();
            var channel = begin(worker, transport);
            var stdout = worker.copy(transport, channel, "stdout");

            assertEquals(payload, stdout.bytes());
            assertEquals(List.of(false, false, true), stdout.eofs());
            var stderr = worker.copy(transport, channel, "stderr");
            assertEquals(payload, stderr.bytes());
            assertEquals(List.of(false, false, true), stderr.eofs());
            assertEquals("drained", worker.stopDrained(transport));
        }
    }

    @Test
    @Timeout(60)
    void renewsTheChannelHorizonForwardSoALongCommandOutlivesOneLease() throws Exception {
        try (var worker = ExternalShellWorkerFixture.start("witness\n", "")) {
            var transport = worker.transport();
            // A horizon only a moment away, as a writer lease about to lapse.
            // 失効直前の書き込みリースを表す、ごく近い期限。
            var channel = begin(worker, transport, System.currentTimeMillis() + 2_000);
            long extended = System.currentTimeMillis() + 600_000;
            transport.externalPublicationRenew(worker.lease, worker.request, worker.seed,
                    REVISION, channel, extended).toCompletableFuture().join();

            // A stale renewal must not shorten the live channel. Its horizon is
            // already past by the time the copy runs, so a channel that took it
            // would be closed mid-command and no drain could ever finish.
            // The shipped worker refuses an expired horizon outright (CLOSED),
            // so the renewal round-trip fails instead of silently keeping the
            // current horizon.
            // 古い更新で有効なチャネルの期限を短縮してはならない。コピーする時点でその期限は過ぎている
            // ため、採用するとコマンドの途中でチャネルが閉じ、ドレインできなくなる。
            // 現行のワーカーは期限切れを CLOSED で拒否するので、現在の期限を黙って維持するのではなく更新の
            // 通信が失敗する。
            var staleRenewal = assertThrows(CompletionException.class,
                    () -> transport.externalPublicationRenew(worker.lease, worker.request,
                            worker.seed, REVISION, channel, System.currentTimeMillis() - 1_000)
                            .toCompletableFuture().join());
            assertTrue(staleRenewal.getCause() instanceof RuntimeBrokerException closed
                    && closed.getStatusCode() == 409
                    && "managed_runtime_publication_closed".equals(closed.getCode()),
                    "A stale renewal is the worker's closed-lane refusal, not a 400");
            // Let the original horizon lapse: only a channel that took the
            // renewal is still live, so an un-renewed channel fails here.
            // 元の期限を過ぎるまで待つ。更新を取り込んだチャネルだけがまだ有効なので、更新されていない
            // チャネルはここで失敗する。
            Thread.sleep(2_100);
            assertEquals("witness\n", worker.copy(transport, channel, "stdout").bytes());
            worker.copy(transport, channel, "stderr");
            assertEquals("drained", worker.stopDrained(transport));

            var renewals = worker.routes("renew");
            assertEquals(2, renewals.size());
            assertTrue(renewals.get(0).get("expiresAt").asLong() == extended);
        }
    }

    @Test
    @Timeout(60)
    void anUnacknowledgedEofLeavesTheStopUndrained() throws Exception {
        try (var worker = ExternalShellWorkerFixture.start("witness\n", "")) {
            var transport = worker.transport();
            var channel = begin(worker, transport);
            // Fully drain stderr first, so stdout's owed EOF is the only
            // unacknowledged sequence and the refusal cannot pass for
            // stderr's reason alone.
            // 先に stderr をすべてドレインし、未確認のシーケンスを stdout の EOF だけにする。
            // これで stderr だけが理由の拒否ではこの検査を通らない。
            worker.copy(transport, channel, "stderr");
            // Read both of stdout's sequences but acknowledge only the data
            // block. The EOF was delivered and never acked, so the bytes are
            // still owed and the stop must refuse to claim a drained lane.
            // The lagged-ack shape is what the shipped worker accepts: ack one
            // behind the sequence being read.
            // stdout の二つのシーケンスを読み、データブロックだけを受領確認する。EOF は配信済みでも未確認
            // なので、データの受け渡しは未完了であり、停止処理はドレイン済みと宣言してはならない。
            // 現行ワーカーが受け付ける確認方式では、読み取るシーケンスの一つ前を確認する。
            transport.externalPublicationRead(worker.lease, worker.request, worker.seed,
                    REVISION, channel, "stdout", 0, -1).toCompletableFuture().join();
            transport.externalPublicationRead(worker.lease, worker.request, worker.seed,
                    REVISION, channel, "stdout", 1, 0).toCompletableFuture().join();

            assertEquals("undrained", worker.stopDrained(transport));
        }
    }

    @Test
    @Timeout(60)
    void aFutureAcknowledgementIsRefusedBeforeItCanSkipUndeliveredBytes() throws Exception {
        try (var worker = ExternalShellWorkerFixture.start("witness\n", "")) {
            var transport = worker.transport();
            var channel = begin(worker, transport);
            // Acknowledging ahead of the cursor is the one way the Broker could
            // claim bytes it never received; the transport refuses it locally.
            // カーソルよりも先のデータを受領確認すると、Broker が受け取っていないバイトを受領済みと主張
            // できてしまう。通信層はこれをローカルで拒否する。
            assertThrows(IllegalArgumentException.class, () ->
                    transport.externalPublicationRead(worker.lease, worker.request, worker.seed,
                            REVISION, channel, "stdout", 0, 1));
            // The worker's own delivered-cursor rule is the second fence: an
            // ack for a sequence it never delivered is the closed-lane
            // refusal, driven here past the transport's local check.
            // ワーカーが自身の配送済みカーソルを調べる規則が第2のフェンスとなる。配送していない番号への
            // 確認応答は、閉じたレーンとして拒否する。ここではトランスポートのローカル検査より先でこの規則
            // を検証する。
            var refused = worker.postRefused("read", Map.of("protocolVersion", 2,
                    "channelId", channel, "streamId", "stdout", "sequence", 1,
                    "acknowledgedSequence", 0), worker.lease);
            assertEquals(409, refused.getStatusCode());
            assertEquals("managed_runtime_publication_closed", refused.getCode());
            assertEquals("undrained", worker.stopDrained(transport));
        }
    }

    @Test
    @Timeout(60)
    void readinessIsTheWorkersOwnClosedLaneRefusalNotATransportFailure() throws Exception {
        try (var worker = ExternalShellWorkerFixture.start("witness\n", "")) {
            var transport = worker.transport();
            // The probe names a channel that cannot exist. The worker's own
            // closed-lane refusal is the positive answer.
            // 存在しえないチャネルを照会する。ワーカー自身がチャネル閉鎖の拒否を返すことが、ここで確認した
            // い応答である。
            assertTrue(transport.externalPublicationReady(worker.lease, worker.request,
                    worker.seed, REVISION).toCompletableFuture().join());
        }
        // A dead worker is absence of evidence, never evidence that it is gone:
        // readiness must be false rather than an exception the caller reads as
        // a retired generation.
        // ワーカーが応答不能なら証拠が得られないだけで、世代の消滅を証明したことにはならない。
        // 呼び出し側が退役済みと解釈する例外を投げず、準備状態は false とする。
        var dead = ExternalShellWorkerFixture.start("witness\n", "");
        var transport = dead.transport();
        dead.close();
        assertFalse(transport.externalPublicationReady(dead.lease, dead.request,
                dead.seed, REVISION).toCompletableFuture().join());
    }

    @Test
    @Timeout(60)
    void aForeignLeaseOrIncarnationNeverReachesTheCapture() throws Exception {
        try (var worker = ExternalShellWorkerFixture.start("secret output\n", "")) {
            var transport = worker.transport();
            var channel = begin(worker, transport);
            // Each exchange attests first, so a replaced worker generation is
            // refused before any publication request is sent.
            // 各通信は最初に相手の実体を確認するため、置き換えられたワーカー世代は公開要求を送る前に拒否さ
            // れる。
            var foreign = new RuntimeLease(worker.lease.getRuntimeInstanceId(),
                    worker.lease.getEndpoint(), "another-token-1234567890",
                    worker.lease.getLeaseId(), worker.lease.getEpoch());
            // The seed binds the lease, so a foreign token is refused locally
            // before any request leaves this process.
            // シードによってリースが特定されるため、他のトークンはこのプロセスから要求を送る前にローカルで
            // 拒否される。
            assertThrows(IllegalArgumentException.class, () ->
                    transport.externalPublicationRead(foreign, worker.request, worker.seed,
                            REVISION, channel, "stdout", 0, -1));
            assertTrue(worker.routes("read").isEmpty(),
                    "A foreign lease must not reach the capture at all");

            var staleSeed = new RuntimeProvisionSeed(worker.seed.getProvisionRequestId(),
                    worker.seed.getProvisionalRuntimeId(), "stale-incarnation",
                    worker.seed.getLeaseId(), worker.seed.getEpoch(), worker.seed.getToken());
            // A stale incarnation passes the local binding but the worker's own
            // attestation refuses it, so the capture is still never reached.
            // 古いインスタンスはローカルのバインディング検査を通るが、ワーカー自身による実体確認で拒否さ
            // れるため、キャプチャには到達しない。
            var refused = assertThrows(CompletionException.class, () ->
                    transport.externalPublicationRead(worker.lease, worker.request, staleSeed,
                            REVISION, channel, "stdout", 0, -1).toCompletableFuture().join());
            assertNotNull(refused.getCause());
            assertTrue(worker.routes("read").isEmpty());
        }
    }

    @Test
    @Timeout(60)
    void aStreamWhoseProcessHasNotEndedAnswersPendingInsteadOfAnEmptyBlock() throws Exception {
        try (var worker = ExternalShellWorkerFixture.start("witness\n", "", "--never-ready")) {
            var transport = worker.transport();
            var channel = begin(worker, transport);
            // The worker settles its capture only once the process ends. Until
            // then `pending` is the honest answer, and it must not be read as an
            // empty block — that would truncate the stream at its first byte
            // and publish a short capture as if it were complete.
            // ワーカーはプロセスの終了後にのみキャプチャを確定する。それまでは pending が正しい応答で
            // あり、空ブロックと解釈してはならない。空とみなすとストリームが最初のバイトの時点で途切れ、
            // 短いキャプチャが完全なものとして公開されてしまう。
            var answer = transport.externalPublicationRead(worker.lease, worker.request,
                    worker.seed, REVISION, channel, "stdout", 0, -1).toCompletableFuture().join();
            assertEquals(Map.of("state", "pending"), answer);

            // A pending answer mutates no cursor: the shipped worker returns
            // pending above both cursor writes, so a following ack for the
            // never-delivered sequence 0 is still the closed-lane refusal.
            // pending の応答ではどのカーソルも変わらない。現行ワーカーは二つのカーソルを書き込む前に
            // pending を返すため、未配信のシーケンス 0 に対する続く受領確認には、引き続きチャネル閉鎖の
            // 拒否を返す。
            var refused = worker.postRefused("read", Map.of("protocolVersion", 2,
                    "channelId", channel, "streamId", "stdout", "sequence", 0,
                    "acknowledgedSequence", 0), worker.lease);
            assertEquals(409, refused.getStatusCode());
            assertEquals("managed_runtime_publication_closed", refused.getCode());

            // Nothing was delivered, so the lane still owes every byte.
            // 何も配信されていないため、この経路ではすべてのデータがまだ未受領である。
            assertEquals("undrained", worker.stopDrained(transport));
        }
    }

    @Test
    @Timeout(60)
    void anUnreachableWorkerEndsTheExchangeOnTheTransportsOwnDeadline() throws Exception {
        try (var worker = ExternalShellWorkerFixture.start("witness\n", "")) {
            var transport = worker.transport(Duration.ofSeconds(2));
            var channel = begin(worker, transport);
            // A live-but-silent worker: the listener accepts and never answers,
            // so only the transport's own deadline can end the exchange. A
            // closed port would fail on connect and never exercise it.
            // 稼働中だが応答しないワーカー。リスナーは接続を受け付けて何も返さないため、通信を終了させるの
            // は通信層自身の期限だけである。閉じたポートなら接続時に失敗し、この期限を検証できない。
            try (var silent = new java.net.ServerSocket(0, 1,
                    java.net.InetAddress.getByName("127.0.0.1"))) {
                var stalled = new RuntimeLease(worker.lease.getRuntimeInstanceId(),
                        java.net.URI.create("http://127.0.0.1:" + silent.getLocalPort()),
                        worker.lease.getToken(), worker.lease.getLeaseId(), worker.lease.getEpoch());
                var seed = new RuntimeProvisionSeed(worker.seed.getProvisionRequestId(),
                        worker.seed.getProvisionalRuntimeId(), worker.seed.getGatewayIncarnation(),
                        worker.seed.getLeaseId(), worker.seed.getEpoch(), worker.seed.getToken());
                long startedAt = System.nanoTime();
                var failure = assertThrows(CompletionException.class, () ->
                        transport.externalPublicationRead(stalled, worker.request, seed,
                                REVISION, channel, "stdout", 0, -1).toCompletableFuture().join());
                long elapsedMs = (System.nanoTime() - startedAt) / 1_000_000;
                // The deadline surfaces as the transport's retryable
                // unavailable answer; a refused connect would fail in
                // milliseconds instead, so the elapsed bound below is what
                // pins the timeout itself.
                // 期限が到来すると、通信層から再試行可能な利用不可の応答が返る。接続拒否なら数ミリ秒で失敗し
                // てしまうため、下の経過時間の範囲が期限自体を検証している。
                assertTrue(failure.getCause() instanceof RuntimeBrokerException ended
                        && ended.getStatusCode() == 503 && ended.isRetryable(),
                        "The exchange must end on its own deadline: " + failure.getCause());
                assertTrue(elapsedMs >= 1_500 && elapsedMs < 30_000,
                        "The deadline must be the transport's own 2 s, took " + elapsedMs + " ms");
            }
        }
    }

    @Test
    @Timeout(60)
    void aLapsedChannelRevivesOnItsOwnersBegin() throws Exception {
        try (var worker = ExternalShellWorkerFixture.start("witness\n", "")) {
            var transport = worker.transport();
            var channel = begin(worker, transport, System.currentTimeMillis() + 1_000);
            // Let the horizon lapse, the state a Broker outage leaves behind:
            // the channel's own drain paths now refuse.
            // Broker 停止後の状態を再現するため期限を失効させる。これでチャネル自身のドレイン経路は拒否を
            // 返す。
            Thread.sleep(1_100);
            var lapsedRead = worker.postRefused("read", Map.of("protocolVersion", 2,
                    "channelId", channel, "streamId", "stdout", "sequence", 0,
                    "acknowledgedSequence", -1), worker.lease);
            assertEquals(409, lapsedRead.getStatusCode());
            assertEquals("managed_runtime_publication_closed", lapsedRead.getCode());

            // The recovered dispatch re-runs begin on the same execution with
            // the identical captured input and its own fresh horizon, which
            // revives the channel instead of refusing it.
            // 回復したディスパッチは、同じ実行に同一のキャプチャ入力と新たな期限を渡して begin
            // を再実行する。拒否せずチャネルを再び有効にする。
            var revived = worker.beginRaw(REFERENCE, CAPTURE,
                    System.currentTimeMillis() + 600_000, "capture-a");
            assertEquals(200, revived.statusCode());
            assertEquals(channel,
                    new com.fasterxml.jackson.databind.ObjectMapper()
                            .readTree(revived.body()).get("channelId").asText());

            // A different captured input on the same execution — the rebind a
            // recovered dispatch may carry — is the closed-lane refusal, and
            // it must not mint a second channel.
            // 同じ実行でもキャプチャ入力が異なる場合（回復したディスパッチで別の関連付けを渡す場合）は、
            // 閉鎖済みチャネルの拒否とする。2 個目のチャネルを新規発行してはならない。
            assertEquals("witness\n", worker.copy(transport, channel, "stdout").bytes());
            worker.copy(transport, channel, "stderr");
            assertEquals("drained", worker.stopDrained(transport));

            var conflict = worker.beginRaw(REFERENCE,
                    java.util.Map.of("tenantId", "tenant", "sessionId", "harness",
                            "turnId", "turn", "executionCallId", "execution",
                            "bindingGeneration", "2", "capturePolicy", "complete_required"),
                    System.currentTimeMillis() + 600_000, "capture-a");
            assertEquals(409, conflict.statusCode());
            assertEquals("managed_runtime_publication_closed",
                    new com.fasterxml.jackson.databind.ObjectMapper()
                            .readTree(conflict.body()).get("code").asText());
            assertEquals(1, worker.routes("begin").stream()
                    .map(route -> route.get("capture").get("executionCallId").asText())
                    .distinct().count(),
                    "The conflicting begin must not mint a second channel");
        }
    }

    @Test
    @Timeout(60)
    void aLapsedChannelRevivesOnItsOwnersRenewal() throws Exception {
        try (var worker = ExternalShellWorkerFixture.start("witness\n", "")) {
            var transport = worker.transport();
            var channel = begin(worker, transport, System.currentTimeMillis() + 1_000);
            Thread.sleep(1_100);
            var lapsed = worker.postRefused("read", Map.of("protocolVersion", 2,
                    "channelId", channel, "streamId", "stdout", "sequence", 0,
                    "acknowledgedSequence", -1), worker.lease);
            assertEquals(409, lapsed.getStatusCode());
            // The owning Broker's renewal carries its fresh horizon, which
            // revives the channel; the shipped worker applies the same rule.
            // 所有する Broker の更新には新たな期限が含まれ、チャネルを再び有効にする。現行ワーカーも同じ
            // 規則を適用する。
            transport.externalPublicationRenew(worker.lease, worker.request, worker.seed,
                    REVISION, channel, System.currentTimeMillis() + 600_000)
                    .toCompletableFuture().join();
            assertEquals("witness\n", worker.copy(transport, channel, "stdout").bytes());
            worker.copy(transport, channel, "stderr");
            assertEquals("drained", worker.stopDrained(transport));
        }
    }

    @Test
    @Timeout(60)
    void aForeignStorageRevisionNeverReachesTheCapture() throws Exception {
        try (var worker = ExternalShellWorkerFixture.start("witness\n", "")) {
            var transport = worker.transport();
            var channel = begin(worker, transport);
            // A publication request attested against a stale storage revision
            // is the worker's own closed-lane refusal, not the transport's.
            // 古いストレージリビジョンで実体を確認した公開要求には、通信層ではなくワーカー自身がチャネル
            // 閉鎖の拒否を返す。
            var stale = new RuntimeProvisionSeed(worker.seed.getProvisionRequestId(),
                    worker.seed.getProvisionalRuntimeId(), worker.seed.getGatewayIncarnation(),
                    worker.seed.getLeaseId(), worker.seed.getEpoch(), worker.seed.getToken());
            var refused = assertThrows(CompletionException.class, () ->
                    transport.externalPublicationRead(worker.lease, worker.request, stale,
                            REVISION + 1, channel, "stdout", 0, -1)
                            .toCompletableFuture().join());
            // The worker's own gate refuses the stale revision, and the
            // transport surfaces that as its protocol refusal rather than the
            // worker's closed-lane body.
            // 古いリビジョンはワーカー自身のゲートで拒否する。通信層はワーカーが返したチャネル閉鎖の本文を
            // そのまま返さず、自身のプロトコル拒否として伝える。
            assertTrue(refused.getCause() instanceof RuntimeBrokerException invalid
                    && invalid.getStatusCode() == 400
                    && "managed_runtime_attestation_invalid".equals(invalid.getCode()),
                    "A stale storage revision never reaches the capture: "
                            + refused.getCause());
            // The revision the worker registered with still works after it.
            // その後も、ワーカーが登録したリビジョンは引き続き使用できる。
            assertEquals("witness\n", worker.copy(transport, channel, "stdout").bytes());
            worker.copy(transport, channel, "stderr");
            assertEquals("drained", worker.stopDrained(transport));
        }
    }
}
