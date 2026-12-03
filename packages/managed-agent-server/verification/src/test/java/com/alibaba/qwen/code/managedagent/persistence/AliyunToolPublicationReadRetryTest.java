package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.aliyun.oss.ClientBuilderConfiguration;
import com.aliyun.oss.OSS;
import com.aliyun.oss.OSSClientBuilder;
import com.aliyun.oss.OSSException;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: AliyunToolPublicationObjectStore（ツール実行結果などの「公開物」を
// Alibaba Cloud OSS（オブジェクトストレージ）に保存・読み出すアダプター）のリトライ設定を、
// 本物の OSS SDK を使って検証する。OSS の代わりにローカルの簡易 HTTP サーバー（JDK の HttpServer）を
// 立て、指定した操作に 5xx などの障害応答を返させる。
// 検証方針:
// - 読み取り（GET, バージョニング確認, ACL 確認）は一時的エラー（503 SlowDown 等）なら SDK が再試行して回復する。
// - 恒久的エラー（403/404 等）や再試行を使い切った場合は、SDK の診断情報（RequestId 等）を保ったまま例外にする。
// - 書き込み（PUT）は二重書き込みを避けるため SDK に再送させない。
// @Timeout(15) は各テストが 15 秒を超えたら失敗にする JUnit 5 の指定（リトライ待ちの暴走防止）。
@Timeout(15)
class AliyunToolPublicationReadRetryTest {
    // 【補足】CSV の各行 = (障害を起こす操作, HTTP ステータス, OSS エラーコード)。"HTML" は OSS ではなく
    // 途中のゲートウェイが返したような XML でない応答を模す。初回だけ失敗させ（persistent=false）、
    // 1 回の再試行で中身 "payload" が読めることを確認する。
    @ParameterizedTest
    @CsvSource({"object,503,SlowDown", "object,503,RequestTimeout", "object,502,HTML",
            "versioning,503,SlowDown", "versioning,502,HTML", "acl,503,SlowDown", "acl,502,HTML"})
    void transientReadsRecoverWithTheRealSdk(String operation, int status, String code) throws Exception {
        try (var fixture = new Fixture(operation, status, code, false)) {
            var objects = fixture.objects();
            try (var input = objects.open("key")) {
                assertThat(input.readAllBytes()).isEqualTo("payload".getBytes(StandardCharsets.UTF_8));
            }
            // One fault plus one recovery per operation: the versioning fault lands
            // in the constructor probe, and open no longer re-probes versioning.
            // 操作ごとに障害1回と復旧1回。バージョン管理の障害はコンストラクターでの検査時に起き、open
            // はバージョン管理を再検査しない。
            assertThat(fixture.attempts.get()).isEqualTo(2);
        }
    }

    // 【補足】常に失敗させる（persistent=true）場合の試行回数と例外内容を検証する。
    // 一時的エラーは合計 4 回（初回 + 再試行 3 回）で諦め、500 InvalidResponse・403・404 は再試行しない（1 回）。
    // 403 AccessDenied だけは理由 ACCESS_DENIED に分類され、それ以外は FAILURE。
    // 原因（cause）には SDK の OSSException が残り、HTML 応答では RequestId が取れない（null）ことも確認する。
    @ParameterizedTest
    @CsvSource({"503,SlowDown,4", "503,RequestTimeout,4", "502,HTML,4",
            "500,InvalidResponse,1", "403,AccessDenied,1", "404,NoSuchKey,1"})
    void exhaustedOrPermanentErrorsPreserveSdkDiagnostics(int status, String code, int attempts)
            throws Exception {
        try (var fixture = new Fixture("object", status, code, true)) {
            var objects = fixture.objects();
            assertThatThrownBy(() -> objects.open("key")).isExactlyInstanceOf(ToolPublicationStorageException.class)
                    .satisfies(error -> {
                        var storage = (ToolPublicationStorageException) error;
                        assertThat(storage.getReason()).isEqualTo(code.equals("AccessDenied")
                                ? ToolPublicationStorageException.Reason.ACCESS_DENIED
                                : ToolPublicationStorageException.Reason.FAILURE);
                        assertThat(error.getCause()).isInstanceOf(OSSException.class);
                        var service = (OSSException) error.getCause();
                        if (code.equals("HTML")) {
                            assertThat(service.getRequestId()).isNull();
                        } else {
                            assertThat(service.getRequestId()).isEqualTo("fixture-request");
                            assertThat(service.getErrorCode()).isEqualTo(code);
                        }
                    });
            assertThat(fixture.attempts.get()).isEqualTo(attempts);
        }
    }

    // 【補足】open(key, check) の第 2 引数は「再試行の前に呼ばれる生存確認」。最初の GET が失敗した時点で
    // フィクスチャが live=false にするので、確認処理が例外（リース期限切れ）を投げ、2 回目の HTTP 要求を
    // 送らずにその例外がそのまま呼び出し元に伝わること（isSameAs で同一インスタンスを確認）。
    // リースを失った後に読み続けると、別の所有者の処理と競合し得るため。
    @Test
    void expiryAfterFailedGetStopsBeforeAnotherWireRequest() throws Exception {
        try (var fixture = new Fixture("object", 502, "HTML", true)) {
            var objects = fixture.objects();
            var expired = new IllegalStateException("original lease expired");
            assertThatThrownBy(() -> objects.open("key", () -> {
                if (!fixture.live.get()) {
                    throw expired;
                }
            })).isSameAs(expired);
            assertThat(fixture.attempts.get()).isEqualTo(1);
        }
    }

    // 【補足】putIfAbsent（既存なら上書きしない書き込み）が 503 で失敗しても SDK は再送しない（試行 1 回）こと、
    // そしてリクエストに上書き禁止ヘッダー x-oss-forbid-overwrite: true が付いていたことを確認する。
    @Test
    void writeFailureIsNotReplayedByTheSdk() throws Exception {
        try (var fixture = new Fixture("put", 503, "SlowDown", true)) {
            var objects = fixture.objects();
            assertThatThrownBy(() -> objects.putIfAbsent("key", "payload".getBytes(StandardCharsets.UTF_8)))
                    .isExactlyInstanceOf(ToolPublicationStorageException.class).hasCauseInstanceOf(OSSException.class);
            assertThat(fixture.attempts.get()).isEqualTo(1);
            assertThat(fixture.forbidOverwrite.get()).isTrue();
        }
    }

    // 【補足】偽の OSS サーバーと、それに接続する本物の OSS クライアントの組。
    // - attempts: 障害対象の操作に届いたリクエスト数（再試行回数の検証用）。
    // - live: 障害を返した時点で false になる「リース生存」フラグ。
    // - forbidOverwrite: PUT に上書き禁止ヘッダーと正しい本文が付いていたか。
    // Atomic* を使うのは、HTTP サーバーのスレッドとテストスレッドから同時に読み書きされるため。
    private static final class Fixture implements AutoCloseable {
        private final AtomicInteger attempts = new AtomicInteger();
        private final AtomicBoolean live = new AtomicBoolean(true);
        private final AtomicBoolean forbidOverwrite = new AtomicBoolean();
        private final HttpServer server;
        private final OSS client;

        private Fixture(String operation, int status, String code, boolean persistent) throws Exception {
            // 【補足】ポート 0 を指定すると OS が空きポートを割り当てる（並列テストでも衝突しない）。
            // リクエストの種類は HTTP メソッドとクエリ文字列（?versioning / ?acl）で判別する。
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext("/", exchange -> {
                try (exchange) {
                    String query = exchange.getRequestURI().getRawQuery();
                    String kind = exchange.getRequestMethod().equals("PUT") ? "put"
                            : query != null && query.contains("versioning") ? "versioning"
                            : query != null && query.contains("acl") ? "acl" : "object";
                    if (kind.equals("put")) {
                        forbidOverwrite.set("true".equals(exchange.getRequestHeaders()
                                .getFirst("x-oss-forbid-overwrite"))
                                && new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8)
                                        .equals("payload"));
                    }
                    boolean fault = kind.equals(operation)
                            && (attempts.incrementAndGet() == 1 || persistent);
                    String body = kind.equals("versioning") ? "<VersioningConfiguration/>"
                            : kind.equals("acl") ? "<AccessControlPolicy><Owner><ID>fixture</ID></Owner>"
                                    + "<AccessControlList><Grant>private</Grant></AccessControlList></AccessControlPolicy>"
                            : "payload";
                    if (fault) {
                        live.set(false);
                        body = code.equals("HTML") ? "<html>bad gateway</html>"
                                : "<Error><Code>" + code + "</Code><Message>fixture</Message>"
                                        + "<RequestId>fixture-request</RequestId><HostId>fixture</HostId></Error>";
                    }
                    byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                    exchange.getResponseHeaders().set("x-oss-request-id", "fixture-request");
                    exchange.sendResponseHeaders(fault ? status : 200, bytes.length);
                    exchange.getResponseBody().write(bytes);
                }
            });
            server.start();
            // 【補足】本番と同じリトライ設定（configureClientRetries）をクライアントに適用するのが肝。
            // SLD（second-level domain）を有効にすると、バケット名をホスト名ではなくパスに入れるので
            // 127.0.0.1 のような IP アドレス宛てでも動く。
            var configuration = new ClientBuilderConfiguration();
            AliyunToolPublicationObjectStore.configureClientRetries(configuration);
            configuration.setSLDEnabled(true);
            configuration.setConnectionTimeout(2000);
            configuration.setSocketTimeout(2000);
            try {
                client = new OSSClientBuilder().build("http://127.0.0.1:" + server.getAddress().getPort(), // 偽 OSS の URL
                        "fixture-id", "fixture-secret", configuration);
            } catch (RuntimeException error) {
                server.stop(0);
                throw error;
            }
        }

        private AliyunToolPublicationObjectStore objects() {
            return new AliyunToolPublicationObjectStore(client, "fixture-bucket");
        }

        @Override
        public void close() {
            client.shutdown();
            server.stop(0);
        }
    }
}
