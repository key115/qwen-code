package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.DaemonEvent;
import com.alibaba.qwen.code.daemon.HarnessEventStream;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.StreamHarnessEvents;
import com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunObjectStoreClient;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.session.HarnessEventProjector;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.servlet.DispatcherType;
import jakarta.servlet.Filter;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.core.Ordered;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.util.ReflectionUtils;

import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.lang.reflect.Field;
import java.net.BindException;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.Principal;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.IntSupplier;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: managed-agent-server の検証用テスト（*IT.java の統合テストや *Probe/*Gate の
// 障害注入ゲート）が共通で使う static ヘルパー集。インスタンスは作らない（private コンストラクター）。
// 主な機能:
//   1. reservePort / bootWithFreshPorts: Spring と Hosted Harness（Node.js 側プロセス）に渡すポートを
//      起動前に予約し、ポート衝突時は起動をやり直す（約 30 ファイルの IT から利用）
//   2. extensionRecords / extensionRecord: MySQL の ma_session_record / ma_resource から拡張レコードを読む
//      （HostedHook*IT などがフックの実行結果を DB で確認するのに使う）
//   3. authentication: テナントを固定した認証フィルター（本物の認証を通さずに API を呼ぶため）
//   4. openRelayStream / projectEvent / appendProjected: Harness のイベントを Spring と同じ手順で中継・保存する
//   5. stubPublicationOss: Aliyun OSS（オブジェクトストレージ）を Mockito でメモリ上に置き換える
//   6. connectorOwning / attachment: リフレクションで HarnessConnector の非公開状態を覗く
// 単体テストは同じディレクトリの HostedGateTestSupportTest.java。

// #14147: the helpers the hosted gate probes and ITs used to carry as
// per-class private copies (the FG6e/FG8/FG10a rounds; see
// docs/design/2026-10-17-hosted-gate-shared-helpers.md). Per-letter
// mechanics — the relay's loop control, the fault arms, the case
// choreography — stay in the letters; only the byte-identical machinery
// lives here.
// #14147。以前は各 Hosted 検査や統合テストがクラス内に同じヘルパーを保持していた（FG6e、FG8、FG10a。
// docs/design/2026-10-17-hosted-gate-shared-helpers.md 参照）。リレーのループ制御、障害分岐、
// ケースごとの進行は各ケースに残し、バイト単位で同一だった仕組みだけを共有する。
public final class HostedGateTestSupport {
    private static final ObjectMapper JSON = new ObjectMapper();

    // 【補足】公開イベント（クライアントに見せるイベント）の一覧を、実行ごとに変わる値を除いて比較可能な形にする。
    // 1. sequence / created_at / event_id / data.sourceSequence を削除する（時刻や連番は毎回変わるため）
    // 2. session_id や turn_id などの ID を、出現順に 1, 2, 3… の番号へ置き換える
    //    （同じ ID は同じ番号になるので、「どのイベントが同じターンに属するか」という構造だけは比較できる）
    // HostedPublicWorkspaceIT が、2 回の実行で同じイベント列が得られるかを比べるのに使う。
    static List<JsonNode> comparablePublicEvents(List<JsonNode> events) {
        var ids = new HashMap<String, Integer>();
        return events.stream().map(event -> {
            var copy = (ObjectNode) event.deepCopy();
            copy.remove(List.of("sequence", "created_at", "event_id"));
            normalizeEventIds(copy, List.of("session_id", "turn_id", "item_id", "content_part_id"), ids);
            if (copy.get("data") instanceof ObjectNode data) {
                data.remove("sourceSequence");
                normalizeEventIds(data, List.of("sessionId", "turnId", "itemId", "contentPartId", "actionId", "operationId"), ids);
            }
            return (JsonNode) copy;
        }).toList();
    }

    // 【補足】computeIfAbsent は「キーが未登録なら値を計算して登録し、その値を返す」Map のメソッド。
    // ids.size() + 1 により、初めて見た ID ほど大きい番号が振られる。
    private static void normalizeEventIds(ObjectNode event, List<String> keys, Map<String, Integer> ids) {
        for (String key : keys) {
            if (event.path(key).isTextual()) {
                event.put(key, ids.computeIfAbsent(event.path(key).textValue(), id -> ids.size() + 1));
            }
        }
    }

    // Bounds of reservePort's window: below the default ephemeral ranges of
    // Linux (32768-60999) and macOS (49152-65535).
    // reservePort が使う範囲の上下限。Linux の既定の動的ポート範囲 32768～60999、macOS の 49152～
    // 65535 よりも下に置く。
    static final int PORT_FLOOR = 20_000;
    static final int PORT_CEILING = 28_000;

    // Every consumer binds this address, so the probes do too.
    // すべての利用側がこのアドレスにバインドするので、事前確認も同じアドレスを使う。
    private static final String LOOPBACK = "127.0.0.1";

    // One counter for the fork. Two forks on one host can walk overlapping
    // numbers; the random start makes it unlikely that both hand out the same
    // one at the same moment, and the probe skips one already listening.
    // フォーク内でカウンターを一つ共有する。同一ホスト上の別フォークが同じ番号帯をたどることはあるが、
    // 開始点をランダムにして同時に同じ番号を渡す可能性を下げ、すでに待ち受け中のポートは事前確認で
    // 飛ばす。
    private static final AtomicInteger NEXT_PORT = new AtomicInteger(PORT_FLOOR
            + ThreadLocalRandom.current().nextInt(PORT_CEILING - PORT_FLOOR));

    // The window helps only while it lies below the host's ephemeral range.
    // Linux publishes that range; a host tuned to start it lower falls back
    // to kernel-chosen ports.
    // この範囲が有効なのはホストの動的ポート範囲より下にある場合だけである。Linux はその設定値を公開し
    // ている。動的ポートの開始値を低く設定したホストではカーネルによる選択に戻す。
    private static final boolean WINDOW_BELOW_EPHEMERAL = windowBelow(ephemeralFloor(
            Path.of("/proc/sys/net/ipv4/ip_local_port_range")));
    private static final AtomicBoolean FALLBACK_REPORTED = new AtomicBoolean();
    private static final Set<Integer> KERNEL_PORTS = ConcurrentHashMap.newKeySet();

    private HostedGateTestSupport() {
    }

    // A Hosted IT advertises ports before the process that binds them is up:
    // Spring and the Harness each need the other's address at boot. Probing
    // with port 0 and closing the socket leaves the number in the kernel's
    // ephemeral range, where the kernel can hand it straight back out -- to
    // the local end of an outgoing connection, or to anyone else binding
    // port 0 -- before its owner binds it. The boot then fails with "Address
    // already in use". Below the ephemeral range the kernel never picks a
    // port on its own, so only a bind by number can take one, and the counter
    // gives no number to two reservations in the fork until it wraps after
    // 8000. The probe skips a number some process already listens on at
    // 127.0.0.1, where consumers bind, or on Linux at the wildcard address.
    // On a host whose ephemeral range starts below the window's ceiling, the
    // numbers come from the kernel as they used to, still never one handed
    // out before in the fork.
    // Hosted 統合テストでは、起動時に Spring と Harness が互いのアドレスを必要とするため、バインドする
    // プロセスの起動前にポートを知らせる。ポート 0 で確認してソケットを閉じる方法では、その番号は
    // カーネルの動的ポート範囲内にあるため、本来の所有者のバインド前に外向き接続や別のポート 0
    // のバインドに再割り当てされ、Address already in use で起動に失敗し得る。動的範囲より下なら明示的
    // に番号を指定しない限り使われず、同一フォークのカウンターも 8000 件で一周するまでは同じ番号を二度
    // 予約しない。利用側がバインドする 127.0.0.1、または Linux のワイルドカードアドレスですでに待ち
    // 受け中の番号は飛ばす。ホストの動的範囲の開始値が予約範囲の上限より低い場合は従来どおりカーネルに
    // 選択させるが、この場合もフォーク内で発行済みの番号は選ばない。
    static int reservePort() {
        if (WINDOW_BELOW_EPHEMERAL) {
            return reservePort(NEXT_PORT);
        }
        if (FALLBACK_REPORTED.compareAndSet(false, true)) {
            System.err.println("reservePort: this host's ephemeral port range"
                    + " starts below " + PORT_CEILING + ", so reserved ports"
                    + " come from the kernel and can be taken before their"
                    + " owner binds them");
        }
        return kernelPort(KERNEL_PORTS, HostedGateTestSupport::kernelChosenPort);
    }

    // 【補足】予約範囲 [PORT_FLOOR, PORT_CEILING) を順番に試し、127.0.0.1 にバインドできた最初の番号を返す。
    // 確認用 ServerSocket は try-with-resources で即座に閉じるため、実際の利用側は後からそのポートにバインドする。
    // 引数 next を受け取る形にしているのは、単体テスト（HostedGateTestSupportTest）から独自のカウンターを渡すため。
    static int reservePort(AtomicInteger next) {
        BindException last = null;
        for (int attempt = 0; attempt < PORT_CEILING - PORT_FLOOR; attempt++) {
            int candidate = next.getAndUpdate(HostedGateTestSupport::followingPort);
            try (ServerSocket probe = new ServerSocket()) {
                probe.bind(new InetSocketAddress(LOOPBACK, candidate));
                return candidate;
            } catch (BindException occupied) {
                // Bound by a process outside this counter; try the next one.
                // このカウンターとは別のプロセスがバインド済みなので、次の番号を試す。
                last = occupied;
            } catch (IOException error) {
                throw new UncheckedIOException(error);
            }
        }
        throw new IllegalStateException("No free loopback port in ["
                + PORT_FLOOR + ", " + PORT_CEILING + ")", last);
    }

    // 【補足】次に試すポート番号。上限に達したら下限に戻る（循環する）。
    static int followingPort(int port) {
        return port + 1 >= PORT_CEILING ? PORT_FLOOR : port + 1;
    }

    // The kernel can return a number it returned a moment ago once that
    // probe has closed; skip any number already handed out in the fork.
    // 直前の事前確認用ソケットを閉じると、カーネルが同じ番号を返すことがある。同一フォークで発行済みの
    // 番号は飛ばす。
    static int kernelPort(Set<Integer> handedOut, IntSupplier kernel) {
        for (int attempt = 0; attempt < 1000; attempt++) {
            int port = kernel.getAsInt();
            if (handedOut.add(port)) {
                return port;
            }
        }
        throw new IllegalStateException("The kernel kept returning reserved ports");
    }

    private static int kernelChosenPort() {
        try (ServerSocket probe = new ServerSocket()) {
            probe.bind(new InetSocketAddress(LOOPBACK, 0));
            return probe.getLocalPort();
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
    }

    // 【補足】ホストの動的ポート範囲の下限が予約範囲の上限以上なら、予約範囲は安全に使える（true）。
    static boolean windowBelow(int ephemeralFloor) {
        return ephemeralFloor >= PORT_CEILING;
    }

    // The low bound of a Linux ip_local_port_range file, or MAX_VALUE where
    // there is none to read. Integer sysctls answer only a read at offset 0,
    // and Files.readString starts a size-0 file with a one-byte read, so read
    // with a buffer that takes the whole line at once.
    // Linux の ip_local_port_range ファイルの下限値。読み取れるものがない環境では MAX_VALUE を返す。
    // 整数の sysctl はオフセット 0 での読み取りにしか応答せず、Files.readString はファイルサイズが 0
    // だと最初に 1 バイトだけ読み取るため、ここでは一行全体を一度に読めるバッファを使う。
    static int ephemeralFloor(Path range) {
        try (InputStream in = Files.newInputStream(range)) {
            String text = new String(in.readAllBytes(), StandardCharsets.US_ASCII);
            return Integer.parseInt(text.trim().split("\\s+")[0]);
        } catch (IOException | NumberFormatException unreadable) {
            return Integer.MAX_VALUE;
        }
    }

    // Something can still bind a reserved number between the probe and the
    // application's own bind: a process outside the fork, or, on a host that
    // takes the kernel fallback, anything binding port 0 or connecting out.
    // Retry such a boot with fresh ports a bounded number of times; a bind
    // conflict is the only retried failure.
    // 事前確認とアプリケーションのバインドの間には、予約した番号がすでに使われている可能性が残る。
    // フォーク外のプロセスや、カーネルが番号を選ぶホストではポート 0 のバインドや外向き接続が該当
    // する。この場合だけ、新しいポートを選んで回数を制限して起動を再試行する。バインド競合以外の失敗は
    // 再試行しない。
    // 【補足】probe はポートを予約し直す処理、boot は Spring アプリケーションを起動する処理。
    // 例外の原因チェーン（getCause() をたどる）のどこかに BindException があればポート競合とみなし、
    // 最大 3 回まで「ポート再予約 → 再起動」を繰り返す。for (;;) 相当の無限ループだが、3 回目で必ず抜ける。
    static ConfigurableApplicationContext bootWithFreshPorts(Runnable probe,
            java.util.function.Supplier<ConfigurableApplicationContext> boot) {
        for (int attempt = 1; ; attempt++) {
            probe.run();
            try {
                return boot.get();
            } catch (RuntimeException error) {
                if (attempt == 3 || !bindConflict(error)) {
                    throw error;
                }
            }
        }
    }

    private static boolean bindConflict(Throwable error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof java.net.BindException) {
                return true;
            }
        }
        return false;
    }

    // 【補足】文字列をシェル（/bin/sh）用にシングルクォートで囲む。中の ' は '"'"' に置き換えて安全にエスケープする。
    // 例: it's → 'it'"'"'s'。テストがフック用のシェルコマンドを組み立てるとき（HostedHookFaultGatesIT など）に使う。
    static String quote(String text) {
        return "'" + text.replace("'", "'\"'\"'") + "'";
    }

    // 【補足】snake_case を camelCase に変換する（例: session_id → sessionId）。
    // 公開 API の JSON キーと Harness 側の JSON キーの命名差を吸収するために使う。
    static String camel(String key) {
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < key.length(); i++) {
            char c = key.charAt(i);
            if (c == '_' && i + 1 < key.length()) {
                out.append(Character.toUpperCase(key.charAt(++i)));
            } else {
                out.append(c);
            }
        }
        return out.toString();
    }

    // Keep a newly admitted close invisible until the fixture owns its claim.
    // 新しく受け入れたクローズは、フィクスチャーがその処理権を取得するまで見えないようにする。
    // 【補足】1 つの DB トランザクション内で「Session クローズ操作の受け入れ（beginWorkspaceLifecycle）」と
    // 「その操作の処理権の取得（claimOperation、10 分間のリース）」を行う。別トランザクションに分けると、
    // その間にサーバー本体のワーカーが同じクローズ操作を拾ってしまい、テストが意図した状態を作れない。
    static OperationRecord admitAndClaimClose(TransactionTemplate transactions,
            ManagedAgentStore store, String tenant, String sessionId,
            String key, String owner) {
        return transactions.execute(ignored -> {
            var admission = store.beginWorkspaceLifecycle(tenant, sessionId,
                    OperationKind.CLOSE, "actor", DigestUtils.sha256Hex("actor"),
                    key, "sha256:" + DigestUtils.sha256Hex(key), true, 2);
            return store.claimOperation(tenant, sessionId,
                    admission.operation().operationId(), owner,
                    Duration.ofMinutes(10)).orElseThrow();
        });
    }

    // The tenant-pinned authentication filter (FG6e's and FG8's probes
    // carried it verbatim apart from the fixture name;
    // HostedPublicWorkspaceIT's header-driven variant is a different
    // mechanism — per-request actor — and stays there).
    // テナントを固定した認証フィルター。FG6e と FG8 の検査でフィクスチャー名以外が同一だったものを共有
    // する。HostedPublicWorkspaceIT がヘッダーでリクエストごとのアクターを決める仕組みは異なるため、
    // そちらに残す。
    static FilterRegistrationBean<Filter> authentication(String tenant,
            String fixtureName) {
        // 【補足】どのリクエストも、固定のテナント・アクター ID "actor" を持つユーザーとして扱う。
        // HttpServletRequestWrapper で getUserPrincipal() だけを差し替え、Ordered.HIGHEST_PRECEDENCE で
        // 最優先に実行する。ASYNC も対象にしているのは、SSE などの非同期応答の処理中にも同じユーザーに見せるため。
        AuthenticatedTenantActor actor = new AuthenticatedTenantActor() {
            public String tenantId() {
                return tenant;
            }

            public String actorId() {
                return "actor";
            }

            public String getName() {
                return fixtureName;
            }
        };
        FilterRegistrationBean<Filter> registration =
                new FilterRegistrationBean<>((request, response, chain) ->
                        chain.doFilter(new HttpServletRequestWrapper(
                                (HttpServletRequest) request) {
                            @Override
                            public Principal getUserPrincipal() {
                                return actor;
                            }
                        }, response));
        registration.setOrder(Ordered.HIGHEST_PRECEDENCE);
        registration.setAsyncSupported(true);
        registration.setDispatcherTypes(DispatcherType.REQUEST,
                DispatcherType.ASYNC);
        registration.addUrlPatterns("/v1/agents/*",
                "/api/agent/web-shell/v1/*");
        return registration;
    }

    // The relay's shared mechanics: the fixture-tokened client, the boot-id
    // capability check, the parseSession reflection bridge, and the event
    // stream built from the Session's own resume cursors. The probes keep
    // the loop control (FG6e's terminal latch, FG8's stop-and-close).
    // リレーの共通処理。フィクスチャーのトークンを使うクライアント、起動 ID の機能確認、parseSession
    // へのリフレクション経由の橋渡し、Session 自身の再開カーソルから作るイベントストリームをまとめる。
    // FG6e の終端ラッチや FG8 の停止・クローズなどのループ制御は各検査に残す。
    record RelayStream(HostedHarnessClient client, HarnessSessionRef ref,
            HarnessEventStream stream) implements AutoCloseable {
        @Override
        public void close() throws Exception {
            // Multi-resource semantics, preserved from the probes' nested
            // try-with-resources: a failing stream close (a
            // DaemonTransportException from the underlying input) must
            // still close the client, or its scheduler, heartbeat and
            // HTTP executors never shut down.
            // 各検査の入れ子の try-with-resources と同じく、ストリームのクローズが下層の入力由来の
            // DaemonTransportException で失敗してもクライアントを閉じる。閉じなければスケジューラー、
            // ハートビート、HTTP の各実行機構が終了しない。
            try {
                stream.close();
            } finally {
                client.close();
            }
        }
    }

    // 【補足】Harness に直接つながるクライアントを作り、Session のイベントストリームを開く。
    // 1. request（フィクスチャーが渡す JSON）の baseUrl と固定トークンで HostedHarnessClient を作る
    // 2. 起動 ID（bootId）が一致するかを確認し、別プロセスにつないでいないことを保証する
    // 3. 非公開メソッド parseSession をリフレクションで呼び、Session 参照（HarnessSessionRef）を得る
    // 4. その参照が持つ最後のイベント ID とエポックから、続きのイベントを購読する
    // 途中で失敗したらクライアントを閉じてから例外を再送出する（クローズ時の例外は addSuppressed で添付）。
    static RelayStream openRelayStream(JsonNode request, String sessionId,
            String parseDescription) {
        var client = HostedHarnessClient.builder()
                .baseUri(URI.create(request.path("baseUrl").asText()))
                .bearerToken("hosted-process-fixture-token")
                .capabilityDigest("sha256:" + "a".repeat(64)).build();
        try {
            assertThat(client.capabilities().getBootId())
                    .isEqualTo(request.path("bootId").asText());
            HarnessSessionRef ref = ReflectionTestUtils.invokeMethod(client,
                    "parseSession", request.path("created").toString(),
                    sessionId, parseDescription);
            var stream = client.streamEvents(StreamHarnessEvents.builder()
                    .session(ref).lastEventId(ref.getHarnessLastEventId())
                    .eventEpoch(ref.getHarnessEventEpoch()).build());
            return new RelayStream(client, ref, stream);
        } catch (Throwable error) {
            try {
                client.close();
            } catch (Throwable closeError) {
                error.addSuppressed(closeError);
            }
            throw error;
        }
    }

    // 【補足】Harness の生イベント（DaemonEvent）を、本番と同じ HarnessEventProjector で公開イベントへ変換する。
    static ProjectedEvent projectEvent(HarnessEventProjector projector,
            DaemonEvent event, String turnId) {
        return projector.project(
                new SourceEvent(event.getId(), event.getType(),
                        event.getData(), event.getPromptId(),
                        event.getMetadata()),
                turnId);
    }

    // The append with the relay's idempotency key shape. Returns the key.
    // リレーの冪等性キー形式で追記する。使用したキーを返す。
    static String appendProjected(ManagedAgentStore store, String tenant,
            String sessionId, RelayStream relay, DaemonEvent event,
            ProjectedEvent projected, String turnId) {
        // 【補足】キーは「起動 ID:イベントエポック:イベント ID」。同じイベントを再送しても
        // appendPublicEventIfAbsent が重複追記しないので、再接続時の二重保存を防げる。
        String key = relay.ref().getHarnessBootId() + ":"
                + relay.stream().getEventEpoch() + ":" + event.getId();
        store.appendPublicEventIfAbsent(tenant, sessionId, turnId,
                projected.type(), projected.data(), projected.terminal(),
                key);
        return key;
    }

    // The 16 tool-publication property lines the publication fixtures tune.
    // 公開用フィクスチャーが調整する、ツール公開のプロパティ 16 行。
    // 【補足】Spring Boot はコマンドライン引数 --key=value で設定プロパティを上書きできる。
    // フィクスチャーはこの一覧を起動引数に渡し、ツール公開機能を有効化・小さな上限値で動かす。
    static List<String> toolPublicationArgs(int servicePort, String bucket,
            long executionBytes) {
        return List.of(
                "--qwen.managed-agent.tool-publication.enabled=true",
                "--qwen.managed-agent.tool-publication.oss-endpoint=https://oss-cn-hangzhou.aliyuncs.com",
                // 【補足】OSS のエンドポイント（上）とリージョン（下）。実際には stubPublicationOss がクライアントを
                // メモリ上のスタブに置き換えるので、外部へは接続しない。
                "--qwen.managed-agent.tool-publication.oss-region=cn-hangzhou",
                "--qwen.managed-agent.tool-publication.oss-bucket=" + bucket,
                "--qwen.managed-agent.tool-publication.service-base-url=http://127.0.0.1:"
                        + servicePort,
                "--qwen.managed-agent.tool-publication.execution-bytes="
                        + executionBytes,
                "--qwen.managed-agent.tool-publication.session-bytes=1073741824",
                "--qwen.managed-agent.tool-publication.tenant-bytes=1073741824",
                "--qwen.managed-agent.tool-publication.active-captures=4",
                "--qwen.managed-agent.tool-publication.entry-concurrency=4",
                "--qwen.managed-agent.tool-publication.operation-timeout=10s",
                "--qwen.managed-agent.tool-publication.claim-timeout=5s",
                "--qwen.managed-agent.tool-publication.verification-bytes-per-second=1048576",
                "--qwen.managed-agent.tool-publication.max-verification-timeout=20m",
                "--qwen.managed-agent.tool-publication.gc-enabled=true",
                "--qwen.managed-agent.tool-publication.deletion-grace=0s");
    }

    // The OSS stub both publication fixtures wire, with the union of their
    // method sets: the in-memory object arms serve the IT that really
    // publishes; a fixture that never publishes (FG8) simply never calls
    // them, and any other method still throws, naming the fixture.
    // A publication fixture may fault the physical write. `beforePut` runs
    // before the object is stored; `afterPut` runs after it but before the
    // caller sees the ack, so a committed object can be paired with a lost
    // acknowledgement without adding a second store implementation.
    // 両方の公開フィクスチャーが組み込む OSS スタブ。両者が使うメソッドをすべて備え、実際に公開する
    // 統合テストにはメモリ上のオブジェクト処理を提供する。公開しない FG8 はそれらを呼ばない。
    // 他のメソッドは従来どおりフィクスチャー名を含む例外を投げる。実際の書き込みに障害を設定する際、
    // beforePut は保存前、afterPut は保存後かつ呼び出し元への受領通知前に実行する。
    // 別のストア実装を用意せず、オブジェクトはコミット済みで受領確認が失われた場合を表せる。
    interface PublicationFaults {
        default void beforePut(String key, byte[] bytes) {
        }

        default void afterPut(String key, byte[] bytes) {
        }
    }

    static void stubPublicationOss(ConfigurableApplicationContext context,
            Map<String, byte[]> objects, String fixtureName) {
        stubPublicationOss(context, objects, fixtureName, null);
    }

    static void stubPublicationOss(ConfigurableApplicationContext context,
            Map<String, byte[]> objects, String fixtureName,
            PublicationFaults faults) {
        stubPublicationOss(context, objects, fixtureName, faults, null);
    }

    static void stubPublicationOss(ConfigurableApplicationContext context,
            Map<String, byte[]> objects, String fixtureName,
            PublicationFaults faults, Map<String, Integer> putCounts) {
        var acl = new com.aliyun.oss.model.AccessControlList();
        acl.setCannedACL(com.aliyun.oss.model.CannedAccessControlList.Private);
        // 【補足】Mockito.mock の第 2 引数は「既定の応答（Answer）」で、どのメソッド呼び出しもこのラムダに来る。
        // メソッド名で switch し、putObject / getObject / deleteObject は objects（Map）を OSS の代わりに使う。
        // putObject は putIfAbsent で既存キーなら FileAlreadyExists を投げ、本物の上書き禁止書き込みを模倣する。
        // 想定外のメソッドは AssertionError にして、テストが知らない OSS 呼び出しを見逃さないようにする。
        // 最後に Bean 名 "toolPublicationOss" で登録し、本番の OSS クライアント Bean を置き換える。
        var oss = org.mockito.Mockito.mock(com.aliyun.oss.OSS.class,
                invocation -> switch (invocation.getMethod().getName()) {
                    case "getBucketVersioning" ->
                        new com.aliyun.oss.model.BucketVersioningConfiguration();
                    case "getBucketAcl" -> acl;
                    case "putObject" -> {
                        var put = (com.aliyun.oss.model.PutObjectRequest)
                                invocation.getArgument(0);
                        byte[] bytes = put.getInputStream().readAllBytes();
                        if (putCounts != null) {
                            putCounts.merge(put.getKey(), 1, Integer::sum);
                        }
                        if (faults != null) {
                            faults.beforePut(put.getKey(), bytes);
                        }
                        if (objects.putIfAbsent(put.getKey(), bytes)
                                != null) {
                            throw new com.aliyun.oss.OSSException(
                                    "Object already exists",
                                    "FileAlreadyExists", "request", "host",
                                    put.getBucketName(), put.getKey(),
                                    "resource");
                        }
                        if (faults != null) {
                            faults.afterPut(put.getKey(), bytes);
                        }
                        yield new com.aliyun.oss.model.PutObjectResult();
                    }
                    case "getObject" -> {
                        byte[] bytes = objects.get(
                                invocation.<String>getArgument(1));
                        if (bytes == null) {
                            throw new com.aliyun.oss.OSSException(
                                    "Object not found", "NoSuchKey",
                                    "request", "host",
                                    invocation.getArgument(0),
                                    invocation.getArgument(1), "resource");
                        }
                        var object = new com.aliyun.oss.model.OSSObject();
                        object.setObjectContent(
                                new java.io.ByteArrayInputStream(bytes));
                        yield object;
                    }
                    case "deleteObject" -> {
                        objects.remove(invocation.<String>getArgument(1));
                        yield null;
                    }
                    case "shutdown" -> null;
                    case "toString" -> fixtureName;
                    default -> throw new AssertionError(
                            "Unexpected OSS access in " + fixtureName + ": "
                                    + invocation.getMethod().getName());
                });
        context.addBeanFactoryPostProcessor(beanFactory -> beanFactory
                .registerSingleton("toolPublicationOss", new AliyunObjectStoreClient(oss)));
    }

    // The extension-record JDBC read, led by the Session's (tenant_id, session_id): the
    // unindexed tenant+session-only form scans every byte the lane has
    // written so far, so the record read leads with the same key.
    // 拡張レコードの JDBC 読み取りでは Session の (tenant_id, session_id) を先頭に使う。
    // インデックスを使わずテナントと Session だけで調べると、その経路がそれまでに書いた全データを走査
    // するため、レコード読み取りも同じキーを先頭に置く。
    static List<JsonNode> extensionRecords(JdbcTemplate jdbc, String tenant,
            String sessionId, String domain) {
        try {
            var rows = jdbc.queryForList(
                    "SELECT record_id, record_resource_id FROM"
                            + " ma_session_record WHERE tenant_id = ? AND session_id = ? AND"
                            + " domain = ? ORDER BY gmt_create, record_id",
                    tenant, sessionId, domain);
            var records = new ArrayList<JsonNode>();
            for (var row : rows) {
                var resources = jdbc.queryForList(
                        "SELECT CONVERT(inline_bytes USING utf8mb4) AS body"
                                + " FROM ma_resource WHERE tenant_id = ?"
                                + " AND session_id = ? AND resource_id = ?",
                        tenant, sessionId, row.get("record_resource_id"));
                assertThat(resources).as(domain + " record body").hasSize(1);
                records.add(JSON.readTree(
                        resources.getFirst().get("body").toString()));
            }
            return records;
        } catch (java.io.IOException error) {
            throw new IllegalStateException(error);
        }
    }

    static JsonNode extensionRecord(JdbcTemplate jdbc, String tenant,
            String sessionId, String domain) {
        var records = extensionRecords(jdbc, tenant, sessionId, domain);
        assertThat(records).as(domain + " records").hasSize(1);
        return records.getFirst();
    }

    // The Harness-private routes identify the caller by the client id its
    // attach minted and the process generation it attached to; the connector
    // keeps both on its private attachment ref for the Session. Null when
    // Spring holds no attachment to it.
    // Harness の内部ルートは接続時に発行したクライアント ID と接続先のプロセス世代で呼び出し元を識別
    // する。コネクターは Session の内部接続参照に両方を保持する。Spring がその Session への接続を保持
    // していなければ null。
    static HarnessSessionRef attachment(HarnessConnector connector,
            String sessionId) {
        for (Object value : attachmentsOf(connector).values()) {
            if (value instanceof HarnessSessionRef ref
                    && sessionId.equals(ref.getHarnessSessionId())) {
                return ref;
            }
        }
        return null;
    }

    // The bean Spring hands out can be a decorator around the connector that
    // owns the private state these gates read, so resolve the owner once and
    // let every read share it. A chain that owns no attachment map stops at
    // its last connector, so the caller's getField still names the missing
    // field instead of failing somewhere less obvious. A delegate that is
    // itself null falls back to the connector we started from, for the same
    // reason: getField(null, …) complains about the missing target instead of
    // naming the field the caller asked for.
    // Spring が返す Bean は、検査対象の非公開状態を所有するコネクターを包むデコレーターである場合が
    // ある。最初に所有者を一度解決し、すべての読み取りで共有する。接続マップのない連鎖は末尾の
    // コネクターで止め、呼び出し元の getField が本当にないフィールドを示せるようにする。委譲先自体が
    // null の場合も元のコネクターに戻す。getField(null, …) では要求したフィールド名に代わって対象自体
    // の欠落が報告されるためである。
    public static HarnessConnector connectorOwning(HarnessConnector connector) {
        HarnessConnector owner = connector;
        while (owner != null && declaredField(owner, "attachments", Map.class) == null) {
            Field delegate = declaredField(owner, "delegate", HarnessConnector.class);
            if (delegate == null) {
                break;
            }
            ReflectionUtils.makeAccessible(delegate);
            owner = (HarnessConnector) ReflectionUtils.getField(delegate, owner);
        }
        return owner != null ? owner : connector;
    }

    static Map<?, ?> attachmentsOf(HarnessConnector connector) {
        return (Map<?, ?>) ReflectionTestUtils.getField(
                connectorOwning(connector), "attachments");
    }

    // findField's type argument matches the declared type exactly, not by
    // assignability, so a delegate declared as a concrete connector would be
    // missed. Match on the name and check assignability instead. A field that
    // exists and holds null is still a field: the caller reads its value.
    // findField の型引数は代入可能性でなく宣言型との完全一致で判定するため、具象コネクター型で宣言した
    // 委譲先を見落とす。名前を照合してから代入可能か確認する。存在しているフィールドの値が null でも、
    // フィールド自体は見つかったものとして呼び出し元が値を読み取る。
    private static Field declaredField(HarnessConnector owner, String name,
            Class<?> type) {
        Field field = ReflectionUtils.findField(owner.getClass(), name);
        return field != null && type.isAssignableFrom(field.getType()) ? field : null;
    }
}
