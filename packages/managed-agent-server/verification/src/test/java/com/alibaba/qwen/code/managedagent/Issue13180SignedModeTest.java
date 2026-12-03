package com.alibaba.qwen.code.managedagent;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: セキュリティ Issue #13180 の回帰テスト（署名認証モードの観点）。
// auth.mode=signed では、公開 API の要求ごとに HMAC-SHA256 署名（X-Qwen-Signature ヘッダー）を付ける。
// 署名対象は「メソッド・パス・クエリ・テナント・実行主体・タイムスタンプ・本文の SHA-256・冪等キー」で、
// 生成方法はテスト用ヘルパー BrokerSignatures.sign() にある。サーバー側はこれを再計算して照合し、
// 一致したときだけテナント/実行主体（principal）を信用する。以前はヘッダーの自己申告をそのまま
// 信じていたため、他テナントになりすませた（#13180 の確認項目 1）。
// このテストでは binding-key を設定していないため、内部 API は従来の「最初の書き手が勝つ」方式で動く。

/**
 * Issue #13180, gap 1, fixed form: in signed mode the broker authenticates
 * the tenant/actor header pair itself. An unsigned request is answered 401;
 * a signed request installs the principal and drives tenant scoping. The
 * internal surface stays outside the signature scheme and keeps its own
 * credential check.
 *
 * #13180 の確認項目 1 の修正後の動作。署名モードではブローカー自身がテナントと実行主体のヘッダー
 * の組を認証する。未署名の要求には 401 を返し、署名済み要求では認証主体を設定してテナントの
 * スコープを決める。内部インターフェースは署名方式の対象外で、独自の認証情報を検証する。
 */
@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "spring.datasource.url=jdbc:h2:mem:issue-13180-signed;MODE=MySQL;"
                    + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "qwen.managed-agent.harness.enabled=false",
            "qwen.managed-agent.session-store.enabled=true",
            "qwen.managed-agent.auth.mode=signed",
            "qwen.managed-agent.auth.signing-key=0123456789abcdef0123456789abcdef"
        })
class Issue13180SignedModeTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String KEY = "0123456789abcdef0123456789abcdef";
    private static final String TENANT = "tenant-signed";
    private static final String DEFINITION_BODY = "{\"model\":{},"
            + "\"instructions\":\"test\",\"tools\":[],"
            + "\"permission_policy\":{}}";

    @LocalServerPort private int port;
    private final HttpClient http = HttpClient.newHttpClient();

    // 【補足】署名なしの要求は 401 authentication_required、誤った鍵で作った署名は 401
    // invalid_signature になることを確認する（エラーコードで失敗理由を区別できることも検証対象）。
    @Test
    void unsignedPublicTrafficIsRejected() throws Exception {
        HttpResponse<String> created = HttpClient.newHttpClient().send(
                HttpRequest.newBuilder(URI.create(
                                "http://127.0.0.1:" + port
                                        + "/v1/agents/sessions"))
                        .header("X-Qwen-Tenant-Id", TENANT)
                        .header("Idempotency-Key", UUID.randomUUID().toString())
                        .POST(HttpRequest.BodyPublishers.ofString(
                                "{\"agent_id\":\"qwen-code\",\"input\":[]}"))
                        .build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(created.statusCode()).as(created.body()).isEqualTo(401);
        assertThat(created.body()).contains("authentication_required");

        String timestamp = now();
        HttpResponse<String> wrongKey = call("GET", "/v1/agents/sessions",
                TENANT, "actor-a", timestamp,
                BrokerSignatures.sign("ffffffffffffffffffffffffffffffff",
                        "GET", "/v1/agents/sessions", TENANT, "actor-a",
                        timestamp));
        assertThat(wrongKey.statusCode()).as(wrongKey.body()).isEqualTo(401);
        assertThat(wrongKey.body()).contains("invalid_signature");
    }

    // 【補足】正しく署名すればセッション作成（202 Accepted＝非同期受付）と読み戻し（200）ができ、
    // 同じ実行主体でもテナントを変えて署名すると 404 になる（存在自体を隠すため 403 ではなく 404）。
    @Test
    void signedTrafficCreatesAndReadsBackWithinTheSignedTenant()
            throws Exception {
        String idempotencyKey = UUID.randomUUID().toString();
        String createTimestamp = now();
        HttpResponse<String> created = call("POST", "/v1/agents/sessions",
                TENANT, "actor-a", createTimestamp,
                sign("POST", "/v1/agents/sessions", TENANT, "actor-a",
                        createTimestamp,
                        "{\"agent_id\":\"qwen-code\",\"input\":[]}"
                                .getBytes(StandardCharsets.UTF_8),
                        idempotencyKey), idempotencyKey,
                "{\"agent_id\":\"qwen-code\",\"input\":[]}");
        assertThat(created.statusCode()).as(created.body()).isEqualTo(202);
        String session = JSON.readTree(created.body()).path("id").asText();
        assertThat(session).isNotBlank();

        String readTimestamp = now();
        HttpResponse<String> read = call("GET",
                "/v1/agents/sessions/" + session, TENANT, "actor-a",
                readTimestamp,
                sign("GET", "/v1/agents/sessions/" + session, TENANT,
                        "actor-a", readTimestamp));
        assertThat(read.statusCode()).as(read.body()).isEqualTo(200);
        assertThat(read.body()).contains(session);

        // A signature over another tenant does not unlock the session.
        // 別のテナントについて作成した署名ではセッションを利用できない。
        String foreignTimestamp = now();
        HttpResponse<String> foreign = call("GET",
                "/v1/agents/sessions/" + session, "tenant-other", "actor-a",
                foreignTimestamp,
                sign("GET", "/v1/agents/sessions/" + session, "tenant-other",
                        "actor-a", foreignTimestamp));
        assertThat(foreign.statusCode()).as(foreign.body()).isEqualTo(404);
    }

    @Test
    void theInternalSurfaceNeedsNoSignature() throws Exception {
        String timestamp = now();
        ObjectNode body = JSON.createObjectNode()
                .put("workspaceId", "ws-signed")
                .put("writerId", "writer-signed")
                .put("leaseMillis", 60_000);
        HttpResponse<String> acquire = http.send(
                HttpRequest.newBuilder(URI.create(
                                "http://127.0.0.1:" + port
                                        + "/internal/managed-session-store/v1/sessions/session-signed/writers:acquire"))
                        .header("X-Qwen-Tenant-Id", TENANT)
                        .header("X-Qwen-Managed-Writer-Token",
                                "self-minted-token-self-minted-token-0")
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(
                                body.toString()))
                        .build(),
                HttpResponse.BodyHandlers.ofString());
        // No signature headers: the signature filter does not cover the
        // internal surface, and the unbound store still accepts the token.
        // 署名ヘッダーは付けていない。署名フィルターは内部インターフェースを対象にせず、
        // binding-key 未設定（unbound）のストアは従来どおりこのトークンを受け付ける。
        // 【補足】つまり内部 API の保護は署名ではなく、ポート分離と書き込みトークンで行う設計である
        // （Issue13180InternalPortTest / Issue13180HardenedVerificationTest 参照）。
        assertThat(acquire.statusCode()).as(acquire.body()).isEqualTo(200);
    }

    /** Signed-mode hosted create replays under the recorded actor. （署名モードでのホスト型作成操作は、記録済みの実行主体として再生される。） */
    // 【補足】同じ Idempotency-Key で作成要求を 2 回送ると、2 回目は新規作成せず 1 回目の結果を返す
    // （冪等な再実行。レスポンスヘッダー X-Qwen-Idempotent-Replay: true が付く）。
    // 署名モードでも、記録された実行主体と一致すれば再実行として扱われることを確認する。
    @Test
    void signedHostedCreateReplaysUnderTheSameActor() throws Exception {
        byte[] createBody = "{\"agent_id\":\"qwen-code\",\"input\":[]}"
                .getBytes(StandardCharsets.UTF_8);
        String idempotencyKey = UUID.randomUUID().toString();
        String firstTimestamp = now();
        HttpResponse<String> first = call("POST", "/v1/agents/sessions",
                TENANT, "actor-a", firstTimestamp,
                sign("POST", "/v1/agents/sessions", TENANT, "actor-a",
                        firstTimestamp, createBody, idempotencyKey),
                idempotencyKey, new String(createBody,
                        StandardCharsets.UTF_8));
        assertThat(first.statusCode()).as(first.body()).isEqualTo(202);
        String session = JSON.readTree(first.body()).path("id").asText();
        assertThat(session).isNotBlank();

        String secondTimestamp = now();
        HttpResponse<String> second = call("POST", "/v1/agents/sessions",
                TENANT, "actor-a", secondTimestamp,
                sign("POST", "/v1/agents/sessions", TENANT, "actor-a",
                        secondTimestamp, createBody, idempotencyKey),
                idempotencyKey, new String(createBody,
                        StandardCharsets.UTF_8));
        assertThat(second.statusCode()).as(second.body()).isEqualTo(202);
        String replayed = JSON.readTree(second.body()).path("id").asText();
        assertThat(replayed).isNotBlank();
        assertThat(replayed).isEqualTo(session);
        assertThat(second.headers().firstValue("X-Qwen-Idempotent-Replay"))
                .hasValue("true");
    }

    /**
     * Issue #13180 review R6-1: the signature binds the raw body bytes but
     * not the Content-Type charset, while Spring's Jackson converter decodes
     * a non-Unicode charset through that parameter. The broker must decode
     * signed JSON as UTF-8 regardless of the declared charset, so a relayed
     * request persists the same content its signer wrote. The content digest
     * and the idempotency record are both computed over the decoded content,
     * so a charset-switched decode is observable through either.
     *
     * 日本語
     * #13180 のレビュー指摘 R6-1。署名が保護するのは本文の生バイト列であり、Content-Type の charset
     * は保護対象外である。一方 Spring の Jackson コンバーターは、Unicode 以外の charset が指定されると
     * それに従ってデコードしてしまう。Broker は宣言された charset に関係なく署名済み JSON を UTF-8 で
     * デコードしなければならない。そうすれば中継された要求でも署名者が書いた内容がそのまま保存される。
     * コンテンツダイジェストと冪等レコードはどちらもデコード後の内容から計算されるため、charset を
     * すり替えたデコードが起きればどちらからでも検出できる。
     * 【補足】例: "café" の UTF-8 バイト列を ISO-8859-1 として読むと "cafÃ©" になり、署名は通るのに
     * 保存内容が変わってしまう。テストでは ISO-8859-1 宣言・UTF-8 宣言・新規 UTF-8 の 3 要求で
     * ダイジェストが一致することを確認する。
     */
    @Test
    void signedJsonDecodesAsUtf8RegardlessOfTheDeclaredCharset()
            throws Exception {
        byte[] body = ("{\"model\":{},\"instructions\":\"café\","
                + "\"tools\":[],\"permission_policy\":{}}")
                .getBytes(StandardCharsets.UTF_8);
        String idempotencyKey = UUID.randomUUID().toString();
        String timestamp = now();
        HttpResponse<String> created = http.send(
                HttpRequest.newBuilder(URI.create(
                                "http://127.0.0.1:" + port + "/v1/agents"))
                        .header("X-Qwen-Tenant-Id", TENANT)
                        .header("X-Qwen-Actor-Id", "actor-a")
                        .header("X-Qwen-Signature-Timestamp", timestamp)
                        .header("X-Qwen-Signature",
                                sign("POST", "/v1/agents", TENANT, "actor-a",
                                        timestamp, body, idempotencyKey))
                        .header("Idempotency-Key", idempotencyKey)
                        .header("Content-Type",
                                "application/json; charset=ISO-8859-1")
                        .POST(HttpRequest.BodyPublishers.ofByteArray(body))
                        .build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(created.statusCode()).as(created.body()).isEqualTo(202);
        String attackDigest = JSON.readTree(created.body()).path("digest")
                .asText();
        assertThat(attackDigest).isNotBlank();

        // The identical signed bytes with a UTF-8 declaration must be an
        // idempotent replay of the same content, never a conflict.
        // 同じ署名済みバイト列に UTF-8 を宣言した要求は、元と同じ内容の冪等な再実行となり、競合しては
        // ならない。
        String replayTimestamp = now();
        HttpResponse<String> replay = http.send(
                HttpRequest.newBuilder(URI.create(
                                "http://127.0.0.1:" + port + "/v1/agents"))
                        .header("X-Qwen-Tenant-Id", TENANT)
                        .header("X-Qwen-Actor-Id", "actor-a")
                        .header("X-Qwen-Signature-Timestamp", replayTimestamp)
                        .header("X-Qwen-Signature",
                                sign("POST", "/v1/agents", TENANT, "actor-a",
                                        replayTimestamp, body,
                                        idempotencyKey))
                        .header("Idempotency-Key", idempotencyKey)
                        .header("Content-Type",
                                "application/json; charset=UTF-8")
                        .POST(HttpRequest.BodyPublishers.ofByteArray(body))
                        .build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(replay.statusCode()).as(replay.body()).isEqualTo(202);
        assertThat(replay.headers().firstValue("X-Qwen-Idempotent-Replay"))
                .hasValue("true");

        // A fresh UTF-8 control persists the identical content digest.
        // 新たな対照用の UTF-8 要求でも同じコンテンツダイジェストが永続化される。
        String controlKey = UUID.randomUUID().toString();
        String controlTimestamp = now();
        HttpResponse<String> control = call("POST", "/v1/agents", TENANT,
                "actor-a", controlTimestamp,
                sign("POST", "/v1/agents", TENANT, "actor-a",
                        controlTimestamp, body, controlKey),
                controlKey, new String(body, StandardCharsets.UTF_8));
        assertThat(control.statusCode()).as(control.body()).isEqualTo(202);
        assertThat(JSON.readTree(control.body()).path("digest").asText())
                .isEqualTo(attackDigest);
    }

    /** The bare collection route and its normalized spellings are covered. （コレクションのルートそのものと、その正規化後の各表記を検証する。） */
    @Test
    void theBareCollectionRouteRequiresASignature() throws Exception {
        for (String path : new String[] {"/v1/agents", "/v1/%61gents",
                "/v1/agents;jsessionid=abc"}) {
            HttpResponse<String> unsigned = http.send(
                    HttpRequest.newBuilder(URI.create(
                                    "http://127.0.0.1:" + port + path))
                            .header("X-Qwen-Tenant-Id", TENANT)
                            .header("Idempotency-Key",
                                    UUID.randomUUID().toString())
                            .header("Content-Type", "application/json")
                            .POST(HttpRequest.BodyPublishers.ofString(
                                    DEFINITION_BODY))
                            .build(),
                    HttpResponse.BodyHandlers.ofString());
            assertThat(unsigned.statusCode()).as(path + ": " + unsigned.body())
                    .isEqualTo(401);
            assertThat(unsigned.body()).contains("authentication_required");
        }

        byte[] body = DEFINITION_BODY.getBytes(StandardCharsets.UTF_8);
        String idempotencyKey = UUID.randomUUID().toString();
        String timestamp = now();
        HttpResponse<String> signed = call("POST", "/v1/agents", TENANT,
                "actor-a", timestamp,
                sign("POST", "/v1/agents", TENANT, "actor-a", timestamp, body,
                        idempotencyKey),
                idempotencyKey, DEFINITION_BODY);
        assertThat(signed.statusCode()).as(signed.body()).isEqualTo(202);
    }

    // 【補足】以下は署名付き要求を送る補助メソッド群。call() はヘッダーを組み立てて送信し、
    // sign() は BrokerSignatures にテスト用の鍵 KEY を渡して署名値（"v1=" + 16 進 HMAC）を作る。
    private HttpResponse<String> call(String method, String path,
            String tenant, String actor, String timestamp, String signature)
            throws Exception {
        return call(method, path, tenant, actor, timestamp, signature, null,
                null);
    }

    private HttpResponse<String> call(String method, String path,
            String tenant, String actor, String timestamp, String signature,
            String idempotencyKey, String body) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(
                        URI.create("http://127.0.0.1:" + port + path))
                .header("X-Qwen-Tenant-Id", tenant)
                .header("X-Qwen-Actor-Id", actor)
                .header("X-Qwen-Signature-Timestamp", timestamp)
                .header("X-Qwen-Signature", signature);
        if (idempotencyKey != null) {
            request.header("Idempotency-Key", idempotencyKey);
        }
        if (body == null) {
            request.method(method, HttpRequest.BodyPublishers.noBody());
        } else {
            request.header("Content-Type", "application/json")
                    .method(method, HttpRequest.BodyPublishers.ofString(body));
        }
        return http.send(request.build(),
                HttpResponse.BodyHandlers.ofString());
    }

    // 【補足】署名タイムスタンプは UNIX 秒。SignatureAuthFilter（server モジュール）は許容範囲を超えて
    // ずれた時刻の署名を拒否する（リプレイ攻撃対策）。
    private static String now() {
        return Long.toString(System.currentTimeMillis() / 1000L);
    }

    private static String sign(String method, String uri, String tenant,
            String actor, String timestamp) {
        return BrokerSignatures.sign(KEY, method, uri, tenant, actor,
                timestamp);
    }

    private static String sign(String method, String uri, String tenant,
            String actor, String timestamp, byte[] body,
            String idempotencyKey) {
        return BrokerSignatures.sign(KEY, method, uri, null, tenant, actor,
                timestamp, body, idempotencyKey);
    }
}
