package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

import java.io.IOException;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: セキュリティ Issue #13180 の回帰テスト（ポート分離の観点）。
// Managed Agent Server は 2 種類の HTTP インターフェース（surface）を持つ。
//   - 公開 API（/v1/agents/...）: 利用者向け。@LocalServerPort で得るランダムポートで待ち受ける。
//   - 内部 API（/internal/managed-session-store/...）: Harness（エージェント実行側）が
//     セッションのジャーナルへ書き込むための API。qwen.managed-agent.internal-server.* で別リスナーに分離する。
// 2 つが同じポートで応答すると、外部から内部 API を叩けてしまう（#13180 の確認項目 3）。
// また binding-key を設定すると、書き込みトークンは WriterCredentialPolicy.issue()（contracts モジュール）
// が発行する HMAC 値だけが有効になり、攻撃者が自分で作ったトークンは 403 になる（確認項目 2）。
// 署名モードを含む総合的な再検証は Issue13180HardenedVerificationTest が担当する。

/**
 * Issue #13180, gaps 2+3, fixed form: the internal surface listens on its own
 * loopback connector and answers 404 for the wrong surface on either port,
 * while the writer credential is broker-provisioned - a self-minted token
 * cannot acquire a Session even during a free lease window.
 *
 * #13180 の確認項目 2、3 の修正後の動作。内部インターフェースは専用のループバックコネクターで
 * 待ち受け、どちらのポートでも担当外のインターフェースには 404 を返す。書き込み用の認証情報は
 * ブローカーが発行し、自己発行トークンではリースが空いている間もセッションを取得できない。
 */
@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "spring.datasource.url=jdbc:h2:mem:issue-13180-ports;MODE=MySQL;"
                    + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "qwen.managed-agent.harness.enabled=false",
            "qwen.managed-agent.session-store.enabled=true",
            "qwen.managed-agent.session-store.binding-key=0123456789abcdef0123456789abcdef",
            "qwen.managed-agent.internal-server.address=127.0.0.1"
        })
class Issue13180InternalPortTest {
    private static final String TENANT = "tenant-ports";
    private static final String WORKSPACE = "ws-ports";
    private static int internalPort;

    @LocalServerPort private int publicPort;
    @Autowired private WriterCredentialPolicy credentials;
    private final HttpClient http = HttpClient.newHttpClient();

    // 【補足】内部リスナーのポートは Spring コンテキスト起動前に決める必要があるため、
    // @DynamicPropertySource（起動前に動的にプロパティを登録する JUnit/Spring の仕組み）を使う。
    // ServerSocket(0) で OS に空きポートを割り当てさせ、すぐ閉じてその番号を設定値として渡す。
    @DynamicPropertySource
    static void internalPort(DynamicPropertyRegistry registry)
            throws IOException {
        try (ServerSocket probe = new ServerSocket(0)) {
            internalPort = probe.getLocalPort();
        }
        registry.add("qwen.managed-agent.internal-server.port",
                () -> internalPort);
    }

    // 【補足】検証の流れ:
    //   1. 公開ポートに内部 API（writers:acquire）を送ると 404、内部ポートに公開 API を送っても 404。
    //   2. 内部ポートに正規トークンで acquire すると 200（書き込み権を取得できる）。
    //   3. 自己発行トークン（self-minted）での acquire は 403 writer_credential_invalid。
    //   4. 公開ポートの公開 API は 200（この構成は署名モードではないため無認証で通る）。
    //   5. パーセントエンコード（%69%6E = "in"）＋ charset=UTF-16 指定でも分類がすり抜けないこと。
    @Test
    void eachSurfaceAnswersOnlyOnItsOwnListener() throws Exception {
        String session = "session-" + UUID.randomUUID();
        String acquire = "/internal/managed-session-store/v1/sessions/"
                + session + "/writers:acquire";
        String token = credentials.issue(TENANT, WORKSPACE, session);
        String body = "{\"workspaceId\":\"" + WORKSPACE
                + "\",\"writerId\":\"writer-a\",\"leaseMillis\":60000}";

        assertThat(call(publicPort, acquire, token, body).statusCode())
                .isEqualTo(404);
        assertThat(call(internalPort, "/v1/agents/sessions", null, null)
                .statusCode()).isEqualTo(404);

        HttpResponse<String> acquired = call(internalPort, acquire, token,
                body);
        assertThat(acquired.statusCode()).as(acquired.body()).isEqualTo(200);

        HttpResponse<String> selfMinted = call(internalPort,
                "/internal/managed-session-store/v1/sessions/"
                        + UUID.randomUUID() + "/writers:acquire",
                "self-minted-token-self-minted-token-0", body);
        assertThat(selfMinted.statusCode()).as(selfMinted.body())
                .isEqualTo(403);
        assertThat(selfMinted.body()).contains("writer_credential_invalid");

        HttpResponse<String> publicApi = call(publicPort,
                "/v1/agents/sessions", null, null);
        assertThat(publicApi.statusCode()).as(publicApi.body()).isEqualTo(200);

        // The charset in Content-Type must not give the surface classifier a
        // different view than the router's fixed UTF-8 decoding.
        // Content-Type の文字セットによってインターフェース分類器の解釈が変わり、UTF-8 固定でデコード
        // するルーターの解釈と異なることがあってはならない。
        // 【補足】分類器がパスを UTF-16 として誤デコードすると "/internal/..." と認識できず、公開ポートで
        // 内部 API が通ってしまう恐れがある。公開ポートでは 404、内部ポートでは 200 になることで、
        // 分類器とルーターが同じ UTF-8 解釈をしていることを確かめる。
        String encodedAcquire = "/%69%6Eternal/managed-session-store/v1/sessions/"
                + session + "/writers:acquire";
        HttpResponse<String> charsetProbe = http.send(
                HttpRequest.newBuilder(URI.create("http://127.0.0.1:"
                                + publicPort + encodedAcquire))
                        .header("X-Qwen-Tenant-Id", TENANT)
                        .header("X-Qwen-Managed-Writer-Token", token)
                        .header("Content-Type",
                                "application/json; charset=UTF-16")
                        .POST(HttpRequest.BodyPublishers.ofString(body))
                        .build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(charsetProbe.statusCode()).as(charsetProbe.body())
                .isEqualTo(404);
        HttpResponse<String> charsetInternal = http.send(
                HttpRequest.newBuilder(URI.create("http://127.0.0.1:"
                                + internalPort + encodedAcquire))
                        .header("X-Qwen-Tenant-Id", TENANT)
                        .header("X-Qwen-Managed-Writer-Token", token)
                        .header("Content-Type",
                                "application/json; charset=UTF-16")
                        .POST(HttpRequest.BodyPublishers.ofString(body))
                        .build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(charsetInternal.statusCode()).as(charsetInternal.body())
                .isEqualTo(200);
    }

    // 【補足】指定ポートへ HTTP 要求を送る補助メソッド。token があれば書き込みトークンヘッダーを付け、
    // body が null なら GET、あれば JSON の POST にする。
    private HttpResponse<String> call(int port, String path, String token,
            String body) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(
                        URI.create("http://127.0.0.1:" + port + path))
                .header("X-Qwen-Tenant-Id", TENANT);
        if (token != null) {
            request.header("X-Qwen-Managed-Writer-Token", token);
        }
        if (body == null) {
            request.GET();
        } else {
            request.header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(body));
        }
        return http.send(request.build(),
                HttpResponse.BodyHandlers.ofString());
    }
}
